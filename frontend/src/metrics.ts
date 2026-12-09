export interface LatencyStats {
  count: number;
  min: number;
  mean: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
}

export interface HistogramBucket {
  minMs: number;
  maxMs: number;
  count: number;
}

export interface TimelineBucket {
  tSec: number;
  http200: number;
  http429: number;
  otherNon200: number;
  opsSucceeded: number;
  opsFailed: number;
  avg200Ms: number;
  p95E2eMs: number;
  compactions: number;
}

export interface AttemptRecord {
  op: string;
  httpStatus: number | null; // null on network/transport error
  statusKey: string; // "200", "429", "500", "NETWORK_ERROR"
  latencyMs: number;
  functionError?: string; // value of X-Amz-Function-Error if present
  errorType?: string;
}

export interface OperationRecord {
  op: string;
  timestamp: string;
  succeeded: boolean;
  exhausted429: boolean;
  attempts: number;
  retries: number;
  statusTrail: string[];
  finalStatus: string;
  e2eLatencyMs: number;
  backoffWaitMs: number;
  dbModified?: boolean;
  compacted?: boolean;
  generation?: number;
  walSeq?: number;
  etag?: string | null;
  error?: string;
}

export interface OperationBreakdown {
  count: number;
  succeeded: number;
  failed: number;
  totalAttempts: number;
  http429Count: number;
  avgE2eMs: number;
  p95E2eMs: number;
}

export interface MetricsSnapshot {
  startedAt: string;
  elapsedMs: number;
  throughput: {
    opsPerSec: number;
    attemptsPerSec: number;
  };
  http: {
    totalAttempts: number;
    http200Count: number;
    non200Count: number;
    non200Percent: number;
    http429Count: number;
    http429Percent: number;
    functionErrorCount: number;
    statusCounts: Record<string, number>;
    attemptLatencyMs: LatencyStats;
    http200LatencyMs: LatencyStats;
    http429LatencyMs: LatencyStats;
    http200Histogram: HistogramBucket[];
    attemptHistogram: HistogramBucket[];
  };
  operations: {
    total: number;
    succeeded: number;
    failed: number;
    exhausted429: number;
    successRatePercent: number;
    retriedCount: number;
    retriedPercent: number;
    totalRetries: number;
    avgRetriesPerOp: number;
    maxRetriesForOp: number;
    totalBackoffWaitMs: number;
    avgBackoffWaitMs: number;
    e2eLatencyMs: LatencyStats;
    e2eHistogram: HistogramBucket[];
    retryDistribution: Record<string, number>;
    byOperation: Record<string, OperationBreakdown>;
  };
  db: {
    writes: number;
    compactions: number;
    latestGeneration: number | null;
    latestWalSeq: number | null;
    latestEtag: string | null;
  };
  timeline: TimelineBucket[];
  recentEvents: OperationRecord[];
}

const MAX_LATENCY_SAMPLES = 100_000;
const MAX_RECENT_EVENTS = 100;
const MAX_TIMELINE_BUCKETS = 180;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function computeLatencyStats(samples: number[]): LatencyStats {
  if (samples.length === 0) {
    return { count: 0, min: 0, mean: 0, p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) sum += sorted[i];
  const pct = (p: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return round2(sorted[idx]);
  };
  return {
    count: sorted.length,
    min: round2(sorted[0]),
    mean: round2(sum / sorted.length),
    p50: pct(50),
    p90: pct(90),
    p95: pct(95),
    p99: pct(99),
    max: round2(sorted[sorted.length - 1]),
  };
}

export function computeHistogram(samples: number[], numBins = 16): HistogramBucket[] {
  if (samples.length === 0) return [];
  let min = samples[0];
  let max = samples[0];
  for (let i = 1; i < samples.length; i++) {
    if (samples[i] < min) min = samples[i];
    if (samples[i] > max) max = samples[i];
  }
  if (max - min < 0.01) {
    return [{ minMs: round2(min), maxMs: round2(max + 1), count: samples.length }];
  }
  const bins = Math.min(numBins, Math.max(4, Math.ceil(Math.sqrt(samples.length))));
  const width = (max - min) / bins;
  const counts = new Array<number>(bins).fill(0);
  for (let i = 0; i < samples.length; i++) {
    let idx = Math.floor((samples[i] - min) / width);
    if (idx >= bins) idx = bins - 1;
    if (idx < 0) idx = 0;
    counts[idx] += 1;
  }
  const out: HistogramBucket[] = [];
  for (let i = 0; i < bins; i++) {
    out.push({
      minMs: round2(min + i * width),
      maxMs: round2(min + (i + 1) * width),
      count: counts[i],
    });
  }
  return out;
}

function pushSample(arr: number[], val: number, seenCount: number) {
  if (arr.length < MAX_LATENCY_SAMPLES) {
    arr.push(val);
  } else {
    const idx = Math.floor(Math.random() * seenCount);
    if (idx < MAX_LATENCY_SAMPLES) arr[idx] = val;
  }
}

interface OpAccumulator {
  count: number;
  succeeded: number;
  failed: number;
  totalAttempts: number;
  http429Count: number;
  latencies: number[];
}

interface TimelineAcc {
  tSec: number;
  http200: number;
  http429: number;
  otherNon200: number;
  opsSucceeded: number;
  opsFailed: number;
  sum200Ms: number;
  count200Ms: number;
  e2eSamples: number[];
  compactions: number;
}

export class MetricsCollector {
  private startedAtMs = Date.now();
  private stoppedAtMs: number | null = null;

  private totalAttempts = 0;
  private http200Count = 0;
  private http429Count = 0;
  private functionErrorCount = 0;
  private statusCounts: Record<string, number> = {};
  private attemptLatencies: number[] = [];
  private http200Latencies: number[] = [];
  private http429Latencies: number[] = [];

  private totalOps = 0;
  private succeededOps = 0;
  private failedOps = 0;
  private exhausted429Ops = 0;
  private retriedOps = 0;
  private totalRetries = 0;
  private maxRetriesForOp = 0;
  private totalBackoffWaitMs = 0;
  private e2eLatencies: number[] = [];
  private retryDistribution: Record<string, number> = {};
  private opMap = new Map<string, OpAccumulator>();

  private dbWrites = 0;
  private dbCompactions = 0;
  private latestGeneration: number | null = null;
  private latestWalSeq: number | null = null;
  private latestEtag: string | null = null;

  private timelineMap = new Map<number, TimelineAcc>();
  private recentEvents: OperationRecord[] = [];

  reset() {
    this.startedAtMs = Date.now();
    this.stoppedAtMs = null;
    this.totalAttempts = 0;
    this.http200Count = 0;
    this.http429Count = 0;
    this.functionErrorCount = 0;
    this.statusCounts = {};
    this.attemptLatencies = [];
    this.http200Latencies = [];
    this.http429Latencies = [];

    this.totalOps = 0;
    this.succeededOps = 0;
    this.failedOps = 0;
    this.exhausted429Ops = 0;
    this.retriedOps = 0;
    this.totalRetries = 0;
    this.maxRetriesForOp = 0;
    this.totalBackoffWaitMs = 0;
    this.e2eLatencies = [];
    this.retryDistribution = {};
    this.opMap.clear();

    this.dbWrites = 0;
    this.dbCompactions = 0;
    this.latestGeneration = null;
    this.latestWalSeq = null;
    this.latestEtag = null;

    this.timelineMap.clear();
    this.recentEvents = [];
  }

  markFinished() {
    this.stoppedAtMs = Date.now();
  }

  private getTimelineBucket(): TimelineAcc {
    const tSec = Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000));
    let bucket = this.timelineMap.get(tSec);
    if (!bucket) {
      bucket = {
        tSec,
        http200: 0,
        http429: 0,
        otherNon200: 0,
        opsSucceeded: 0,
        opsFailed: 0,
        sum200Ms: 0,
        count200Ms: 0,
        e2eSamples: [],
        compactions: 0,
      };
      this.timelineMap.set(tSec, bucket);
      if (this.timelineMap.size > MAX_TIMELINE_BUCKETS) {
        const oldestKey = this.timelineMap.keys().next().value;
        if (oldestKey !== undefined) this.timelineMap.delete(oldestKey);
      }
    }
    return bucket;
  }

  recordAttempt(rec: AttemptRecord) {
    this.totalAttempts += 1;
    this.statusCounts[rec.statusKey] = (this.statusCounts[rec.statusKey] ?? 0) + 1;
    pushSample(this.attemptLatencies, rec.latencyMs, this.totalAttempts);

    const tb = this.getTimelineBucket();
    if (rec.httpStatus === 200) {
      this.http200Count += 1;
      pushSample(this.http200Latencies, rec.latencyMs, this.http200Count);
      tb.http200 += 1;
      tb.sum200Ms += rec.latencyMs;
      tb.count200Ms += 1;
    } else if (rec.httpStatus === 429) {
      this.http429Count += 1;
      pushSample(this.http429Latencies, rec.latencyMs, this.http429Count);
      tb.http429 += 1;
    } else {
      tb.otherNon200 += 1;
    }
    if (rec.functionError) {
      this.functionErrorCount += 1;
    }
  }

  recordOperation(rec: OperationRecord) {
    this.totalOps += 1;
    const tb = this.getTimelineBucket();

    if (rec.succeeded) {
      this.succeededOps += 1;
      tb.opsSucceeded += 1;
    } else {
      this.failedOps += 1;
      tb.opsFailed += 1;
    }
    if (rec.exhausted429) this.exhausted429Ops += 1;
    if (rec.retries > 0) this.retriedOps += 1;
    this.totalRetries += rec.retries;
    if (rec.retries > this.maxRetriesForOp) this.maxRetriesForOp = rec.retries;
    this.totalBackoffWaitMs += rec.backoffWaitMs;
    pushSample(this.e2eLatencies, rec.e2eLatencyMs, this.totalOps);
    if (tb.e2eSamples.length < 2000) tb.e2eSamples.push(rec.e2eLatencyMs);

    const retryKey = rec.exhausted429 ? 'exhausted' : rec.retries >= 5 ? '5+' : String(rec.retries);
    this.retryDistribution[retryKey] = (this.retryDistribution[retryKey] ?? 0) + 1;

    if (rec.dbModified) this.dbWrites += 1;
    if (rec.compacted) {
      this.dbCompactions += 1;
      tb.compactions += 1;
    }
    if (typeof rec.generation === 'number') this.latestGeneration = rec.generation;
    if (typeof rec.walSeq === 'number') this.latestWalSeq = rec.walSeq;
    if (rec.etag !== undefined) this.latestEtag = rec.etag;

    let acc = this.opMap.get(rec.op);
    if (!acc) {
      acc = { count: 0, succeeded: 0, failed: 0, totalAttempts: 0, http429Count: 0, latencies: [] };
      this.opMap.set(rec.op, acc);
    }
    acc.count += 1;
    if (rec.succeeded) acc.succeeded += 1;
    else acc.failed += 1;
    acc.totalAttempts += rec.attempts;
    acc.http429Count += rec.statusTrail.filter((s) => s === '429').length;
    pushSample(acc.latencies, rec.e2eLatencyMs, acc.count);

    this.recentEvents.unshift(rec);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.length = MAX_RECENT_EVENTS;
    }
  }

  snapshot(): MetricsSnapshot {
    const now = this.stoppedAtMs ?? Date.now();
    const elapsedMs = Math.max(1, now - this.startedAtMs);
    const elapsedSec = elapsedMs / 1000;
    const non200Count = this.totalAttempts - this.http200Count;
    const non200Percent = this.totalAttempts > 0 ? round2((non200Count / this.totalAttempts) * 100) : 0;
    const http429Percent = this.totalAttempts > 0 ? round2((this.http429Count / this.totalAttempts) * 100) : 0;
    const successRatePercent = this.totalOps > 0 ? round2((this.succeededOps / this.totalOps) * 100) : 0;
    const retriedPercent = this.totalOps > 0 ? round2((this.retriedOps / this.totalOps) * 100) : 0;

    const byOperation: Record<string, OperationBreakdown> = {};
    for (const [op, acc] of this.opMap.entries()) {
      const stats = computeLatencyStats(acc.latencies);
      byOperation[op] = {
        count: acc.count,
        succeeded: acc.succeeded,
        failed: acc.failed,
        totalAttempts: acc.totalAttempts,
        http429Count: acc.http429Count,
        avgE2eMs: stats.mean,
        p95E2eMs: stats.p95,
      };
    }

    const timeline: TimelineBucket[] = [...this.timelineMap.values()]
      .sort((a, b) => a.tSec - b.tSec)
      .map((b) => ({
        tSec: b.tSec,
        http200: b.http200,
        http429: b.http429,
        otherNon200: b.otherNon200,
        opsSucceeded: b.opsSucceeded,
        opsFailed: b.opsFailed,
        avg200Ms: b.count200Ms > 0 ? round2(b.sum200Ms / b.count200Ms) : 0,
        p95E2eMs: b.e2eSamples.length > 0 ? computeLatencyStats(b.e2eSamples).p95 : 0,
        compactions: b.compactions,
      }));

    return {
      startedAt: new Date(this.startedAtMs).toISOString(),
      elapsedMs,
      throughput: {
        opsPerSec: round2(this.totalOps / elapsedSec),
        attemptsPerSec: round2(this.totalAttempts / elapsedSec),
      },
      http: {
        totalAttempts: this.totalAttempts,
        http200Count: this.http200Count,
        non200Count,
        non200Percent,
        http429Count: this.http429Count,
        http429Percent,
        functionErrorCount: this.functionErrorCount,
        statusCounts: { ...this.statusCounts },
        attemptLatencyMs: computeLatencyStats(this.attemptLatencies),
        http200LatencyMs: computeLatencyStats(this.http200Latencies),
        http429LatencyMs: computeLatencyStats(this.http429Latencies),
        http200Histogram: computeHistogram(this.http200Latencies),
        attemptHistogram: computeHistogram(this.attemptLatencies),
      },
      operations: {
        total: this.totalOps,
        succeeded: this.succeededOps,
        failed: this.failedOps,
        exhausted429: this.exhausted429Ops,
        successRatePercent,
        retriedCount: this.retriedOps,
        retriedPercent,
        totalRetries: this.totalRetries,
        avgRetriesPerOp: this.totalOps > 0 ? round2(this.totalRetries / this.totalOps) : 0,
        maxRetriesForOp: this.maxRetriesForOp,
        totalBackoffWaitMs: round2(this.totalBackoffWaitMs),
        avgBackoffWaitMs: this.totalOps > 0 ? round2(this.totalBackoffWaitMs / this.totalOps) : 0,
        e2eLatencyMs: computeLatencyStats(this.e2eLatencies),
        e2eHistogram: computeHistogram(this.e2eLatencies),
        retryDistribution: { ...this.retryDistribution },
        byOperation,
      },
      db: {
        writes: this.dbWrites,
        compactions: this.dbCompactions,
        latestGeneration: this.latestGeneration,
        latestWalSeq: this.latestWalSeq,
        latestEtag: this.latestEtag,
      },
      timeline,
      recentEvents: this.recentEvents.slice(),
    };
  }
}
