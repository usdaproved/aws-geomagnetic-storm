import * as fs from 'node:fs';
import * as path from 'node:path';
import { AwsCredentialProvider, discoverStackOutputs } from './aws-sigv4';
import {
  DEFAULT_RETRY_POLICY,
  LambdaDbClient,
  LambdaInvokeError,
  type JitterMode,
  type RetryPolicy,
  type StormInput,
} from './lambda-client';
import { LoadTestRunner, type LoadTestConfig, type LoadTestStatus, type WorkloadType } from './load-runner';
import { startLocalLambda, type LocalLambdaHandle } from './local-lambda';
import { MetricsCollector } from './metrics';

function parseArgs(argv: string[]) {
  const opts = {
    port: Number(process.env.PORT || 3000),
    host: process.env.HOST || '127.0.0.1',
    local: false,
    localLatencyMs: Number(process.env.LOCAL_LATENCY_MS || 0),
    functionName: process.env.LAMBDA_FUNCTION_NAME || '',
    stackName: process.env.CDK_STACK_NAME || 'GeomagneticStormStack',
    region: process.env.AWS_REGION || '',
    profile: process.env.AWS_PROFILE || '',
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    switch (a) {
      case '--port':
      case '-p':
        opts.port = Number(next());
        break;
      case '--host':
        opts.host = next();
        break;
      case '--local':
        opts.local = true;
        break;
      case '--local-latency-ms':
        opts.localLatencyMs = Number(next());
        break;
      case '--function':
        opts.functionName = next();
        break;
      case '--stack':
        opts.stackName = next();
        break;
      case '--region':
        opts.region = next();
        break;
      case '--profile':
        opts.profile = next();
        break;
      case '-h':
      case '--help':
        console.log(`
Geomagnetic Storm Local Web Server

Usage:
  bun run src/server.ts [options]

Options:
  -p, --port <port>           HTTP port to bind locally (default: 3000)
  --host <host>               Bind address (default: 127.0.0.1)
  --local                     Run against local build/lambda/bootstrap with concurrency=1 429 gate
  --local-latency-ms <ms>     Extra simulated latency per local invocation (default: 0)
  --function <name>           AWS Lambda function name (or LAMBDA_FUNCTION_NAME / stack auto-discovery)
  --stack <name>              CloudFormation stack name (default: GeomagneticStormStack)
  --region <region>           AWS region (default: AWS_REGION / ~/.aws/config / us-east-2)
  --profile <profile>         AWS profile (default: AWS_PROFILE / default)
`);
        process.exit(0);
      default:
        throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function handleApiError(err: unknown): Response {
  if (err instanceof LambdaInvokeError) {
    const status = err.exhausted429 ? 429 : err.httpStatus && err.httpStatus >= 400 ? err.httpStatus : 502;
    return jsonResp(
      {
        error: err.message,
        errorType: err.errorType,
        exhausted429: err.exhausted429,
        attempts: err.attempts,
        retries: err.retries,
        statusTrail: err.statusTrail,
        e2eLatencyMs: err.e2eLatencyMs,
        backoffWaitMs: err.backoffWaitMs,
      },
      status,
    );
  }
  return jsonResp({ error: err instanceof Error ? err.message : String(err) }, 500);
}

function parseStormInput(body: unknown): StormInput {
  if (!body || typeof body !== 'object') throw new Error('Request body must be a JSON object');
  const b = body as Record<string, unknown>;
  const code = typeof b.code === 'string' ? b.code.trim() : '';
  if (!code) throw new Error('Field "code" is required');

  const kp =
    b.kp === null || b.kp === undefined || b.kp === ''
      ? null
      : Number(b.kp);
  if (kp !== null && !Number.isInteger(kp)) throw new Error('Field "kp" must be an integer or empty');

  const flux =
    b.flux === null || b.flux === undefined || b.flux === ''
      ? null
      : Number(b.flux);
  if (flux !== null && !Number.isFinite(flux)) throw new Error('Field "flux" must be a finite number or empty');

  const note = b.note === null || b.note === undefined || b.note === '' ? null : String(b.note);
  const active = Boolean(b.active);

  return { code, kp, flux, note, active };
}

function parseRetryPolicyPatch(body: unknown, base: RetryPolicy): RetryPolicy {
  if (!body || typeof body !== 'object') return { ...base };
  const b = body as Record<string, unknown>;
  const jitter = b.jitter === 'full' || b.jitter === 'equal' || b.jitter === 'none' ? (b.jitter as JitterMode) : base.jitter;
  return {
    enabled: typeof b.enabled === 'boolean' ? b.enabled : base.enabled,
    maxRetries:
      typeof b.maxRetries === 'number' && Number.isFinite(b.maxRetries)
        ? Math.max(0, Math.min(50, Math.floor(b.maxRetries)))
        : base.maxRetries,
    baseDelayMs:
      typeof b.baseDelayMs === 'number' && Number.isFinite(b.baseDelayMs)
        ? Math.max(5, Math.min(10_000, Math.floor(b.baseDelayMs)))
        : base.baseDelayMs,
    maxDelayMs:
      typeof b.maxDelayMs === 'number' && Number.isFinite(b.maxDelayMs)
        ? Math.max(10, Math.min(30_000, Math.floor(b.maxDelayMs)))
        : base.maxDelayMs,
    jitter,
    retryServerErrors: typeof b.retryServerErrors === 'boolean' ? b.retryServerErrors : base.retryServerErrors,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sessionMetrics = new MetricsCollector();
  let localHandle: LocalLambdaHandle | null = null;
  let client: LambdaDbClient;

  if (args.local) {
    console.log(`[server] Starting local Lambda emulator (latency=${args.localLatencyMs}ms)...`);
    localHandle = await startLocalLambda({ simulatedLatencyMs: args.localLatencyMs });
    client = new LambdaDbClient({
      mode: 'local',
      functionName: localHandle.functionName,
      region: localHandle.region,
      localEndpoint: localHandle.invokeEndpoint,
      defaultCollectors: [sessionMetrics],
      retryPolicy: DEFAULT_RETRY_POLICY,
    });
  } else {
    const credProvider = new AwsCredentialProvider({
      profile: args.profile || undefined,
      region: args.region || undefined,
    });
    let functionName = args.functionName;
    if (!functionName) {
      console.log(`[server] Discovering FunctionName from CloudFormation stack "${args.stackName}" (${credProvider.region})...`);
      const outputs = await discoverStackOutputs(args.stackName, credProvider);
      if (!outputs.functionName) {
        throw new Error(
          `Could not find FunctionName output in stack "${args.stackName}". Pass --function <name> or set LAMBDA_FUNCTION_NAME.`,
        );
      }
      functionName = outputs.functionName;
    }
    client = new LambdaDbClient({
      mode: 'aws',
      functionName,
      region: credProvider.region,
      credentialProvider: credProvider,
      defaultCollectors: [sessionMetrics],
      retryPolicy: DEFAULT_RETRY_POLICY,
    });
  }

  // Ensure the storms table exists on startup (non-fatal if offline/throttled transiently)
  try {
    await client.ensureSchema({ collectors: [] });
  } catch (err) {
    console.warn(`[server] Initial schema check warning: ${err instanceof Error ? err.message : String(err)}`);
  }

  let activeRunner: LoadTestRunner | null = null;
  const runHistory: LoadTestStatus[] = [];
  const MAX_HISTORY = 15;

  function summarizeRun(st: LoadTestStatus) {
    return {
      id: st.id,
      status: st.status,
      startedAt: st.startedAt,
      finishedAt: st.finishedAt,
      config: st.config,
      completedOps: st.completedOps,
      targetOps: st.targetOps,
      cleanedUpRows: st.cleanedUpRows,
      summary: {
        elapsedMs: st.metrics.elapsedMs,
        totalAttempts: st.metrics.http.totalAttempts,
        non200Percent: st.metrics.http.non200Percent,
        http429Count: st.metrics.http.http429Count,
        http429Percent: st.metrics.http.http429Percent,
        successRatePercent: st.metrics.operations.successRatePercent,
        p50E2eMs: st.metrics.operations.e2eLatencyMs.p50,
        p95E2eMs: st.metrics.operations.e2eLatencyMs.p95,
        opsPerSec: st.metrics.throughput.opsPerSec,
      },
    };
  }

  const publicDir = path.resolve(import.meta.dir, '../public');
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
  };

  function serveStaticFile(relPath: string): Response {
    const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullPath = path.join(publicDir, safePath);
    if (!fullPath.startsWith(publicDir) || !fs.existsSync(fullPath)) {
      return new Response('Not Found', { status: 404 });
    }
    const ext = path.extname(fullPath);
    return new Response(Bun.file(fullPath), {
      headers: {
        'Content-Type': mimeTypes[ext] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache',
      },
    });
  }

  const server = Bun.serve({
    hostname: args.host,
    port: args.port,
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      try {
        // ---------------------------------------------------------------------
        // Config & Proxy 429 Policy
        // ---------------------------------------------------------------------
        if (req.method === 'GET' && pathname === '/api/config') {
          const snap = sessionMetrics.snapshot();
          return jsonResp({
            mode: client.mode,
            functionName: client.functionName,
            region: client.region,
            localLatencyMs: args.local ? args.localLatencyMs : null,
            retryPolicy: client.getRetryPolicy(),
            db: snap.db,
          });
        }

        if (req.method === 'POST' && pathname === '/api/config/retry') {
          const body = await req.json();
          const nextPolicy = parseRetryPolicyPatch(body, client.getRetryPolicy());
          const updated = client.setRetryPolicy(nextPolicy);
          return jsonResp({ retryPolicy: updated });
        }

        // ---------------------------------------------------------------------
        // Storms CRUD
        // ---------------------------------------------------------------------
        if (req.method === 'POST' && pathname === '/api/init') {
          const meta = await client.ensureSchema();
          return jsonResp({ ok: true, meta });
        }

        if (req.method === 'POST' && pathname === '/api/seed') {
          const meta = await client.seedSamples();
          const listed = await client.listStorms();
          return jsonResp({ storms: listed.storms, meta });
        }

        if (req.method === 'GET' && pathname === '/api/storms') {
          try {
            const result = await client.listStorms();
            return jsonResp(result);
          } catch (err) {
            // Auto-create table on first visit if storms table doesn't exist yet
            if (err instanceof LambdaInvokeError && err.message.includes('no such table: storms')) {
              await client.ensureSchema({ collectors: [] });
              const result = await client.listStorms();
              return jsonResp(result);
            }
            throw err;
          }
        }

        if (req.method === 'POST' && pathname === '/api/storms') {
          const input = parseStormInput(await req.json());
          const created = await client.createStorm(input);
          return jsonResp(created, 201);
        }

        const stormIdMatch = pathname.match(/^\/api\/storms\/(\d+)$/);
        if (stormIdMatch) {
          const id = Number.parseInt(stormIdMatch[1], 10);
          if (req.method === 'PUT') {
            const input = parseStormInput(await req.json());
            const updated = await client.updateStorm(id, input);
            return jsonResp(updated);
          }
          if (req.method === 'DELETE') {
            const deleted = await client.deleteStorm(id);
            return jsonResp(deleted);
          }
        }

        // ---------------------------------------------------------------------
        // Session Metrics
        // ---------------------------------------------------------------------
        if (req.method === 'GET' && pathname === '/api/metrics') {
          return jsonResp(sessionMetrics.snapshot());
        }

        if (req.method === 'POST' && pathname === '/api/metrics/reset') {
          sessionMetrics.reset();
          return jsonResp({ ok: true, snapshot: sessionMetrics.snapshot() });
        }

        // ---------------------------------------------------------------------
        // Load Test Exerciser
        // ---------------------------------------------------------------------
        if (req.method === 'POST' && pathname === '/api/bench/start') {
          if (activeRunner && activeRunner.getStatus().status === 'running') {
            return jsonResp({ error: 'A load test is already running. Stop it first.' }, 409);
          }
          const body = (await req.json()) as Record<string, unknown>;
          const workload: WorkloadType =
            body.workload === 'read' || body.workload === 'write' || body.workload === 'crud' || body.workload === 'mixed'
              ? body.workload
              : 'mixed';
          const runConfig: LoadTestConfig = {
            concurrency: Number(body.concurrency ?? 4),
            mode: body.mode === 'duration' ? 'duration' : 'requests',
            totalRequests: Number(body.totalRequests ?? 60),
            durationSec: Number(body.durationSec ?? 15),
            workload,
            writePercent: Number(body.writePercent ?? 25),
            retryPolicy: parseRetryPolicyPatch(body.retryPolicy, client.getRetryPolicy()),
            cleanup: body.cleanup !== false,
          };

          const runner = new LoadTestRunner(client, runConfig);
          activeRunner = runner;
          runner.start().then((finalStatus) => {
            runHistory.unshift(finalStatus);
            if (runHistory.length > MAX_HISTORY) runHistory.length = MAX_HISTORY;
            if (activeRunner?.id === runner.id) activeRunner = null;
          });

          return jsonResp({ run: runner.getStatus() }, 202);
        }

        if (req.method === 'POST' && pathname === '/api/bench/stop') {
          if (activeRunner) {
            activeRunner.stop();
            return jsonResp({ ok: true, run: activeRunner.getStatus() });
          }
          return jsonResp({ ok: true, run: null });
        }

        if (req.method === 'GET' && pathname === '/api/bench/status') {
          const active = activeRunner ? activeRunner.getStatus() : null;
          const latest = active ?? runHistory[0] ?? null;
          return jsonResp({
            activeRun: active,
            latestRun: latest,
            history: runHistory.map(summarizeRun),
          });
        }

        const runMatch = pathname.match(/^\/api\/bench\/runs\/([^/]+)$/);
        if (req.method === 'GET' && runMatch) {
          const id = runMatch[1];
          if (activeRunner?.id === id) return jsonResp(activeRunner.getStatus());
          const found = runHistory.find((r) => r.id === id);
          if (!found) return jsonResp({ error: 'Run not found' }, 404);
          return jsonResp(found);
        }

        // ---------------------------------------------------------------------
        // Static UI & Tab Routes
        // ---------------------------------------------------------------------
        if (req.method === 'GET') {
          if (pathname === '/' || pathname === '/crud' || pathname === '/load' || pathname === '/metrics') {
            return serveStaticFile('index.html');
          }
          return serveStaticFile(pathname.replace(/^\/+/, ''));
        }

        return new Response('Not Found', { status: 404 });
      } catch (err) {
        return handleApiError(err);
      }
    },
  });

  console.log(
    `[server] Geomagnetic Storm UI running at http://${server.hostname}:${server.port}\n` +
      `[server] Target: ${client.mode.toUpperCase()} | Function: ${client.functionName} | Region: ${client.region}`,
  );

  const shutdown = async () => {
    console.log('\n[server] Shutting down...');
    if (activeRunner) activeRunner.stop();
    server.stop(true);
    if (localHandle) await localHandle.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(`[server] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
