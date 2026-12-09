import * as path from 'node:path';

const bootstrapPath = path.resolve(import.meta.dir, '../../build/lambda/bootstrap');
const BUCKET_NAME = 'local-geomagnetic-storm-bucket';
const DB_KEY = 'db.sqlite';

interface S3Object {
  bytes: Uint8Array;
  etag: string;
}

interface LambdaTestEvent {
  id: string;
  payload: unknown;
  expectErrorType?: string;
  beforeSend?: () => void;
  verify?: (res: { ok: boolean; body: any; errorType?: string; errorMessage?: string }) => void;
}

// -----------------------------------------------------------------------------
// Mock S3 HTTP Server (validates SigV4 headers, payload SHA-256, ETags, 412s)
// -----------------------------------------------------------------------------

const s3Store = new Map<string, S3Object>();
let s3GetCount = 0;
let s3PutCount = 0;
let lastPutIfMatch: string | null = null;
let lastPutIfNoneMatch: string | null = null;

function sha256Hex(data: Uint8Array): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(data);
  return hasher.digest('hex');
}

function makeEtag(data: Uint8Array, salt = ''): string {
  const hasher = new Bun.CryptoHasher('md5');
  hasher.update(data);
  if (salt) hasher.update(salt);
  return `"${hasher.digest('hex')}"`;
}

const s3Server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const keyPath = url.pathname.replace(/^\/+/, '');
    const auth = req.headers.get('authorization') ?? '';
    const amzDate = req.headers.get('x-amz-date') ?? '';
    const amzSha = req.headers.get('x-amz-content-sha256') ?? '';
    const amzToken = req.headers.get('x-amz-security-token') ?? '';

    if (
      !auth.startsWith('AWS4-HMAC-SHA256 Credential=test-access-key/') ||
      !auth.includes('SignedHeaders=') ||
      !auth.includes('Signature=')
    ) {
      return new Response(`<Error><Code>InvalidRequest</Code><Message>Missing/bad SigV4 Authorization: ${auth}</Message></Error>`, {
        status: 403,
      });
    }
    if (!amzDate || !amzSha || amzToken !== 'test-session-token') {
      return new Response('<Error><Code>InvalidRequest</Code><Message>Missing SigV4 headers</Message></Error>', {
        status: 403,
      });
    }

    if (req.method === 'GET') {
      s3GetCount += 1;
      const expectedEmptySha = sha256Hex(new Uint8Array(0));
      if (amzSha !== expectedEmptySha) {
        return new Response('<Error><Code>XAmzContentSHA256Mismatch</Code></Error>', { status: 400 });
      }
      const obj = s3Store.get(keyPath);
      if (!obj) {
        return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      }
      return new Response(obj.bytes, {
        status: 200,
        headers: {
          'Content-Type': 'application/x-sqlite3',
          ETag: obj.etag,
        },
      });
    }

    if (req.method === 'PUT') {
      const body = new Uint8Array(await req.arrayBuffer());
      const actualSha = sha256Hex(body);
      if (amzSha !== actualSha) {
        return new Response(
          `<Error><Code>XAmzContentSHA256Mismatch</Code><Message>expected ${amzSha}, got ${actualSha}</Message></Error>`,
          { status: 400 },
        );
      }

      const ifMatch = req.headers.get('if-match');
      const ifNoneMatch = req.headers.get('if-none-match');
      lastPutIfMatch = ifMatch;
      lastPutIfNoneMatch = ifNoneMatch;

      const existing = s3Store.get(keyPath);
      if (ifNoneMatch === '*' && existing) {
        return new Response('<Error><Code>PreconditionFailed</Code><Message>Object already exists</Message></Error>', {
          status: 412,
        });
      }
      if (ifMatch !== null && (!existing || existing.etag !== ifMatch)) {
        return new Response(
          `<Error><Code>PreconditionFailed</Code><Message>ETag mismatch (got ${ifMatch}, current ${existing?.etag ?? 'none'})</Message></Error>`,
          { status: 412 },
        );
      }

      s3PutCount += 1;
      const etag = makeEtag(body);
      s3Store.set(keyPath, { bytes: body, etag });
      return new Response('', {
        status: 200,
        headers: { ETag: etag },
      });
    }

    return new Response('Method Not Allowed', { status: 405 });
  },
});

const s3Endpoint = `http://${s3Server.hostname}:${s3Server.port}`;
console.log(`[mock-s3] listening on ${s3Endpoint}`);

// -----------------------------------------------------------------------------
// Helper to run one Lambda execution environment (cold start -> N warm events)
// -----------------------------------------------------------------------------

async function runLambdaSession(sessionName: string, events: LambdaTestEvent[]) {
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
      AWS_REGION: 'us-east-2',
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'test-secret-key',
      AWS_SESSION_TOKEN: 'test-session-token',
      S3_ENDPOINT_URL: s3Endpoint,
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

// -----------------------------------------------------------------------------
// End-to-End Test Scenarios
// -----------------------------------------------------------------------------

const sampleBlobB64 = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x42]).toString('base64');
const unicodeText = 'Storm "G5" / line1\nline2 \\ ☃ 🚀';
let etagAfterSession1 = '';

try {
  // Session 1: Cold start from 404 -> Read -> Batch Write -> Cached Read -> No-op Write -> Rollback -> Smuggling
  await runLambdaSession('Session 1 (cold start from empty S3)', [
    {
      id: 'req-01-readonly-empty',
      payload: { sql: "SELECT 1 + 2 AS sum, 'ok' AS status" },
      verify({ body }) {
        assert(body.db_modified === false, 'req-01 db_modified should be false');
        assert(body.etag === null, 'req-01 etag should be null before any write');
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
        assert(typeof body.etag === 'string' && body.etag.length > 0, 'req-02 etag should be populated');
        assert(s3PutCount === 1, `req-02 expected 1 S3 PUT, got ${s3PutCount}`);
        assert(lastPutIfNoneMatch === '*', `req-02 expected If-None-Match: *, got ${lastPutIfNoneMatch}`);
        assert(body.results.length === 3, 'req-02 should have 3 statement results');
        assert(body.results[1].changes === 1 && body.results[1].last_insert_rowid === 1, 'req-02 insert #1 metadata');
        assert(body.results[2].changes === 1 && body.results[2].last_insert_rowid === 2, 'req-02 insert #2 metadata');
        etagAfterSession1 = body.etag;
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
        assert(row[0] === 1, 'id');
        assert(row[1] === 'G5', 'code');
        assert(row[2] === 9, 'kp');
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
  ]);

  // Session 2: Simulated Cold Start (reloads persisted SQLite from S3) + Conditional Write + 412 Conflict Recovery
  await runLambdaSession('Session 2 (cold start reload + If-Match + 412 conflict recovery)', [
    {
      id: 'req-09-persisted-after-cold-start',
      payload: { sql: 'SELECT code, kp FROM storms ORDER BY id' },
      verify({ body }) {
        assert(s3GetCount === 2, `expected 2 S3 GETs across 2 cold starts, got ${s3GetCount}`);
        assert(body.etag === etagAfterSession1, 'req-09 should have loaded etag from Session 1');
        assert(
          JSON.stringify(body.results[0].rows) === JSON.stringify([['G5', 9], ['G3', -7]]),
          `unexpected rows after cold start: ${JSON.stringify(body.results[0].rows)}`,
        );
      },
    },
    {
      id: 'req-10-conditional-if-match-write',
      payload: {
        sql: 'INSERT INTO storms (code, kp) VALUES (?, ?)',
        params: ['G4', 8],
      },
      verify({ body }) {
        assert(body.db_modified === true, 'req-10 should modify DB');
        assert(s3PutCount === 2, `req-10 expected 2 total S3 PUTs, got ${s3PutCount}`);
        assert(lastPutIfMatch === etagAfterSession1, `req-10 expected If-Match=${etagAfterSession1}, got ${lastPutIfMatch}`);
      },
    },
    {
      id: 'req-11-conflict-412',
      beforeSend() {
        // Simulate another writer changing S3 out-of-band so our If-Match fails with 412
        const fullKey = `${BUCKET_NAME}/${DB_KEY}`;
        const existing = s3Store.get(fullKey)!;
        s3Store.set(fullKey, {
          bytes: existing.bytes,
          etag: '"out-of-band-newer-etag"',
        });
      },
      payload: {
        sql: 'INSERT INTO storms (code, kp) VALUES (?, ?)',
        params: ['GHOST_ROW', 1],
      },
      expectErrorType: 'ConflictError',
    },
    {
      id: 'req-12-verify-reload-after-412',
      payload: { sql: 'SELECT code FROM storms ORDER BY id' },
      verify({ body }) {
        // After 412, Lambda must have reloaded authoritative S3 state (no GHOST_ROW, etag refreshed!)
        assert(
          JSON.stringify(body.results[0].rows) === JSON.stringify([['G5'], ['G3'], ['G4']]),
          `ghost row leaked after 412! rows=${JSON.stringify(body.results[0].rows)}`,
        );
        assert(body.etag === '"out-of-band-newer-etag"', `expected refreshed etag, got ${body.etag}`);
      },
    },
  ]);

  console.log(`\n[local-invoke] ALL TESTS PASSED! (S3 GETs=${s3GetCount}, S3 PUTs=${s3PutCount})`);
} finally {
  s3Server.stop(true);
}
