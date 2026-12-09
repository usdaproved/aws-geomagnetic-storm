import { AwsCredentialProvider, discoverStackOutputs } from './aws-sigv4';
import { DEFAULT_RETRY_POLICY, LambdaDbClient, type JitterMode, type RetryPolicy } from './lambda-client';
import { LoadTestRunner, type LoadTestConfig, type WorkloadType } from './load-runner';
import { startLocalLambda, type LocalLambdaHandle } from './local-lambda';

function printHelp() {
  console.log(`
Geomagnetic Storm DB Load Runner & Metrics CLI

Usage:
  bun run src/bench.ts [options]

Target Options:
  --local                     Spawn build/lambda/bootstrap locally with a concurrency=1 429 gate
  --local-latency-ms <ms>     Extra simulated latency per local invocation (default: 0)
  --function <name>           AWS Lambda function name (default: LAMBDA_FUNCTION_NAME or stack auto-discovery)
  --stack <name>              CloudFormation stack name for auto-discovery (default: GeomagneticStormStack)
  --region <region>           AWS region (default: AWS_REGION or ~/.aws/config or us-east-2)
  --profile <profile>         AWS profile (default: AWS_PROFILE or default)

Workload Options:
  -c, --concurrency <n>       Concurrent workers (default: 4; >1 provokes Lambda 429s)
  -n, --requests <n>          Total logical operations to execute (default: 60)
  -d, --duration <sec>        Run for N seconds instead of fixed request count
  -w, --workload <type>       Workload: mixed | read | write | crud (default: mixed)
  --write-percent <0-100>     Write percentage for mixed workload (default: 25)
  --no-cleanup                Keep BENCH-* rows in the storms table after the run

429 Retry Policy Options:
  --no-retry                  Disable 429 retries (measure raw failure rate)
  --max-retries <n>           Max retries per operation (default: ${DEFAULT_RETRY_POLICY.maxRetries})
  --base-delay-ms <ms>        Initial exponential backoff delay (default: ${DEFAULT_RETRY_POLICY.baseDelayMs})
  --max-delay-ms <ms>         Maximum backoff cap (default: ${DEFAULT_RETRY_POLICY.maxDelayMs})
  --jitter <mode>             Jitter: full | equal | none (default: ${DEFAULT_RETRY_POLICY.jitter})

Output Options:
  --json                      Print final report as JSON only
  -h, --help                  Show this help
`);
}

function parseArgs(argv: string[]) {
  const opts = {
    local: false,
    localLatencyMs: 0,
    functionName: process.env.LAMBDA_FUNCTION_NAME || '',
    stackName: process.env.CDK_STACK_NAME || 'GeomagneticStormStack',
    region: process.env.AWS_REGION || '',
    profile: process.env.AWS_PROFILE || '',
    concurrency: 4,
    mode: 'requests' as 'requests' | 'duration',
    totalRequests: 60,
    durationSec: 15,
    workload: 'mixed' as WorkloadType,
    writePercent: 25,
    cleanup: true,
    json: false,
    retryPolicy: { ...DEFAULT_RETRY_POLICY } as RetryPolicy,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    switch (a) {
      case '-h':
      case '--help':
        printHelp();
        process.exit(0);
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
      case '-c':
      case '--concurrency':
        opts.concurrency = Number(next());
        break;
      case '-n':
      case '--requests':
        opts.mode = 'requests';
        opts.totalRequests = Number(next());
        break;
      case '-d':
      case '--duration':
        opts.mode = 'duration';
        opts.durationSec = Number(next());
        break;
      case '-w':
      case '--workload': {
        const w = next() as WorkloadType;
        if (!['mixed', 'read', 'write', 'crud'].includes(w)) {
          throw new Error(`Invalid workload "${w}" (expected mixed|read|write|crud)`);
        }
        opts.workload = w;
        break;
      }
      case '--write-percent':
        opts.writePercent = Number(next());
        break;
      case '--no-cleanup':
        opts.cleanup = false;
        break;
      case '--no-retry':
        opts.retryPolicy.enabled = false;
        break;
      case '--max-retries':
        opts.retryPolicy.maxRetries = Number(next());
        break;
      case '--base-delay-ms':
        opts.retryPolicy.baseDelayMs = Number(next());
        break;
      case '--max-delay-ms':
        opts.retryPolicy.maxDelayMs = Number(next());
        break;
      case '--jitter': {
        const j = next() as JitterMode;
        if (!['full', 'equal', 'none'].includes(j)) {
          throw new Error(`Invalid jitter "${j}" (expected full|equal|none)`);
        }
        opts.retryPolicy.jitter = j;
        break;
      }
      case '--json':
        opts.json = true;
        break;
      default:
        throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function pad(s: string | number, width: number): string {
  return String(s).padStart(width, ' ');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let localHandle: LocalLambdaHandle | null = null;

  try {
    let client: LambdaDbClient;

    if (args.local) {
      if (!args.json) {
        console.error(`[bench] Starting local Lambda emulator (latency=${args.localLatencyMs}ms)...`);
      }
      localHandle = await startLocalLambda({
        simulatedLatencyMs: args.localLatencyMs,
        quiet: true,
      });
      client = new LambdaDbClient({
        mode: 'local',
        functionName: localHandle.functionName,
        region: localHandle.region,
        localEndpoint: localHandle.invokeEndpoint,
        retryPolicy: args.retryPolicy,
      });
    } else {
      const credProvider = new AwsCredentialProvider({
        profile: args.profile || undefined,
        region: args.region || undefined,
      });
      let functionName = args.functionName;
      if (!functionName) {
        if (!args.json) {
          console.error(`[bench] Discovering FunctionName from stack "${args.stackName}" (${credProvider.region})...`);
        }
        const outputs = await discoverStackOutputs(args.stackName, credProvider);
        if (!outputs.functionName) {
          throw new Error(
            `Could not find FunctionName output in stack "${args.stackName}". Pass --function <name> explicitly.`,
          );
        }
        functionName = outputs.functionName;
      }
      client = new LambdaDbClient({
        mode: 'aws',
        functionName,
        region: credProvider.region,
        credentialProvider: credProvider,
        retryPolicy: args.retryPolicy,
      });
    }

    const runCfg: LoadTestConfig = {
      concurrency: args.concurrency,
      mode: args.mode,
      totalRequests: args.totalRequests,
      durationSec: args.durationSec,
      workload: args.workload,
      writePercent: args.writePercent,
      retryPolicy: args.retryPolicy,
      cleanup: args.cleanup,
    };

    if (!args.json) {
      console.error(
        `[bench] Target=${client.mode.toUpperCase()} (${client.functionName}, ${client.region}) | ` +
          `concurrency=${runCfg.concurrency} | workload=${runCfg.workload}` +
          `${runCfg.workload === 'mixed' ? `(${runCfg.writePercent}%W)` : ''} | ` +
          `${runCfg.mode === 'requests' ? `requests=${runCfg.totalRequests}` : `duration=${runCfg.durationSec}s`} | ` +
          `retries=${runCfg.retryPolicy.enabled ? `on(max=${runCfg.retryPolicy.maxRetries},base=${runCfg.retryPolicy.baseDelayMs}ms,${runCfg.retryPolicy.jitter})` : 'OFF'}`,
      );
    }

    const runner = new LoadTestRunner(client, runCfg);
    process.on('SIGINT', () => {
      if (!args.json) console.error('\n[bench] Stopping early...');
      runner.stop();
    });

    const result = await runner.start(
      args.json
        ? undefined
        : (st) => {
            const m = st.metrics;
            const target = st.targetOps ? `/${st.targetOps}` : '';
            process.stderr.write(
              `\r[bench] ops=${st.completedOps}${target} | attempts=${m.http.totalAttempts} | ` +
                `non-200=${m.http.non200Percent.toFixed(1)}% (429=${m.http.http429Count}) | ` +
                `e2e p50=${m.operations.e2eLatencyMs.p50}ms p95=${m.operations.e2eLatencyMs.p95}ms   `,
            );
          },
    );

    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    const m = result.metrics;
    console.error('');
    console.log('\n==================== BENCHMARK REPORT ====================');
    console.log(`Status          : ${result.status.toUpperCase()}`);
    console.log(`Elapsed         : ${(m.elapsedMs / 1000).toFixed(2)}s`);
    console.log(`Throughput      : ${m.throughput.opsPerSec} ops/s  (${m.throughput.attemptsPerSec} raw attempts/s)`);
    console.log('');
    console.log('--- Raw HTTP Attempts ---');
    console.log(`Total Attempts  : ${m.http.totalAttempts}`);
    console.log(`HTTP 200        : ${m.http.http200Count}`);
    console.log(`Non-200         : ${m.http.non200Count} (${m.http.non200Percent.toFixed(2)}%)`);
    console.log(`HTTP 429        : ${m.http.http429Count} (${m.http.http429Percent.toFixed(2)}%)`);
    console.log(`Function Errors : ${m.http.functionErrorCount}`);
    console.log(`Status Counts   : ${JSON.stringify(m.http.statusCounts)}`);
    console.log('');
    console.log('--- Logical Operations (after graceful 429 handling) ---');
    console.log(`Total Ops       : ${m.operations.total}`);
    console.log(`Succeeded       : ${m.operations.succeeded} (${m.operations.successRatePercent.toFixed(2)}%)`);
    console.log(`Failed          : ${m.operations.failed} (429 exhausted: ${m.operations.exhausted429})`);
    console.log(
      `Retries         : ${m.operations.totalRetries} total | ${m.operations.retriedCount} ops retried (${m.operations.retriedPercent.toFixed(1)}%) | avg=${m.operations.avgRetriesPerOp} max=${m.operations.maxRetriesForOp}`,
    );
    console.log(
      `Backoff Wait    : ${m.operations.totalBackoffWaitMs}ms total (avg ${m.operations.avgBackoffWaitMs}ms/op)`,
    );
    console.log('');
    console.log('--- Latency (ms) ---');
    console.log('Series            Count      Min     Mean      p50      p90      p95      p99      Max');
    const rows: [string, typeof m.operations.e2eLatencyMs][] = [
      ['E2E Operation   ', m.operations.e2eLatencyMs],
      ['HTTP 200 Attempt', m.http.http200LatencyMs],
      ['HTTP 429 Attempt', m.http.http429LatencyMs],
      ['All Attempts    ', m.http.attemptLatencyMs],
    ];
    for (const [label, s] of rows) {
      console.log(
        `${label} ${pad(s.count, 7)} ${pad(s.min, 8)} ${pad(s.mean, 8)} ${pad(s.p50, 8)} ${pad(s.p90, 8)} ${pad(s.p95, 8)} ${pad(s.p99, 8)} ${pad(s.max, 8)}`,
      );
    }
    console.log('');
    console.log('--- Database Engine ---');
    console.log(
      `Writes=${m.db.writes} | Compactions=${m.db.compactions} | Gen=${m.db.latestGeneration ?? '-'} | WAL Seq=${m.db.latestWalSeq ?? '-'} | Cleaned Rows=${result.cleanedUpRows}`,
    );
    console.log('==========================================================\n');
  } finally {
    if (localHandle) await localHandle.stop();
  }
}

main().catch((err) => {
  console.error(`[bench] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
