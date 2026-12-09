import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import * as path from 'node:path';

const bootstrapPath = path.resolve(import.meta.dir, '../../build/lambda/bootstrap');
const BUCKET_NAME = 'local-geomagnetic-storm-bucket';
const DB_KEY = 'db.sqlite';
const WAL_PREFIX = 'wal';

interface S3Object {
  bytes: Uint8Array;
  etag: string;
  meta: Record<string, string>;
}

interface LambdaTestEvent {
  id: string;
  payload: unknown;
  expectErrorType?: string;
  beforeSend?: () => void;
  verify?: (res: { ok: boolean; body: any; errorType?: string; errorMessage?: string }) => void;
}

// -----------------------------------------------------------------------------
// Mock S3 HTTP/1.1 Server (SigV4, SHA-256, MD5, ETags, Metadata, ListV2, Delete)
// -----------------------------------------------------------------------------

const s3Store = new Map<string, S3Object>();
const s3Sockets = new Set<Socket>();
let s3TcpConnections = 0;
let s3GetCount = 0;
let s3PutCount = 0;
let s3ListCount = 0;
let s3DeleteCount = 0;
let lastPutKey: string | null = null;
let lastPutSize = 0;
let lastPutIfMatch: string | null = null;
let lastPutIfNoneMatch: string | null = null;
let lastSeenConnectionHeader: string | null = null;
let failNextPutWith412 = false;

function sha256Hex(data: Uint8Array): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(data);
  return hasher.digest('hex');
}

function md5Base64(data: Uint8Array): string {
  const hasher = new Bun.CryptoHasher('md5');
  hasher.update(data);
  return Buffer.from(hasher.digest()).toString('base64');
}

function makeEtag(data: Uint8Array, salt = ''): string {
  const hasher = new Bun.CryptoHasher('md5');
  hasher.update(data);
  if (salt) hasher.update(salt);
  return `"${hasher.digest('hex')}"`;
}

function xmlEscape(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function readNodeReqBody(req: http.IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function sendNodeResp(
  res: http.ServerResponse,
  status: number,
  body: string | Uint8Array,
  headers: Record<string, string> = {},
) {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body);
  res.writeHead(status, {
    'Content-Length': String(buf.byteLength),
    Connection: 'keep-alive',
    ...headers,
  });
  res.end(buf);
}

const s3Server = http.createServer(async (req, res) => {
  const host = req.headers.host ?? '127.0.0.1';
  const url = new URL(req.url ?? '/', `http://${host}`);
  const pathname = url.pathname.replace(/^\/+/, '');
  const auth = String(req.headers.authorization ?? '');
  const amzDate = String(req.headers['x-amz-date'] ?? '');
  const amzSha = String(req.headers['x-amz-content-sha256'] ?? '');
  const amzToken = String(req.headers['x-amz-security-token'] ?? '');
  lastSeenConnectionHeader = String(req.headers.connection ?? '');

  if (
    !auth.startsWith('AWS4-HMAC-SHA256 Credential=test-access-key/') ||
    !auth.includes('SignedHeaders=') ||
    !auth.includes('Signature=')
  ) {
    sendNodeResp(
      res,
      403,
      `<Error><Code>InvalidRequest</Code><Message>Missing/bad SigV4 Authorization: ${auth}</Message></Error>`,
    );
    return;
  }
  if (!amzDate || !amzSha || amzToken !== 'test-session-token') {
    sendNodeResp(res, 403, '<Error><Code>InvalidRequest</Code><Message>Missing SigV4 headers</Message></Error>');
    return;
  }

  // Bucket-level ListObjectsV2: GET /<bucket>?list-type=2&prefix=...
  if (req.method === 'GET' && pathname === BUCKET_NAME && url.searchParams.get('list-type') === '2') {
    s3ListCount += 1;
    const expectedEmptySha = sha256Hex(new Uint8Array(0));
    if (amzSha !== expectedEmptySha) {
      sendNodeResp(res, 400, '<Error><Code>XAmzContentSHA256Mismatch</Code></Error>');
      return;
    }

    const prefix = url.searchParams.get('prefix') ?? '';
    const contToken = url.searchParams.get('continuation-token');
    const bucketPrefix = `${BUCKET_NAME}/`;

    const allKeys: string[] = [];
    for (const fullKey of s3Store.keys()) {
      if (!fullKey.startsWith(bucketPrefix)) continue;
      const key = fullKey.slice(bucketPrefix.length);
      if (key.startsWith(prefix)) allKeys.push(key);
    }
    allKeys.sort();

    // Intentionally paginate at 2 keys/page to exercise continuation-token handling
    const pageSize = 2;
    const startIdx = contToken ? Number.parseInt(contToken, 10) : 0;
    const pageKeys = allKeys.slice(startIdx, startIdx + pageSize);
    const hasMore = startIdx + pageSize < allKeys.length;

    let xml = '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">';
    xml += `<Name>${xmlEscape(BUCKET_NAME)}</Name>`;
    xml += `<Prefix>${xmlEscape(prefix)}</Prefix>`;
    xml += `<KeyCount>${pageKeys.length}</KeyCount>`;
    xml += `<IsTruncated>${hasMore ? 'true' : 'false'}</IsTruncated>`;
    if (hasMore) {
      xml += `<NextContinuationToken>${startIdx + pageSize}</NextContinuationToken>`;
    }
    for (const k of pageKeys) {
      xml += `<Contents><Key>${xmlEscape(k)}</Key></Contents>`;
    }
    xml += '</ListBucketResult>';

    sendNodeResp(res, 200, xml, { 'Content-Type': 'application/xml' });
    return;
  }

  // Bucket-level DeleteObjects: POST /<bucket>?delete=
  if (req.method === 'POST' && pathname === BUCKET_NAME && url.searchParams.has('delete')) {
    const body = await readNodeReqBody(req);
    const actualSha = sha256Hex(body);
    if (amzSha !== actualSha) {
      sendNodeResp(res, 400, '<Error><Code>XAmzContentSHA256Mismatch</Code></Error>');
      return;
    }
    const contentMd5 = String(req.headers['content-md5'] ?? '');
    const actualMd5 = md5Base64(body);
    if (contentMd5 !== actualMd5) {
      sendNodeResp(
        res,
        400,
        `<Error><Code>BadDigest</Code><Message>expected ${contentMd5}, got ${actualMd5}</Message></Error>`,
      );
      return;
    }

    const xmlText = Buffer.from(body).toString('utf8');
    const matches = [...xmlText.matchAll(/<Key>([^<]+)<\/Key>/g)];
    for (const m of matches) {
      const key = m[1];
      const fullKey = `${BUCKET_NAME}/${key}`;
      if (s3Store.delete(fullKey)) {
        s3DeleteCount += 1;
      }
    }
    sendNodeResp(
      res,
      200,
      '<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></DeleteResult>',
      { 'Content-Type': 'application/xml' },
    );
    return;
  }

  // Object GET
  if (req.method === 'GET') {
    s3GetCount += 1;
    const expectedEmptySha = sha256Hex(new Uint8Array(0));
    if (amzSha !== expectedEmptySha) {
      sendNodeResp(res, 400, '<Error><Code>XAmzContentSHA256Mismatch</Code></Error>');
      return;
    }
    const obj = s3Store.get(pathname);
    if (!obj) {
      sendNodeResp(res, 404, '<Error><Code>NoSuchKey</Code></Error>');
      return;
    }
    sendNodeResp(res, 200, obj.bytes, {
      'Content-Type': 'application/octet-stream',
      ETag: obj.etag,
      ...obj.meta,
    });
    return;
  }

  // Object PUT
  if (req.method === 'PUT') {
    const body = await readNodeReqBody(req);
    const actualSha = sha256Hex(body);
    if (amzSha !== actualSha) {
      sendNodeResp(
        res,
        400,
        `<Error><Code>XAmzContentSHA256Mismatch</Code><Message>expected ${amzSha}, got ${actualSha}</Message></Error>`,
      );
      return;
    }

    const ifMatch = req.headers['if-match'] ? String(req.headers['if-match']) : null;
    const ifNoneMatch = req.headers['if-none-match'] ? String(req.headers['if-none-match']) : null;
    lastPutKey = pathname.startsWith(`${BUCKET_NAME}/`) ? pathname.slice(BUCKET_NAME.length + 1) : pathname;
    lastPutSize = body.byteLength;
    lastPutIfMatch = ifMatch;
    lastPutIfNoneMatch = ifNoneMatch;

    if (failNextPutWith412) {
      failNextPutWith412 = false;
      sendNodeResp(
        res,
        412,
        '<Error><Code>PreconditionFailed</Code><Message>Injected 412 conflict</Message></Error>',
      );
      return;
    }

    const existing = s3Store.get(pathname);
    if (ifNoneMatch === '*' && existing) {
      sendNodeResp(
        res,
        412,
        '<Error><Code>PreconditionFailed</Code><Message>Object already exists</Message></Error>',
      );
      return;
    }
    if (ifMatch !== null && (!existing || existing.etag !== ifMatch)) {
      sendNodeResp(
        res,
        412,
        `<Error><Code>PreconditionFailed</Code><Message>ETag mismatch (got ${ifMatch}, current ${existing?.etag ?? 'none'})</Message></Error>`,
      );
      return;
    }

    const meta: Record<string, string> = {};
    for (const [hname, hval] of Object.entries(req.headers)) {
      if (hname.startsWith('x-amz-meta-') && typeof hval === 'string') {
        meta[hname] = hval;
      }
    }

    s3PutCount += 1;
    const etag = makeEtag(body);
    s3Store.set(pathname, { bytes: body, etag, meta });
    sendNodeResp(res, 200, '', { ETag: etag });
    return;
  }

  sendNodeResp(res, 405, 'Method Not Allowed');
});

s3Server.on('connection', (sock) => {
  s3TcpConnections += 1;
  s3Sockets.add(sock);
  sock.on('close', () => s3Sockets.delete(sock));
});

await new Promise<void>((resolve) => s3Server.listen(0, '127.0.0.1', resolve));
const s3Addr = s3Server.address() as AddressInfo;
const s3Endpoint = `http://127.0.0.1:${s3Addr.port}`;
console.log(`[mock-s3] listening on ${s3Endpoint}`);

function forceCloseAllS3Sockets() {
  for (const sock of s3Sockets) {
    sock.destroy();
  }
  s3Sockets.clear();
}

// -----------------------------------------------------------------------------
// Helper to run one Lambda execution environment (cold start -> N warm events)
// -----------------------------------------------------------------------------

async function runLambdaSession(
  sessionName: string,
  events: LambdaTestEvent[],
  extraEnv: Record<string, string> = {},
) {
  console.log(`\n=== Running ${sessionName} (${events.length} events) ===`);

  let nextIdx = 0;
  let completed = 0;
  let resolveAll!: () => void;
  let rejectAll!: (err: Error) => void;

  const done = new Promise<void>((resolve, reject) => {
    resolveAll = resolve;
    rejectAll = reject;
  });

  const eventMap = new Map<string, LambdaTestEvent>();
  for (const ev of events) eventMap.set(ev.id, ev);

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);

      if (req.method === 'POST' && url.pathname === '/2018-06-01/runtime/init/error') {
        const body = await req.text();
        rejectAll(new Error(`[${sessionName}] Lambda init error: ${body}`));
        return new Response(JSON.stringify({ status: 'OK' }), { status: 202 });
      }

      if (req.method === 'GET' && url.pathname === '/2018-06-01/runtime/invocation/next') {
        if (nextIdx >= events.length) {
          await Bun.sleep(5000);
          return new Response('', { status: 503 });
        }
        const ev = events[nextIdx++];
        if (ev.beforeSend) ev.beforeSend();
        return new Response(JSON.stringify(ev.payload), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Lambda-Runtime-Aws-Request-Id': ev.id,
            'Lambda-Runtime-Deadline-Ms': String(Date.now() + 30_000),
            'Lambda-Runtime-Invoked-Function-Arn':
              'arn:aws:lambda:us-east-2:000000000000:function:GeomagneticStormFunction',
            'Lambda-Runtime-Trace-Id': 'Root=1-00000000-000000000000000000000000',
          },
        });
      }

      const respMatch = url.pathname.match(/^\/2018-06-01\/runtime\/invocation\/([^/]+)\/response$/);
      if (req.method === 'POST' && respMatch) {
        const id = respMatch[1];
        const bodyText = await req.text();
        const ev = eventMap.get(id)!;
        console.log(`[mock-runtime] OK ${id}: ${bodyText}`);
        try {
          const parsed = JSON.parse(bodyText);
          if (ev.expectErrorType) {
            throw new Error(`Expected error ${ev.expectErrorType} for ${id}, but got OK: ${bodyText}`);
          }
          if (ev.verify) ev.verify({ ok: true, body: parsed });
          completed += 1;
          if (completed === events.length) resolveAll();
        } catch (err) {
          rejectAll(err instanceof Error ? err : new Error(String(err)));
        }
        return new Response(JSON.stringify({ status: 'OK' }), { status: 202 });
      }

      const errMatch = url.pathname.match(/^\/2018-06-01\/runtime\/invocation\/([^/]+)\/error$/);
      if (req.method === 'POST' && errMatch) {
        const id = errMatch[1];
        const bodyText = await req.text();
        const ev = eventMap.get(id)!;
        console.log(`[mock-runtime] ERR ${id}: ${bodyText}`);
        try {
          const parsed = JSON.parse(bodyText);
          if (!ev.expectErrorType) {
            throw new Error(`Unexpected Lambda error for ${id}: ${bodyText}`);
          }
          if (parsed.errorType !== ev.expectErrorType) {
            throw new Error(`Expected errorType=${ev.expectErrorType} for ${id}, got ${parsed.errorType}: ${bodyText}`);
          }
          if (ev.verify) {
            ev.verify({
              ok: false,
              body: parsed,
              errorType: parsed.errorType,
              errorMessage: parsed.errorMessage,
            });
          }
          completed += 1;
          if (completed === events.length) resolveAll();
        } catch (err) {
          rejectAll(err instanceof Error ? err : new Error(String(err)));
        }
        return new Response(JSON.stringify({ status: 'OK' }), { status: 202 });
      }

      return new Response('Not Found', { status: 404 });
    },
  });

  const apiAddr = `${server.hostname}:${server.port}`;
  const proc = Bun.spawn([bootstrapPath], {
    env: {
      ...process.env,
      AWS_LAMBDA_RUNTIME_API: apiAddr,
      BUCKET_NAME,
      DB_KEY,
      WAL_PREFIX,
      COMPACT_MAX_WAL_SEGMENTS: '3',
      COMPACT_MAX_WAL_BYTES: '4194304',
      COMPACT_MAX_AGE_SECONDS: '86400',
      AWS_REGION: 'us-east-2',
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'test-secret-key',
      AWS_SESSION_TOKEN: 'test-session-token',
      S3_ENDPOINT_URL: s3Endpoint,
      ...extraEnv,
    },
    stdout: 'inherit',
    stderr: 'inherit',
  });

  const timeout = setTimeout(() => {
    rejectAll(new Error(`[${sessionName}] Timed out waiting for Lambda responses`));
  }, 15_000);

  try {
    await done;
    clearTimeout(timeout);
  } finally {
    proc.kill();
    await proc.exited;
    server.stop(true);
  }
}

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function listStoreKeys(prefix: string): string[] {
  const fullPrefix = `${BUCKET_NAME}/${prefix}`;
  return [...s3Store.keys()]
    .filter((k) => k.startsWith(fullPrefix))
    .map((k) => k.slice(BUCKET_NAME.length + 1))
    .sort();
}

// -----------------------------------------------------------------------------
// End-to-End Test Scenarios
// -----------------------------------------------------------------------------

const sampleBlobB64 = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x42]).toString('base64');
const unicodeText = 'Storm "G5" / line1\nline2 \\ ☃ 🚀';
let gen1Etag = '';
let gen2Etag = '';
let baseDbSize = 0;
let wal1Size = 0;
let tcpConnsAfterSession1 = 0;

try {
  // ---------------------------------------------------------------------------
  // Session 1: Empty cold start -> initial compaction (gen 1) -> WAL deltas 1 & 2
  // ---------------------------------------------------------------------------
  await runLambdaSession('Session 1 (cold start -> gen 1 base -> WAL deltas 1 & 2 + Keep-Alive)', [
    {
      id: 'req-01-readonly-empty',
      payload: { sql: "SELECT 1 + 2 AS sum, 'ok' AS status" },
      verify({ body }) {
        assert(body.db_modified === false, 'req-01 db_modified should be false');
        assert(body.etag === null, 'req-01 etag should be null before any write');
        assert(body.generation === 0 && body.wal_seq === 0, 'req-01 generation/wal_seq should be 0');
        assert(s3PutCount === 0, 'req-01 should not trigger S3 PUT');
        assert(JSON.stringify(body.results[0].columns) === JSON.stringify(['sum', 'status']), 'req-01 columns mismatch');
        assert(JSON.stringify(body.results[0].rows) === JSON.stringify([[3, 'ok']]), 'req-01 rows mismatch');
      },
    },
    {
      id: 'req-02-ddl-and-batch-insert',
      payload: {
        statements: [
          {
            sql: `CREATE TABLE storms (
              id INTEGER PRIMARY KEY,
              code TEXT UNIQUE NOT NULL,
              kp INTEGER,
              flux REAL,
              note TEXT,
              active INTEGER,
              raw BLOB
            )`,
          },
          {
            sql: 'INSERT INTO storms (code, kp, flux, note, active, raw) VALUES (?, ?, ?, ?, ?, ?)',
            params: ['G5', 9, 1.5e-3, unicodeText, true, { blob: sampleBlobB64 }],
          },
          {
            sql: 'INSERT INTO storms (code, kp, flux, note, active, raw) VALUES (?, ?, ?, ?, ?, ?)',
            params: ['G3', -7, -2.5e+2, null, false, null],
          },
        ],
      },
      verify({ body }) {
        assert(body.db_modified === true, 'req-02 db_modified should be true');
        assert(body.compacted === true, 'req-02 initial write should compact to gen 1');
        assert(body.generation === 1 && body.wal_seq === 0, `req-02 expected gen=1 wal_seq=0, got ${body.generation}/${body.wal_seq}`);
        assert(typeof body.etag === 'string' && body.etag.length > 0, 'req-02 etag should be populated');
        assert(s3PutCount === 1, `req-02 expected 1 S3 PUT, got ${s3PutCount}`);
        assert(lastPutKey === DB_KEY, `req-02 expected PUT key=${DB_KEY}, got ${lastPutKey}`);
        assert(lastPutIfNoneMatch === '*', `req-02 expected If-None-Match: *, got ${lastPutIfNoneMatch}`);
        assert(lastSeenConnectionHeader?.toLowerCase() === 'keep-alive', `expected keep-alive, got ${lastSeenConnectionHeader}`);

        const dbObj = s3Store.get(`${BUCKET_NAME}/${DB_KEY}`)!;
        assert(dbObj.meta['x-amz-meta-generation'] === '1', `expected x-amz-meta-generation=1, got ${dbObj.meta['x-amz-meta-generation']}`);
        assert(Number(dbObj.meta['x-amz-meta-compacted-at']) > 0, 'expected x-amz-meta-compacted-at > 0');

        assert(body.results.length === 3, 'req-02 should have 3 statement results');
        assert(body.results[1].changes === 1 && body.results[1].last_insert_rowid === 1, 'req-02 insert #1 metadata');
        assert(body.results[2].changes === 1 && body.results[2].last_insert_rowid === 2, 'req-02 insert #2 metadata');
        gen1Etag = body.etag;
        baseDbSize = lastPutSize;
      },
    },
    {
      id: 'req-03-select-all-types',
      payload: {
        sql: 'SELECT id, code, kp, flux, note, active, raw FROM storms WHERE code = ?',
        params: ['G5'],
      },
      verify({ body }) {
        assert(body.db_modified === false, 'req-03 db_modified should be false');
        assert(s3PutCount === 1, 'req-03 should not trigger S3 PUT');
        const row = body.results[0].rows[0];
        assert(row[0] === 1 && row[1] === 'G5' && row[2] === 9, 'id/code/kp');
        assert(Math.abs(row[3] - 0.0015) < 1e-12, `flux got ${row[3]}`);
        assert(row[4] === unicodeText, `unicode note mismatch: ${JSON.stringify(row[4])}`);
        assert(row[5] === 1, 'active true -> 1');
        assert(row[6]?.blob === sampleBlobB64, `blob mismatch: ${JSON.stringify(row[6])}`);
      },
    },
    {
      id: 'req-04-cached-stmt-select',
      payload: {
        sql: 'SELECT id, code, kp, flux, note, active, raw FROM storms WHERE code = ?',
        params: ['G3'],
      },
      verify({ body }) {
        const row = body.results[0].rows[0];
        assert(row[0] === 2 && row[1] === 'G3' && row[2] === -7, 'cached stmt negative int');
        assert(Math.abs(row[3] - -250) < 1e-12, `flux got ${row[3]}`);
        assert(row[4] === null && row[5] === 0 && row[6] === null, 'null/false round-trip');
        assert(s3PutCount === 1, 'req-04 should not trigger S3 PUT');
      },
    },
    {
      id: 'req-05-noop-write',
      payload: {
        sql: 'DELETE FROM storms WHERE kp > ?',
        params: [999],
      },
      verify({ body }) {
        assert(body.results[0].changes === 0, 'req-05 changes should be 0');
        assert(body.db_modified === false, 'req-05 no-op write should skip upload');
        assert(s3PutCount === 1, 'req-05 should not trigger S3 PUT');
      },
    },
    {
      id: 'req-06-batch-rollback',
      payload: {
        statements: [
          { sql: 'INSERT INTO storms (code, kp) VALUES (?, ?)', params: ['TEMP_ROLLBACK', 5] },
          { sql: 'INSERT INTO storms (code, kp) VALUES (?, ?)', params: ['G5', 9] }, // UNIQUE violation!
        ],
      },
      expectErrorType: 'SqlExecutionError',
      verify() {
        assert(s3PutCount === 1, 'req-06 rolled-back tx should not trigger S3 PUT');
      },
    },
    {
      id: 'req-07-verify-rollback',
      payload: { sql: 'SELECT COUNT(*) AS cnt FROM storms' },
      verify({ body }) {
        assert(body.results[0].rows[0][0] === 2, `expected 2 rows after rollback, got ${body.results[0].rows[0][0]}`);
      },
    },
    {
      id: 'req-08-reject-multi-stmt-smuggling',
      payload: { sql: 'SELECT 1; DROP TABLE storms;' },
      expectErrorType: 'SqlPrepareError',
    },
    {
      id: 'req-09-wal-delta-1-after-rollback',
      payload: {
        sql: 'INSERT INTO storms (code, kp) VALUES (?, ?)',
        params: ['G4', 8],
      },
      verify({ body }) {
        assert(body.db_modified === true && body.compacted === false, 'req-09 should upload WAL delta without compaction');
        assert(body.generation === 1 && body.wal_seq === 1, `req-09 expected gen=1 wal_seq=1, got ${body.generation}/${body.wal_seq}`);
        assert(lastPutKey === `${WAL_PREFIX}/00000001/00000001.wal`, `unexpected WAL key ${lastPutKey}`);
        assert(lastPutIfNoneMatch === '*', 'WAL delta must use If-None-Match: *');
        assert(lastPutSize > 32 && lastPutSize < baseDbSize, `WAL #1 size (${lastPutSize}) should be smaller than base DB (${baseDbSize})`);
        wal1Size = lastPutSize;
      },
    },
    {
      id: 'req-10-wal-delta-2',
      payload: {
        sql: 'INSERT INTO storms (code, kp) VALUES (?, ?)',
        params: ['G2', 6],
      },
      verify({ body }) {
        assert(body.db_modified === true && body.compacted === false, 'req-10 should upload WAL delta #2');
        assert(body.generation === 1 && body.wal_seq === 2, `req-10 expected gen=1 wal_seq=2, got ${body.generation}/${body.wal_seq}`);
        assert(lastPutKey === `${WAL_PREFIX}/00000001/00000002.wal`, `unexpected WAL key ${lastPutKey}`);
        assert(lastPutSize < wal1Size || lastPutSize <= 4120 * 2, `WAL #2 should be small incremental frames, got ${lastPutSize}`);
        // Session 1 made 1 GET + 3 PUTs to S3 — verify HTTP/1.1 Keep-Alive reused a SINGLE TCP connection!
        assert(s3TcpConnections === 1, `Expected 1 reused S3 TCP connection in Session 1, got ${s3TcpConnections}`);
        tcpConnsAfterSession1 = s3TcpConnections;
      },
    },
  ]);

  // ---------------------------------------------------------------------------
  // Session 2: Cold start replay (gen 1 + 2 WALs) -> stale-socket reconnect ->
  //            WAL #3 -> Compaction to gen 2 + sweep -> 412 conflict recovery
  // ---------------------------------------------------------------------------
  await runLambdaSession('Session 2 (WAL cold start -> stale-socket retry -> compaction -> 412 recovery)', [
    {
      id: 'req-11-verify-wal-cold-start-replay',
      payload: { sql: 'SELECT code, kp FROM storms ORDER BY id' },
      verify({ body }) {
        assert(body.etag === gen1Etag, `req-11 expected etag=${gen1Etag}, got ${body.etag}`);
        assert(body.generation === 1 && body.wal_seq === 2, `req-11 expected gen=1 wal_seq=2, got ${body.generation}/${body.wal_seq}`);
        assert(
          JSON.stringify(body.results[0].rows) === JSON.stringify([['G5', 9], ['G3', -7], ['G4', 8], ['G2', 6]]),
          `unexpected rows after WAL replay: ${JSON.stringify(body.results[0].rows)}`,
        );
      },
    },
    {
      id: 'req-12-stale-socket-retry-and-wal-delta-3',
      beforeSend() {
        // Simulate S3 closing the idle keep-alive socket while Lambda was frozen
        forceCloseAllS3Sockets();
      },
      payload: {
        sql: 'INSERT INTO storms (code, kp) VALUES (?, ?)',
        params: ['G1', 5],
      },
      verify({ body }) {
        assert(body.db_modified === true && body.compacted === false, 'req-12 should succeed after transparent stale-socket reconnect');
        assert(body.generation === 1 && body.wal_seq === 3, `req-12 expected gen=1 wal_seq=3, got ${body.generation}/${body.wal_seq}`);
        assert(lastPutKey === `${WAL_PREFIX}/00000001/00000003.wal`, `unexpected WAL key ${lastPutKey}`);
        assert(s3TcpConnections > tcpConnsAfterSession1, 'should have opened fresh socket after forced close');
      },
    },
    {
      id: 'req-13-trigger-compaction-to-gen-2',
      payload: {
        sql: 'INSERT INTO storms (code, kp) VALUES (?, ?)',
        params: ['G0', 4],
      },
      verify({ body }) {
        // Projected wal_seq=4 > COMPACT_MAX_WAL_SEGMENTS=3 -> triggers compaction directly (no redundant 00000004.wal PUT!)
        assert(body.db_modified === true && body.compacted === true, 'req-13 should trigger compaction');
        assert(body.generation === 2 && body.wal_seq === 0, `req-13 expected gen=2 wal_seq=0, got ${body.generation}/${body.wal_seq}`);
        assert(lastPutKey === DB_KEY, `req-13 expected compaction PUT to ${DB_KEY}, got ${lastPutKey}`);
        assert(lastPutIfMatch === gen1Etag, `req-13 expected If-Match=${gen1Etag}, got ${lastPutIfMatch}`);

        const dbObj = s3Store.get(`${BUCKET_NAME}/${DB_KEY}`)!;
        assert(dbObj.meta['x-amz-meta-generation'] === '2', `expected x-amz-meta-generation=2, got ${dbObj.meta['x-amz-meta-generation']}`);
        // All 3 old WAL segments from gen 1 must have been swept (testing ListObjectsV2 pagination + DeleteObjects!)
        const remainingGen1Wals = listStoreKeys(`${WAL_PREFIX}/00000001/`);
        assert(remainingGen1Wals.length === 0, `expected 0 gen-1 WAL keys after sweep, found ${JSON.stringify(remainingGen1Wals)}`);
        assert(s3DeleteCount === 3, `expected 3 deleted WAL objects, got ${s3DeleteCount}`);
        gen2Etag = body.etag;
      },
    },
    {
      id: 'req-14-wal-put-412-conflict-recovery',
      beforeSend() {
        failNextPutWith412 = true;
      },
      payload: {
        sql: 'INSERT INTO storms (code, kp) VALUES (?, ?)',
        params: ['GHOST_ROW', 1],
      },
      expectErrorType: 'ConflictError',
    },
    {
      id: 'req-15-verify-clean-reload-after-412',
      payload: { sql: 'SELECT code FROM storms ORDER BY id' },
      verify({ body }) {
        assert(
          JSON.stringify(body.results[0].rows) === JSON.stringify([['G5'], ['G3'], ['G4'], ['G2'], ['G1'], ['G0']]),
          `ghost row leaked after 412! rows=${JSON.stringify(body.results[0].rows)}`,
        );
        assert(body.etag === gen2Etag && body.generation === 2 && body.wal_seq === 0, 'state should match gen 2 cleanly');
      },
    },
  ]);

  // ---------------------------------------------------------------------------
  // Session 3: Cold start from compacted gen 2 (zero WAL files)
  // ---------------------------------------------------------------------------
  const getsBeforeSession3 = s3GetCount;
  await runLambdaSession('Session 3 (cold start from compacted gen 2)', [
    {
      id: 'req-16-verify-compacted-gen-2-cold-start',
      payload: { sql: 'SELECT code, kp FROM storms ORDER BY id' },
      verify({ body }) {
        assert(body.etag === gen2Etag, 'req-16 etag mismatch');
        assert(body.generation === 2 && body.wal_seq === 0, 'req-16 expected gen=2 wal_seq=0');
        assert(s3GetCount === getsBeforeSession3 + 1, `expected only 1 S3 GET on compacted cold start, got ${s3GetCount - getsBeforeSession3}`);
        assert(
          JSON.stringify(body.results[0].rows) ===
            JSON.stringify([['G5', 9], ['G3', -7], ['G4', 8], ['G2', 6], ['G1', 5], ['G0', 4]]),
          `unexpected rows in Session 3: ${JSON.stringify(body.results[0].rows)}`,
        );
      },
    },
  ]);

  console.log(
    `\n[local-invoke] ALL TESTS PASSED! (TCP conns=${s3TcpConnections}, GETs=${s3GetCount}, PUTs=${s3PutCount}, LISTs=${s3ListCount}, DELETEs=${s3DeleteCount})`,
  );
} finally {
  forceCloseAllS3Sockets();
  s3Server.close();
}
