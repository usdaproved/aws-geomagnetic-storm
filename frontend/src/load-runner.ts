import { LambdaDbClient, LambdaInvokeError, type RetryPolicy } from './lambda-client';
import { MetricsCollector, type MetricsSnapshot } from './metrics';

export type WorkloadType = 'mixed' | 'read' | 'write' | 'crud';

export interface LoadTestConfig {
  concurrency: number;
  mode: 'requests' | 'duration';
  totalRequests: number;
  durationSec: number;
  workload: WorkloadType;
  writePercent: number;
  retryPolicy: RetryPolicy;
  cleanup: boolean;
}

export interface LoadTestStatus {
  id: string;
  status: 'running' | 'completed' | 'stopped' | 'failed';
  config: LoadTestConfig;
  startedAt: string;
  finishedAt: string | null;
  completedOps: number;
  targetOps: number | null;
  inFlight: number;
  cleanedUpRows: number;
  error: string | null;
  metrics: MetricsSnapshot;
}

export class LoadTestRunner {
  readonly id: string;
  readonly config: LoadTestConfig;
  private readonly client: LambdaDbClient;
  private readonly collector = new MetricsCollector();
  private readonly abortController = new AbortController();
  private readonly runTag: string;

  private status: 'running' | 'completed' | 'stopped' | 'failed' = 'running';
  private startedAt = new Date().toISOString();
  private finishedAt: string | null = null;
  private completedOps = 0;
  private inFlight = 0;
  private cleanedUpRows = 0;
  private error: string | null = null;
  private promise: Promise<LoadTestStatus> | null = null;

  constructor(client: LambdaDbClient, config: LoadTestConfig) {
    this.client = client;
    this.config = {
      concurrency: Math.max(1, Math.min(64, Math.floor(config.concurrency))),
      mode: config.mode === 'duration' ? 'duration' : 'requests',
      totalRequests: Math.max(1, Math.min(50_000, Math.floor(config.totalRequests))),
      durationSec: Math.max(1, Math.min(600, Math.floor(config.durationSec))),
      workload: config.workload,
      writePercent: Math.max(0, Math.min(100, Math.floor(config.writePercent))),
      retryPolicy: { ...config.retryPolicy },
      cleanup: config.cleanup,
    };
    this.id = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    this.runTag = this.id.slice(-8).toUpperCase();
  }

  start(onProgress?: (status: LoadTestStatus) => void): Promise<LoadTestStatus> {
    if (this.promise) return this.promise;
    this.promise = this.execute(onProgress);
    return this.promise;
  }

  stop() {
    if (this.status === 'running') {
      this.status = 'stopped';
      this.abortController.abort();
    }
  }

  getStatus(): LoadTestStatus {
    return {
      id: this.id,
      status: this.status,
      config: this.config,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      completedOps: this.completedOps,
      targetOps: this.config.mode === 'requests' ? this.config.totalRequests : null,
      inFlight: this.inFlight,
      cleanedUpRows: this.cleanedUpRows,
      error: this.error,
      metrics: this.collector.snapshot(),
    };
  }

  private async execute(onProgress?: (status: LoadTestStatus) => void): Promise<LoadTestStatus> {
    const signal = this.abortController.signal;
    const { concurrency, mode, totalRequests, durationSec, workload, writePercent, retryPolicy, cleanup } = this.config;

    try {
      // Ensure the storms table exists before starting timed benchmark workers
      await this.client.ensureSchema({ collectors: [], signal });
    } catch (err) {
      if (signal.aborted) {
        this.status = 'stopped';
      } else {
        this.status = 'failed';
        this.error = `Schema initialization failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      this.collector.markFinished();
      this.finishedAt = new Date().toISOString();
      return this.getStatus();
    }

    this.collector.reset();
    this.startedAt = new Date().toISOString();

    const deadlineMs = mode === 'duration' ? Date.now() + durationSec * 1000 : Number.POSITIVE_INFINITY;
    let issuedOps = 0;
    let writeSeq = 0;
    let didWrite = false;

    const progressTimer = onProgress
      ? setInterval(() => {
          onProgress(this.getStatus());
        }, 400)
      : null;

    const shouldContinue = (): boolean => {
      if (signal.aborted) return false;
      if (mode === 'requests') return issuedOps < totalRequests;
      return Date.now() < deadlineMs;
    };

    const claimOp = (): number | null => {
      if (!shouldContinue()) return null;
      issuedOps += 1;
      return issuedOps;
    };

    const runOneOp = async (
      opLabel: string,
      fn: () => Promise<unknown>,
    ): Promise<boolean> => {
      this.inFlight += 1;
      try {
        await fn();
        this.completedOps += 1;
        return true;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return false;
        }
        // LambdaInvokeError is already recorded in metrics collector
        if (err instanceof LambdaInvokeError) {
          this.completedOps += 1;
          return false;
        }
        this.completedOps += 1;
        return false;
      } finally {
        this.inFlight -= 1;
      }
    };

    const callOpts = {
      retryPolicy,
      collectors: [this.collector],
      signal,
    };

    const worker = async (workerIdx: number) => {
      while (shouldContinue()) {
        if (workload === 'crud') {
          // Each step in CRUD counts as 1 operation against targetOps
          if (claimOp() === null) break;
          const seq = ++writeSeq;
          const code = `BENCH-${this.runTag}-W${workerIdx}-${seq}`;
          let createdId: number | null = null;
          didWrite = true;

          await runOneOp('bench_create', async () => {
            const res = await this.client.invoke(
              {
                sql: 'INSERT INTO storms (code, kp, flux, note, active) VALUES (?, ?, ?, ?, ?)',
                params: [code, (seq % 9) + 1, Number((0.0002 * ((seq % 10) + 1)).toFixed(6)), `bench worker ${workerIdx}`, 1],
              },
              { ...callOpts, op: 'bench_create' },
            );
            createdId = res.data.results[0]?.last_insert_rowid ?? null;
          });

          if (!shouldContinue()) break;
          if (claimOp() === null) break;
          await runOneOp('bench_read', async () => {
            await this.client.invoke(
              {
                sql: 'SELECT id, code, kp, flux, note, active FROM storms WHERE code = ?',
                params: [code],
              },
              { ...callOpts, op: 'bench_read' },
            );
          });

          if (createdId !== null && shouldContinue()) {
            if (claimOp() === null) break;
            const idToEdit = createdId;
            await runOneOp('bench_update', async () => {
              await this.client.invoke(
                {
                  sql: 'UPDATE storms SET kp = ?, active = ? WHERE id = ?',
                  params: [((seq + 3) % 9) + 1, 0, idToEdit],
                },
                { ...callOpts, op: 'bench_update' },
              );
            });
          }

          if (createdId !== null && shouldContinue()) {
            if (claimOp() === null) break;
            const idToDel = createdId;
            await runOneOp('bench_delete', async () => {
              await this.client.invoke(
                {
                  sql: 'DELETE FROM storms WHERE id = ?',
                  params: [idToDel],
                },
                { ...callOpts, op: 'bench_delete' },
              );
            });
          }
          continue;
        }

        if (claimOp() === null) break;

        const doWrite =
          workload === 'write' || (workload === 'mixed' && Math.random() * 100 < writePercent);

        if (doWrite) {
          didWrite = true;
          const seq = ++writeSeq;
          const code = `BENCH-${this.runTag}-${seq}`;
          await runOneOp('bench_write', async () => {
            await this.client.invoke(
              {
                sql: 'INSERT INTO storms (code, kp, flux, note, active) VALUES (?, ?, ?, ?, ?)',
                params: [
                  code,
                  (seq % 9) + 1,
                  Number((0.0001 * ((seq % 25) + 1)).toFixed(6)),
                  `Load test row #${seq}`,
                  seq % 2,
                ],
              },
              { ...callOpts, op: 'bench_write' },
            );
          });
        } else {
          await runOneOp('bench_read', async () => {
            await this.client.invoke(
              {
                sql: 'SELECT id, code, kp, flux, note, active FROM storms ORDER BY id DESC LIMIT 50',
              },
              { ...callOpts, op: 'bench_read' },
            );
          });
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i + 1)));
      if (this.status === 'running') {
        this.status = signal.aborted ? 'stopped' : 'completed';
      }
    } catch (err) {
      if (this.status === 'running') {
        this.status = 'failed';
        this.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (progressTimer) clearInterval(progressTimer);
      this.collector.markFinished();
      this.finishedAt = new Date().toISOString();
    }

    // Best-effort cleanup of benchmark rows outside the measured window
    if (cleanup && didWrite) {
      try {
        const res = await this.client.invoke(
          {
            sql: 'DELETE FROM storms WHERE code LIKE ?',
            params: [`BENCH-${this.runTag}-%`],
          },
          {
            op: 'bench_cleanup',
            collectors: [],
            retryPolicy: { enabled: true, maxRetries: 12, baseDelayMs: 50, maxDelayMs: 2000, jitter: 'full', retryServerErrors: true },
          },
        );
        this.cleanedUpRows = res.data.results[0]?.changes ?? 0;
      } catch {
        // Ignore cleanup failure so benchmark metrics are still returned
      }
    }

    const finalStatus = this.getStatus();
    if (onProgress) onProgress(finalStatus);
    return finalStatus;
  }
}
