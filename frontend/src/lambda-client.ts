import { AwsCredentialProvider, signAwsRequest } from './aws-sigv4';
import type { MetricsCollector } from './metrics';

export type JitterMode = 'full' | 'equal' | 'none';

export interface RetryPolicy {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitter: JitterMode;
  retryServerErrors: boolean;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  enabled: true,
  maxRetries: 12,
  baseDelayMs: 50,
  maxDelayMs: 2500,
  jitter: 'full',
  retryServerErrors: true,
};

export type SqlParam = string | number | boolean | null | { blob: string };

export interface SqlStatement {
  sql: string;
  params?: SqlParam[];
}

export interface SqlStatementResult {
  columns: string[];
  rows: unknown[][];
  changes: number;
  last_insert_rowid: number;
}

export interface DbLambdaResponse {
  results: SqlStatementResult[];
  db_modified: boolean;
  etag: string | null;
  generation: number;
  wal_seq: number;
  compacted: boolean;
}

export interface InvokeMeta {
  op: string;
  attempts: number;
  retries: number;
  statusTrail: string[];
  e2eLatencyMs: number;
  backoffWaitMs: number;
  dbModified: boolean;
  compacted: boolean;
  generation: number;
  walSeq: number;
  etag: string | null;
}

export interface InvokeResult {
  data: DbLambdaResponse;
  meta: InvokeMeta;
}

export interface StormRecord {
  id: number;
  code: string;
  kp: number | null;
  flux: number | null;
  note: string | null;
  active: boolean;
}

export interface StormInput {
  code: string;
  kp: number | null;
  flux: number | null;
  note: string | null;
  active: boolean;
}

export class LambdaInvokeError extends Error {
  readonly httpStatus: number | null;
  readonly errorType: string;
  readonly exhausted429: boolean;
  readonly attempts: number;
  readonly retries: number;
  readonly statusTrail: string[];
  readonly e2eLatencyMs: number;
  readonly backoffWaitMs: number;

  constructor(opts: {
    message: string;
    httpStatus: number | null;
    errorType: string;
    exhausted429: boolean;
    attempts: number;
    retries: number;
    statusTrail: string[];
    e2eLatencyMs: number;
    backoffWaitMs: number;
  }) {
    super(opts.message);
    this.name = 'LambdaInvokeError';
    this.httpStatus = opts.httpStatus;
    this.errorType = opts.errorType;
    this.exhausted429 = opts.exhausted429;
    this.attempts = opts.attempts;
    this.retries = opts.retries;
    this.statusTrail = opts.statusTrail;
    this.e2eLatencyMs = opts.e2eLatencyMs;
    this.backoffWaitMs = opts.backoffWaitMs;
  }
}

export interface LambdaClientConfig {
  mode: 'aws' | 'local';
  functionName: string;
  region: string;
  localEndpoint?: string; // e.g. http://127.0.0.1:41234
  credentialProvider?: AwsCredentialProvider;
  retryPolicy?: Partial<RetryPolicy>;
  defaultCollectors?: MetricsCollector[];
}

function computeBackoffDelay(attemptNumber: number, policy: RetryPolicy, retryAfterHeader: string | null): number {
  const expCap = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(2, Math.max(0, attemptNumber - 1)));
  let delay: number;
  if (policy.jitter === 'full') {
    delay = Math.random() * expCap;
  } else if (policy.jitter === 'equal') {
    delay = expCap / 2 + Math.random() * (expCap / 2);
  } else {
    delay = expCap;
  }

  if (retryAfterHeader) {
    const parsedSec = Number(retryAfterHeader);
    if (Number.isFinite(parsedSec) && parsedSec > 0) {
      delay = Math.max(delay, Math.min(policy.maxDelayMs, parsedSec * 1000));
    }
  }
  return Math.max(1, Math.round(delay));
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return Bun.sleep(ms);
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function rowToStorm(row: unknown[]): StormRecord {
  return {
    id: Number(row[0]),
    code: String(row[1]),
    kp: row[2] === null || row[2] === undefined ? null : Number(row[2]),
    flux: row[3] === null || row[3] === undefined ? null : Number(row[3]),
    note: row[4] === null || row[4] === undefined ? null : String(row[4]),
    active: Boolean(Number(row[5] ?? 0)),
  };
}

export class LambdaDbClient {
  readonly mode: 'aws' | 'local';
  readonly functionName: string;
  readonly region: string;
  private readonly localEndpoint?: string;
  private readonly credentialProvider?: AwsCredentialProvider;
  private readonly defaultCollectors: MetricsCollector[];
  private retryPolicy: RetryPolicy;

  constructor(cfg: LambdaClientConfig) {
    this.mode = cfg.mode;
    this.functionName = cfg.functionName;
    this.region = cfg.region;
    this.localEndpoint = cfg.localEndpoint;
    this.credentialProvider = cfg.credentialProvider;
    this.defaultCollectors = cfg.defaultCollectors ?? [];
    this.retryPolicy = { ...DEFAULT_RETRY_POLICY, ...cfg.retryPolicy };
  }

  getRetryPolicy(): RetryPolicy {
    return { ...this.retryPolicy };
  }

  setRetryPolicy(patch: Partial<RetryPolicy>): RetryPolicy {
    this.retryPolicy = {
      enabled: patch.enabled ?? this.retryPolicy.enabled,
      maxRetries: Math.max(0, Math.min(50, Math.floor(patch.maxRetries ?? this.retryPolicy.maxRetries))),
      baseDelayMs: Math.max(5, Math.min(10_000, Math.floor(patch.baseDelayMs ?? this.retryPolicy.baseDelayMs))),
      maxDelayMs: Math.max(10, Math.min(30_000, Math.floor(patch.maxDelayMs ?? this.retryPolicy.maxDelayMs))),
      jitter: patch.jitter ?? this.retryPolicy.jitter,
      retryServerErrors: patch.retryServerErrors ?? this.retryPolicy.retryServerErrors,
    };
    return this.getRetryPolicy();
  }

  private getInvokeUrl(): string {
    const encodedName = encodeURIComponent(this.functionName);
    if (this.mode === 'local') {
      if (!this.localEndpoint) throw new Error('localEndpoint is required in local mode');
      return `${this.localEndpoint}/2015-03-31/functions/${encodedName}/invocations`;
    }
    return `https://lambda.${this.region}.amazonaws.com/2015-03-31/functions/${encodedName}/invocations`;
  }

  async invoke(
    payload: { sql: string; params?: SqlParam[] } | { statements: SqlStatement[] },
    opts: {
      op?: string;
      retryPolicy?: Partial<RetryPolicy>;
      collectors?: MetricsCollector[];
      signal?: AbortSignal;
    } = {},
  ): Promise<InvokeResult> {
    const op = opts.op ?? 'sql';
    const policy: RetryPolicy = { ...this.retryPolicy, ...opts.retryPolicy };
    const collectors = opts.collectors ?? this.defaultCollectors;
    const bodyStr = JSON.stringify(payload);
    const url = this.getInvokeUrl();

    const opStart = performance.now();
    const statusTrail: string[] = [];
    let attempts = 0;
    let backoffWaitMs = 0;
    let lastHttpStatus: number | null = null;
    let lastErrorType = 'InvokeError';
    let lastErrorMessage = 'Unknown invocation failure';

    const maxAttempts = policy.enabled ? 1 + policy.maxRetries : 1;

    while (attempts < maxAttempts) {
      if (opts.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      attempts += 1;
      const attemptStart = performance.now();
      let httpStatus: number | null = null;
      let statusKey = 'NETWORK_ERROR';
      let functionError: string | undefined;
      let retryAfterHeader: string | null = null;
      let respText = '';

      try {
        let headers: Record<string, string> = {
          'content-type': 'application/json',
          'x-amz-invocation-type': 'RequestResponse',
        };

        if (this.mode === 'aws') {
          if (!this.credentialProvider) throw new Error('credentialProvider is required in aws mode');
          const creds = await this.credentialProvider.getCredentials();
          headers = signAwsRequest({
            method: 'POST',
            url,
            service: 'lambda',
            region: this.region,
            credentials: creds,
            headers,
            body: bodyStr,
          });
        }

        const resp = await fetch(url, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: opts.signal,
        });

        httpStatus = resp.status;
        statusKey = String(resp.status);
        functionError = resp.headers.get('x-amz-function-error') ?? undefined;
        retryAfterHeader = resp.headers.get('retry-after');
        respText = await resp.text();
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          throw err;
        }
        const attemptMs = performance.now() - attemptStart;
        statusTrail.push('NETWORK_ERROR');
        lastHttpStatus = null;
        lastErrorType = 'NetworkError';
        lastErrorMessage = err instanceof Error ? err.message : String(err);

        for (const c of collectors) {
          c.recordAttempt({
            op,
            httpStatus: null,
            statusKey: 'NETWORK_ERROR',
            latencyMs: attemptMs,
            errorType: lastErrorType,
          });
        }

        if (policy.enabled && policy.retryServerErrors && attempts < maxAttempts) {
          const delay = computeBackoffDelay(attempts, policy, null);
          backoffWaitMs += delay;
          await abortableSleep(delay, opts.signal);
          continue;
        }
        break;
      }

      const attemptMs = performance.now() - attemptStart;
      statusTrail.push(statusKey);
      lastHttpStatus = httpStatus;

      // Success path: HTTP 200 without X-Amz-Function-Error
      if (httpStatus === 200 && !functionError) {
        for (const c of collectors) {
          c.recordAttempt({ op, httpStatus: 200, statusKey: '200', latencyMs: attemptMs });
        }

        const parsed = JSON.parse(respText) as DbLambdaResponse;
        const e2eLatencyMs = performance.now() - opStart;
        const retries = attempts - 1;

        for (const c of collectors) {
          c.recordOperation({
            op,
            timestamp: new Date().toISOString(),
            succeeded: true,
            exhausted429: false,
            attempts,
            retries,
            statusTrail,
            finalStatus: '200',
            e2eLatencyMs,
            backoffWaitMs,
            dbModified: parsed.db_modified,
            compacted: parsed.compacted,
            generation: parsed.generation,
            walSeq: parsed.wal_seq,
            etag: parsed.etag,
          });
        }

        return {
          data: parsed,
          meta: {
            op,
            attempts,
            retries,
            statusTrail,
            e2eLatencyMs: Math.round(e2eLatencyMs * 100) / 100,
            backoffWaitMs: Math.round(backoffWaitMs * 100) / 100,
            dbModified: parsed.db_modified,
            compacted: parsed.compacted,
            generation: parsed.generation,
            walSeq: parsed.wal_seq,
            etag: parsed.etag,
          },
        };
      }

      // Parse error payload (either Lambda function error or AWS API error like 429 TooManyRequestsException)
      let parsedErr: { errorType?: string; errorMessage?: string; message?: string; Message?: string } = {};
      try {
        parsedErr = JSON.parse(respText);
      } catch {
        // raw text fallback
      }
      lastErrorType = parsedErr.errorType ?? (httpStatus === 429 ? 'TooManyRequestsException' : `HTTP_${httpStatus}`);
      lastErrorMessage =
        parsedErr.errorMessage ?? parsedErr.message ?? parsedErr.Message ?? (respText.slice(0, 240) || `HTTP ${httpStatus}`);

      for (const c of collectors) {
        c.recordAttempt({
          op,
          httpStatus,
          statusKey,
          latencyMs: attemptMs,
          functionError,
          errorType: lastErrorType,
        });
      }

      const is429 = httpStatus === 429;
      const isRetryable5xx = policy.retryServerErrors && (httpStatus === 500 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504);
      const isRetryableConflict = functionError !== undefined && lastErrorType === 'ConflictError';

      if (policy.enabled && (is429 || isRetryable5xx || isRetryableConflict) && attempts < maxAttempts) {
        const delay = computeBackoffDelay(attempts, policy, retryAfterHeader);
        backoffWaitMs += delay;
        await abortableSleep(delay, opts.signal);
        continue;
      }

      // Non-retryable or retries exhausted
      break;
    }

    const e2eLatencyMs = performance.now() - opStart;
    const retries = Math.max(0, attempts - 1);
    const finalStatus = statusTrail[statusTrail.length - 1] ?? 'UNKNOWN';
    const exhausted429 = lastHttpStatus === 429;

    for (const c of collectors) {
      c.recordOperation({
        op,
        timestamp: new Date().toISOString(),
        succeeded: false,
        exhausted429,
        attempts,
        retries,
        statusTrail,
        finalStatus,
        e2eLatencyMs,
        backoffWaitMs,
        error: `${lastErrorType}: ${lastErrorMessage}`,
      });
    }

    throw new LambdaInvokeError({
      message: `${lastErrorType}: ${lastErrorMessage}`,
      httpStatus: lastHttpStatus,
      errorType: lastErrorType,
      exhausted429,
      attempts,
      retries,
      statusTrail,
      e2eLatencyMs: Math.round(e2eLatencyMs * 100) / 100,
      backoffWaitMs: Math.round(backoffWaitMs * 100) / 100,
    });
  }

  // ---------------------------------------------------------------------------
  // Storms CRUD API (matches repo's storms schema)
  // ---------------------------------------------------------------------------

  async ensureSchema(opts?: { collectors?: MetricsCollector[]; signal?: AbortSignal }): Promise<InvokeMeta> {
    const res = await this.invoke(
      {
        sql: `CREATE TABLE IF NOT EXISTS storms (
          id INTEGER PRIMARY KEY,
          code TEXT UNIQUE NOT NULL,
          kp INTEGER,
          flux REAL,
          note TEXT,
          active INTEGER,
          raw BLOB
        )`,
      },
      { op: 'init_schema', ...opts },
    );
    return res.meta;
  }

  async listStorms(opts?: {
    collectors?: MetricsCollector[];
    retryPolicy?: Partial<RetryPolicy>;
    signal?: AbortSignal;
  }): Promise<{ storms: StormRecord[]; meta: InvokeMeta }> {
    const res = await this.invoke(
      {
        sql: 'SELECT id, code, kp, flux, note, active FROM storms ORDER BY id DESC',
      },
      { op: 'list', ...opts },
    );
    const rows = res.data.results[0]?.rows ?? [];
    return { storms: rows.map(rowToStorm), meta: res.meta };
  }

  async createStorm(
    input: StormInput,
    opts?: { collectors?: MetricsCollector[]; retryPolicy?: Partial<RetryPolicy>; signal?: AbortSignal },
  ): Promise<{ id: number; meta: InvokeMeta }> {
    const res = await this.invoke(
      {
        sql: 'INSERT INTO storms (code, kp, flux, note, active) VALUES (?, ?, ?, ?, ?)',
        params: [input.code.trim(), input.kp, input.flux, input.note, input.active ? 1 : 0],
      },
      { op: 'create', ...opts },
    );
    const id = res.data.results[0]?.last_insert_rowid ?? 0;
    return { id, meta: res.meta };
  }

  async updateStorm(
    id: number,
    input: StormInput,
    opts?: { collectors?: MetricsCollector[]; retryPolicy?: Partial<RetryPolicy>; signal?: AbortSignal },
  ): Promise<{ changes: number; meta: InvokeMeta }> {
    const res = await this.invoke(
      {
        sql: 'UPDATE storms SET code = ?, kp = ?, flux = ?, note = ?, active = ? WHERE id = ?',
        params: [input.code.trim(), input.kp, input.flux, input.note, input.active ? 1 : 0, id],
      },
      { op: 'update', ...opts },
    );
    const changes = res.data.results[0]?.changes ?? 0;
    return { changes, meta: res.meta };
  }

  async deleteStorm(
    id: number,
    opts?: { collectors?: MetricsCollector[]; retryPolicy?: Partial<RetryPolicy>; signal?: AbortSignal },
  ): Promise<{ changes: number; meta: InvokeMeta }> {
    const res = await this.invoke(
      {
        sql: 'DELETE FROM storms WHERE id = ?',
        params: [id],
      },
      { op: 'delete', ...opts },
    );
    const changes = res.data.results[0]?.changes ?? 0;
    return { changes, meta: res.meta };
  }

  async seedSamples(opts?: { collectors?: MetricsCollector[] }): Promise<InvokeMeta> {
    const res = await this.invoke(
      {
        statements: [
          {
            sql: `CREATE TABLE IF NOT EXISTS storms (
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
            sql: 'INSERT OR IGNORE INTO storms (code, kp, flux, note, active) VALUES (?, ?, ?, ?, ?)',
            params: ['G5-CARRINGTON', 9, 0.0021, 'Extreme geomagnetic storm; widespread aurora', 1],
          },
          {
            sql: 'INSERT OR IGNORE INTO storms (code, kp, flux, note, active) VALUES (?, ?, ?, ?, ?)',
            params: ['G4-SEVERE', 8, 0.0014, 'Severe storm; HF radio blackouts', 1],
          },
          {
            sql: 'INSERT OR IGNORE INTO storms (code, kp, flux, note, active) VALUES (?, ?, ?, ?, ?)',
            params: ['G2-MODERATE', 6, 0.0005, 'Moderate high-latitude storm', 0],
          },
        ],
      },
      { op: 'seed', ...opts },
    );
    return res.meta;
  }
}
