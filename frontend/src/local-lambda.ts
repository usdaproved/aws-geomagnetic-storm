import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import * as path from 'node:path';

interface S3Object {
  bytes: Uint8Array;
  etag: string;
  meta: Record<string, string>;
}

interface PendingInvocation {
  id: string;
  payloadText: string;
  resolve: (result: { ok: boolean; body: string }) => void;
  reject: (err: Error) => void;
}

export interface LocalLambdaHandle {
  invokeEndpoint: string;
  functionName: string;
  region: string;
  stop: () => Promise<void>;
}

const BUCKET_NAME = 'local-geomagnetic-storm-bucket';
const DB_KEY = 'db.sqlite';
const WAL_PREFIX = 'wal';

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

function makeEtag(data: Uint8Array): string {
  const hasher = new Bun.CryptoHasher('md5');
  hasher.update(data);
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

export async function startLocalLambda(opts: {
  bootstrapPath?: string;
  simulatedLatencyMs?: number;
  compactMaxWalSegments?: number;
  quiet?: boolean;
} = {}): Promise<LocalLambdaHandle> {
  const bootstrapPath =
    opts.bootstrapPath ?? path.resolve(import.meta.dir, '../../build/lambda/bootstrap');
  if (!fs.existsSync(bootstrapPath)) {
    throw new Error(
      `Local bootstrap binary not found at ${bootstrapPath}. Run ./build.sh first, or run without --local to target AWS.`,
    );
  }

  const simulatedLatencyMs = Math.max(0, opts.simulatedLatencyMs ?? 0);
  const compactMaxWalSegments = opts.compactMaxWalSegments ?? 32;

  // ---------------------------------------------------------------------------
  // 1. In-memory Mock S3 Server (HTTP/1.1 Keep-Alive)
  // ---------------------------------------------------------------------------
  const s3Store = new Map<string, S3Object>();
  const s3Sockets = new Set<Socket>();

  const s3Server = http.createServer(async (req, res) => {
    const host = req.headers.host ?? '127.0.0.1';
    const url = new URL(req.url ?? '/', `http://${host}`);
    const pathname = url.pathname.replace(/^\/+/, '');
    const amzSha = String(req.headers['x-amz-content-sha256'] ?? '');

    // ListObjectsV2
    if (req.method === 'GET' && pathname === BUCKET_NAME && url.searchParams.get('list-type') === '2') {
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
      const pageSize = 1000;
      const startIdx = contToken ? Number.parseInt(contToken, 10) : 0;
      const pageKeys = allKeys.slice(startIdx, startIdx + pageSize);
      const hasMore = startIdx + pageSize < allKeys.length;

      let xml = '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">';
      xml += `<Name>${xmlEscape(BUCKET_NAME)}</Name>`;
      xml += `<Prefix>${xmlEscape(prefix)}</Prefix>`;
      xml += `<KeyCount>${pageKeys.length}</KeyCount>`;
      xml += `<IsTruncated>${hasMore ? 'true' : 'false'}</IsTruncated>`;
      if (hasMore) xml += `<NextContinuationToken>${startIdx + pageSize}</NextContinuationToken>`;
      for (const k of pageKeys) xml += `<Contents><Key>${xmlEscape(k)}</Key></Contents>`;
      xml += '</ListBucketResult>';
      sendNodeResp(res, 200, xml, { 'Content-Type': 'application/xml' });
      return;
    }

    // DeleteObjects
    if (req.method === 'POST' && pathname === BUCKET_NAME && url.searchParams.has('delete')) {
      const body = await readNodeReqBody(req);
      const contentMd5 = String(req.headers['content-md5'] ?? '');
      if (contentMd5 && contentMd5 !== md5Base64(body)) {
        sendNodeResp(res, 400, '<Error><Code>BadDigest</Code></Error>');
        return;
      }
      const xmlText = Buffer.from(body).toString('utf8');
      for (const m of xmlText.matchAll(/<Key>([^<]+)<\/Key>/g)) {
        s3Store.delete(`${BUCKET_NAME}/${m[1]}`);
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
      if (amzSha && amzSha !== sha256Hex(body)) {
        sendNodeResp(res, 400, '<Error><Code>XAmzContentSHA256Mismatch</Code></Error>');
        return;
      }
      const ifMatch = req.headers['if-match'] ? String(req.headers['if-match']) : null;
      const ifNoneMatch = req.headers['if-none-match'] ? String(req.headers['if-none-match']) : null;
      const existing = s3Store.get(pathname);
      if (ifNoneMatch === '*' && existing) {
        sendNodeResp(res, 412, '<Error><Code>PreconditionFailed</Code></Error>');
        return;
      }
      if (ifMatch !== null && (!existing || existing.etag !== ifMatch)) {
        sendNodeResp(res, 412, '<Error><Code>PreconditionFailed</Code></Error>');
        return;
      }
      const meta: Record<string, string> = {};
      for (const [hname, hval] of Object.entries(req.headers)) {
        if (hname.startsWith('x-amz-meta-') && typeof hval === 'string') meta[hname] = hval;
      }
      const etag = makeEtag(body);
      s3Store.set(pathname, { bytes: body, etag, meta });
      sendNodeResp(res, 200, '', { ETag: etag });
      return;
    }

    sendNodeResp(res, 405, 'Method Not Allowed');
  });

  s3Server.on('connection', (sock) => {
    s3Sockets.add(sock);
    sock.on('close', () => s3Sockets.delete(sock));
  });

  await new Promise<void>((resolve) => s3Server.listen(0, '127.0.0.1', resolve));
  const s3Addr = s3Server.address() as AddressInfo;
  const s3Endpoint = `http://127.0.0.1:${s3Addr.port}`;

  // ---------------------------------------------------------------------------
  // 2. Local Lambda Runtime API + Strict Concurrency=1 Invoke Gate (returns 429)
  // ---------------------------------------------------------------------------
  let inFlight: PendingInvocation | null = null;
  let queuedForNextPoll: PendingInvocation | null = null;
  let waitingRuntimePoll: ((inv: PendingInvocation) => void) | null = null;
  let reqSeq = 0;

  let runtimeReadyResolve!: () => void;
  let runtimeReadyReject!: (err: Error) => void;
  const runtimeReady = new Promise<void>((resolve, reject) => {
    runtimeReadyResolve = resolve;
    runtimeReadyReject = reject;
  });
  let runtimeReadySettled = false;

  const runtimeServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);

      if (req.method === 'POST' && url.pathname === '/2018-06-01/runtime/init/error') {
        const body = await req.text();
        if (!runtimeReadySettled) {
          runtimeReadySettled = true;
          runtimeReadyReject(new Error(`Local Lambda init error: ${body}`));
        }
        return new Response(JSON.stringify({ status: 'OK' }), { status: 202 });
      }

      if (req.method === 'GET' && url.pathname === '/2018-06-01/runtime/invocation/next') {
        if (!runtimeReadySettled) {
          runtimeReadySettled = true;
          runtimeReadyResolve();
        }
        let inv: PendingInvocation;
        if (queuedForNextPoll) {
          inv = queuedForNextPoll;
          queuedForNextPoll = null;
        } else {
          inv = await new Promise<PendingInvocation>((resolve) => {
            waitingRuntimePoll = resolve;
          });
        }
        return new Response(inv.payloadText, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Lambda-Runtime-Aws-Request-Id': inv.id,
            'Lambda-Runtime-Deadline-Ms': String(Date.now() + 30_000),
            'Lambda-Runtime-Invoked-Function-Arn':
              'arn:aws:lambda:us-east-2:000000000000:function:LocalGeomagneticStormFunction',
            'Lambda-Runtime-Trace-Id': 'Root=1-00000000-000000000000000000000000',
          },
        });
      }

      const respMatch = url.pathname.match(/^\/2018-06-01\/runtime\/invocation\/([^/]+)\/response$/);
      if (req.method === 'POST' && respMatch) {
        const body = await req.text();
        if (inFlight && inFlight.id === respMatch[1]) {
          const done = inFlight;
          done.resolve({ ok: true, body });
        }
        return new Response(JSON.stringify({ status: 'OK' }), { status: 202 });
      }

      const errMatch = url.pathname.match(/^\/2018-06-01\/runtime\/invocation\/([^/]+)\/error$/);
      if (req.method === 'POST' && errMatch) {
        const body = await req.text();
        if (inFlight && inFlight.id === errMatch[1]) {
          const done = inFlight;
          done.resolve({ ok: false, body });
        }
        return new Response(JSON.stringify({ status: 'OK' }), { status: 202 });
      }

      return new Response('Not Found', { status: 404 });
    },
  });

  const invokeServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== 'POST' || !/^\/2015-03-31\/functions\/[^/]+\/invocations$/.test(url.pathname)) {
        return new Response('Not Found', { status: 404 });
      }

      // Strict reservedConcurrentExecutions = 1 gate!
      if (inFlight !== null) {
        return new Response(
          JSON.stringify({
            Type: 'User',
            message: 'Rate Exceeded.',
          }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'x-amzn-errortype': 'TooManyRequestsException',
            },
          },
        );
      }

      const payloadText = await req.text();
      const id = `local-req-${++reqSeq}`;

      let resolveInv!: (result: { ok: boolean; body: string }) => void;
      let rejectInv!: (err: Error) => void;
      const resultPromise = new Promise<{ ok: boolean; body: string }>((resolve, reject) => {
        resolveInv = resolve;
        rejectInv = reject;
      });

      const inv: PendingInvocation = { id, payloadText, resolve: resolveInv, reject: rejectInv };
      inFlight = inv;
      if (waitingRuntimePoll) {
        const wake = waitingRuntimePoll;
        waitingRuntimePoll = null;
        wake(inv);
      } else {
        queuedForNextPoll = inv;
      }

      try {
        const result = await resultPromise;
        if (simulatedLatencyMs > 0) {
          await Bun.sleep(simulatedLatencyMs);
        }
        if (result.ok) {
          return new Response(result.body, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(result.body, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Amz-Function-Error': 'Unhandled',
          },
        });
      } finally {
        if (inFlight && inFlight.id === id) {
          inFlight = null;
        }
      }
    },
  });

  const proc = Bun.spawn([bootstrapPath], {
    env: {
      ...process.env,
      AWS_LAMBDA_RUNTIME_API: `${runtimeServer.hostname}:${runtimeServer.port}`,
      BUCKET_NAME,
      DB_KEY,
      WAL_PREFIX,
      COMPACT_MAX_WAL_SEGMENTS: String(compactMaxWalSegments),
      COMPACT_MAX_WAL_BYTES: '4194304',
      COMPACT_MAX_AGE_SECONDS: '86400',
      AWS_REGION: 'us-east-2',
      AWS_ACCESS_KEY_ID: 'local-access-key',
      AWS_SECRET_ACCESS_KEY: 'local-secret-key',
      AWS_SESSION_TOKEN: 'local-session-token',
      S3_ENDPOINT_URL: s3Endpoint,
    },
    stdout: opts.quiet ? 'ignore' : 'inherit',
    stderr: opts.quiet ? 'ignore' : 'inherit',
  });

  // Wait until bootstrap finishes cold start init and hits /invocation/next
  const initTimer = setTimeout(() => {
    if (!runtimeReadySettled) {
      runtimeReadySettled = true;
      runtimeReadyReject(new Error('Timed out waiting for local bootstrap binary to initialize'));
    }
  }, 10_000);

  try {
    await runtimeReady;
  } finally {
    clearTimeout(initTimer);
  }

  return {
    invokeEndpoint: `http://${invokeServer.hostname}:${invokeServer.port}`,
    functionName: 'LocalGeomagneticStormFunction',
    region: 'us-east-2',
    async stop() {
      proc.kill();
      await proc.exited;
      invokeServer.stop(true);
      runtimeServer.stop(true);
      for (const sock of s3Sockets) sock.destroy();
      s3Sockets.clear();
      s3Server.close();
    },
  };
}
