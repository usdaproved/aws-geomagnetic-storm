import * as path from 'node:path';

const bootstrapPath = path.resolve(import.meta.dir, '../../build/lambda/bootstrap');

const events = [
  { id: 'req-0001-cold', payload: { greeting: 'hello', source: 'local-invoke' } },
  { id: 'req-0002-warm', payload: { greeting: 'warm invocation', kp_index: 7 } },
];

let nextIdx = 0;
const receivedResponses: Array<{ id: string; body: string }> = [];
let resolveAll!: () => void;
let rejectAll!: (err: Error) => void;

const done = new Promise<void>((resolve, reject) => {
  resolveAll = resolve;
  rejectAll = reject;
});

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);

    if (req.method === 'GET' && url.pathname === '/2018-06-01/runtime/invocation/next') {
      if (nextIdx >= events.length) {
        // Hold briefly while shutdown runs
        await Bun.sleep(5000);
        return new Response('', { status: 503 });
      }
      const ev = events[nextIdx++];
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
      const body = await req.text();
      console.log(`[mock-runtime] response for ${id}: ${body}`);
      receivedResponses.push({ id, body });
      if (receivedResponses.length === events.length) {
        resolveAll();
      }
      return new Response(JSON.stringify({ status: 'OK' }), { status: 202 });
    }

    if (req.method === 'POST' && url.pathname.endsWith('/error')) {
      const body = await req.text();
      rejectAll(new Error(`Lambda reported error at ${url.pathname}: ${body}`));
      return new Response(JSON.stringify({ status: 'OK' }), { status: 202 });
    }

    return new Response('Not Found', { status: 404 });
  },
});

const apiAddr = `${server.hostname}:${server.port}`;
console.log(`[mock-runtime] listening on http://${apiAddr}`);
console.log(`[mock-runtime] launching ${bootstrapPath}`);

const proc = Bun.spawn([bootstrapPath], {
  env: {
    ...process.env,
    AWS_LAMBDA_RUNTIME_API: apiAddr,
    BUCKET_NAME: 'local-geomagnetic-storm-bucket',
  },
  stdout: 'inherit',
  stderr: 'inherit',
});

const timeout = setTimeout(() => {
  rejectAll(new Error('Timed out waiting for bootstrap responses'));
}, 10_000);

try {
  await done;
  clearTimeout(timeout);
  for (const r of receivedResponses) {
    const parsed = JSON.parse(r.body);
    if (parsed.message !== 'Hello from C on AWS Lambda!') {
      throw new Error(`Unexpected response payload for ${r.id}: ${r.body}`);
    }
    if (parsed.request_id !== r.id) {
      throw new Error(`Mismatched request_id for ${r.id}: ${parsed.request_id}`);
    }
    if (parsed.bucket_name !== 'local-geomagnetic-storm-bucket') {
      throw new Error(`Unexpected bucket_name for ${r.id}: ${parsed.bucket_name}`);
    }
  }
  console.log(`[mock-runtime] SUCCESS: verified ${receivedResponses.length} invocations!`);
} finally {
  proc.kill();
  server.stop(true);
}
