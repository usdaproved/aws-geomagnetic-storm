// =============================================================================
// Geomagnetic Storm DB Local Console (Vanilla JS + Zero-Dependency SVG Charts)
// =============================================================================

const state = {
  activeTab: 'crud',
  storms: [],
  activeBenchRun: null,
  viewedBenchRun: null,
  benchHistory: [],
  benchPollTimer: null,
  sessionPollTimer: null,
};

const $ = (id) => document.getElementById(id);

function escHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

async function apiJson(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function updateDbPill(metaOrDb) {
  if (!metaOrDb) return;
  const gen = metaOrDb.generation ?? metaOrDb.latestGeneration;
  const wal = metaOrDb.walSeq ?? metaOrDb.latestWalSeq;
  if (gen !== undefined && gen !== null) $('meta-gen').textContent = String(gen);
  if (wal !== undefined && wal !== null) $('meta-wal').textContent = String(wal);
}

// =============================================================================
// Tab Navigation (synced with /crud, /load, /metrics)
// =============================================================================

function tabFromPath(pathname) {
  if (pathname === '/load') return 'load';
  if (pathname === '/metrics') return 'metrics';
  return 'crud';
}

function setActiveTab(tab, pushUrl = true) {
  state.activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('hidden', panel.id !== `tab-${tab}`);
  });
  if (pushUrl) {
    const targetPath = tab === 'crud' ? '/crud' : `/${tab}`;
    if (window.location.pathname !== targetPath) {
      window.history.pushState({ tab }, '', targetPath);
    }
  }
  if (tab === 'metrics') {
    refreshSessionMetrics();
  } else if (tab === 'load') {
    refreshBenchStatus();
  }
}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => setActiveTab(btn.dataset.tab, true));
});
window.addEventListener('popstate', () => {
  setActiveTab(tabFromPath(window.location.pathname), false);
});

// =============================================================================
// Config & Proxy Retry Policy
// =============================================================================

async function loadConfig() {
  try {
    const cfg = await apiJson('/api/config');
    const badge = $('badge-mode');
    badge.textContent = cfg.mode === 'local' ? 'LOCAL MOCK (C=1)' : 'AWS LAMBDA';
    badge.className = `badge ${cfg.mode === 'local' ? 'local' : 'aws'}`;

    const latencyNote = cfg.localLatencyMs ? ` (+${cfg.localLatencyMs}ms sim)` : '';
    $('meta-target').textContent = `${cfg.functionName} (${cfg.region})${latencyNote}`;
    updateDbPill(cfg.db);

    if (cfg.retryPolicy) {
      $('proxy-retry-enabled').checked = cfg.retryPolicy.enabled;
      $('proxy-max-retries').value = cfg.retryPolicy.maxRetries;
      $('proxy-base-delay').value = cfg.retryPolicy.baseDelayMs;
      $('proxy-max-delay').value = cfg.retryPolicy.maxDelayMs;
      $('proxy-jitter').value = cfg.retryPolicy.jitter;
    }
  } catch (err) {
    $('meta-target').textContent = `Config error: ${err.message}`;
  }
}

$('proxy-retry-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    enabled: $('proxy-retry-enabled').checked,
    maxRetries: Number($('proxy-max-retries').value),
    baseDelayMs: Number($('proxy-base-delay').value),
    maxDelayMs: Number($('proxy-max-delay').value),
    jitter: $('proxy-jitter').value,
  };
  try {
    await apiJson('/api/config/retry', { method: 'POST', body: JSON.stringify(payload) });
    $('proxy-retry-saved').textContent = 'Saved';
    setTimeout(() => {
      $('proxy-retry-saved').textContent = '';
    }, 1500);
  } catch (err) {
    $('proxy-retry-saved').textContent = `Err: ${err.message}`;
  }
});

// =============================================================================
// TAB 1: Storms CRUD
// =============================================================================

function setCrudStatus(text, tone = '') {
  const el = $('crud-status');
  el.textContent = text;
  el.className = `status-strip mono ${tone}`;
}

function formatCallMeta(label, meta) {
  if (!meta) return label;
  const trail = (meta.statusTrail || []).join(' -> ');
  const retryPart = meta.retries > 0 ? ` | ${meta.retries} retried (${meta.backoffWaitMs}ms backoff)` : '';
  const compactPart = meta.compacted ? ' | COMPACTED' : '';
  return `${label}: [${trail}] in ${meta.e2eLatencyMs}ms${retryPart} | gen=${meta.generation} wal=${meta.walSeq}${compactPart}`;
}

function renderStormsTable() {
  $('storms-count').textContent = String(state.storms.length);
  const tbody = $('storms-tbody');
  if (state.storms.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted center">No storms yet. Create one above or click "Seed Samples".</td></tr>';
    return;
  }
  tbody.innerHTML = state.storms
    .map(
      (s) => `
      <tr>
        <td class="mono">${s.id}</td>
        <td class="mono"><strong>${escHtml(s.code)}</strong></td>
        <td class="mono">${s.kp ?? '-'}</td>
        <td class="mono">${s.flux ?? '-'}</td>
        <td>${escHtml(s.note ?? '')}</td>
        <td>${s.active ? '<span class="chip chip-200">active</span>' : '<span class="chip chip-neutral">inactive</span>'}</td>
        <td class="right">
          <button type="button" class="btn btn-sm" data-edit-id="${s.id}">Edit</button>
          <button type="button" class="btn btn-sm btn-danger" data-del-id="${s.id}">Delete</button>
        </td>
      </tr>`,
    )
    .join('');

  tbody.querySelectorAll('[data-edit-id]').forEach((btn) => {
    btn.addEventListener('click', () => startEditStorm(Number(btn.dataset.editId)));
  });
  tbody.querySelectorAll('[data-del-id]').forEach((btn) => {
    btn.addEventListener('click', () => deleteStorm(Number(btn.dataset.delId)));
  });
}

function startEditStorm(id) {
  const s = state.storms.find((x) => x.id === id);
  if (!s) return;
  $('storm-id').value = String(s.id);
  $('storm-code').value = s.code;
  $('storm-kp').value = s.kp ?? '';
  $('storm-flux').value = s.flux ?? '';
  $('storm-note').value = s.note ?? '';
  $('storm-active').checked = s.active;
  $('form-title').textContent = `Edit Storm #${s.id}`;
  $('btn-save-storm').textContent = 'Update';
  $('btn-cancel-edit').classList.remove('hidden');
}

function resetStormForm() {
  $('storm-id').value = '';
  $('storm-form').reset();
  $('storm-active').checked = true;
  $('form-title').textContent = 'Add Geomagnetic Storm';
  $('btn-save-storm').textContent = 'Create';
  $('btn-cancel-edit').classList.add('hidden');
}

$('btn-cancel-edit').addEventListener('click', resetStormForm);

async function loadStorms() {
  setCrudStatus('Loading storms...', '');
  try {
    const res = await apiJson('/api/storms');
    state.storms = res.storms || [];
    renderStormsTable();
    updateDbPill(res.meta);
    const tone = res.meta?.retries > 0 ? 'warn' : 'ok';
    setCrudStatus(formatCallMeta('GET /api/storms', res.meta), tone);
  } catch (err) {
    const trail = err.data?.statusTrail ? ` [${err.data.statusTrail.join(' -> ')}]` : '';
    setCrudStatus(`Error loading storms${trail}: ${err.message}`, 'err');
  }
}

$('storm-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const idStr = $('storm-id').value;
  const payload = {
    code: $('storm-code').value.trim(),
    kp: $('storm-kp').value === '' ? null : Number($('storm-kp').value),
    flux: $('storm-flux').value === '' ? null : Number($('storm-flux').value),
    note: $('storm-note').value.trim() || null,
    active: $('storm-active').checked,
  };

  try {
    if (idStr) {
      const res = await apiJson(`/api/storms/${idStr}`, { method: 'PUT', body: JSON.stringify(payload) });
      updateDbPill(res.meta);
      setCrudStatus(formatCallMeta(`PUT /api/storms/${idStr}`, res.meta), res.meta?.retries > 0 ? 'warn' : 'ok');
      resetStormForm();
    } else {
      const res = await apiJson('/api/storms', { method: 'POST', body: JSON.stringify(payload) });
      updateDbPill(res.meta);
      setCrudStatus(formatCallMeta(`POST /api/storms (id=${res.id})`, res.meta), res.meta?.retries > 0 ? 'warn' : 'ok');
      resetStormForm();
    }
    const listRes = await apiJson('/api/storms');
    state.storms = listRes.storms || [];
    renderStormsTable();
    updateDbPill(listRes.meta);
  } catch (err) {
    const trail = err.data?.statusTrail ? ` [${err.data.statusTrail.join(' -> ')}]` : '';
    setCrudStatus(`Save failed${trail}: ${err.message}`, 'err');
  }
});

async function deleteStorm(id) {
  try {
    const res = await apiJson(`/api/storms/${id}`, { method: 'DELETE' });
    updateDbPill(res.meta);
    setCrudStatus(formatCallMeta(`DELETE /api/storms/${id}`, res.meta), res.meta?.retries > 0 ? 'warn' : 'ok');
    if ($('storm-id').value === String(id)) resetStormForm();
    const listRes = await apiJson('/api/storms');
    state.storms = listRes.storms || [];
    renderStormsTable();
  } catch (err) {
    const trail = err.data?.statusTrail ? ` [${err.data.statusTrail.join(' -> ')}]` : '';
    setCrudStatus(`Delete failed${trail}: ${err.message}`, 'err');
  }
}

$('btn-refresh-storms').addEventListener('click', loadStorms);
$('btn-seed-storms').addEventListener('click', async () => {
  setCrudStatus('Seeding sample storms...', '');
  try {
    const res = await apiJson('/api/seed', { method: 'POST' });
    state.storms = res.storms || [];
    renderStormsTable();
    updateDbPill(res.meta);
    setCrudStatus(formatCallMeta('POST /api/seed', res.meta), res.meta?.retries > 0 ? 'warn' : 'ok');
  } catch (err) {
    setCrudStatus(`Seed failed: ${err.message}`, 'err');
  }
});

// =============================================================================
// Shared Visualization Renderers (Pure HTML & Inline SVG)
// =============================================================================

function renderKpiCards(containerId, m) {
  const non200Class = m.http.non200Percent > 0 ? 'kpi-warn' : 'kpi-good';
  const succClass =
    m.operations.total === 0
      ? ''
      : m.operations.successRatePercent >= 99.5
        ? 'kpi-good'
        : m.operations.successRatePercent >= 90
          ? 'kpi-warn'
          : 'kpi-bad';

  $(containerId).innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Non-200 HTTP %</div>
      <div class="kpi-value mono ${non200Class}">${m.http.non200Percent.toFixed(1)}%</div>
      <div class="kpi-sub mono">${m.http.non200Count} / ${m.http.totalAttempts} raw attempts</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">HTTP 429 Rate</div>
      <div class="kpi-value mono ${m.http.http429Count > 0 ? 'kpi-warn' : ''}">${m.http.http429Percent.toFixed(1)}%</div>
      <div class="kpi-sub mono">${m.http.http429Count} throttled | ${m.http.functionErrorCount} fn errs</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Logical Op Success</div>
      <div class="kpi-value mono ${succClass}">${m.operations.successRatePercent.toFixed(1)}%</div>
      <div class="kpi-sub mono">${m.operations.succeeded}/${m.operations.total} ok (${m.operations.exhausted429} 429-exhausted)</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">E2E Latency (p50 / p95)</div>
      <div class="kpi-value mono">${m.operations.e2eLatencyMs.p50} / ${m.operations.e2eLatencyMs.p95}<span class="small">ms</span></div>
      <div class="kpi-sub mono">p99: ${m.operations.e2eLatencyMs.p99}ms | 200 avg: ${m.http.http200LatencyMs.mean}ms</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Retries &amp; Backoff</div>
      <div class="kpi-value mono">${m.operations.totalRetries}</div>
      <div class="kpi-sub mono">${m.operations.retriedPercent.toFixed(1)}% retried | avg ${m.operations.avgBackoffWaitMs}ms wait</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Throughput</div>
      <div class="kpi-value mono">${m.throughput.opsPerSec}<span class="small"> op/s</span></div>
      <div class="kpi-sub mono">${m.throughput.attemptsPerSec} att/s | ${m.db.writes}W / ${m.db.compactions} compact</div>
    </div>
  `;
}

function renderStatusBreakdown(chartId, summaryId, m) {
  const total = m.http.totalAttempts;
  const c200 = m.http.http200Count;
  const c429 = m.http.http429Count;
  const cOther = Math.max(0, total - c200 - c429);

  if (summaryId) {
    $(summaryId).textContent = `Total: ${total} | 200: ${c200} | 429: ${c429} | Other: ${cOther}`;
  }

  if (total === 0) {
    $(chartId).innerHTML = '<div class="muted small">No HTTP attempts recorded yet.</div>';
    return;
  }

  const p200 = (c200 / total) * 100;
  const p429 = (c429 / total) * 100;
  const pOther = (cOther / total) * 100;

  const extraCodes = Object.entries(m.http.statusCounts)
    .filter(([k]) => k !== '200' && k !== '429')
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');

  $(chartId).innerHTML = `
    <div class="stacked-bar">
      ${c200 > 0 ? `<div class="stacked-seg seg-200" style="width:${p200}%" title="HTTP 200: ${c200} (${p200.toFixed(1)}%)">${p200 >= 10 ? `200 (${p200.toFixed(0)}%)` : ''}</div>` : ''}
      ${c429 > 0 ? `<div class="stacked-seg seg-429" style="width:${p429}%" title="HTTP 429: ${c429} (${p429.toFixed(1)}%)">${p429 >= 10 ? `429 (${p429.toFixed(0)}%)` : ''}</div>` : ''}
      ${cOther > 0 ? `<div class="stacked-seg seg-other" style="width:${pOther}%" title="Other Non-200: ${cOther} (${pOther.toFixed(1)}%)">${pOther >= 10 ? `Other (${pOther.toFixed(0)}%)` : ''}</div>` : ''}
    </div>
    <div class="legend-row mono">
      <span class="legend-item"><span class="swatch seg-200"></span>200 OK: <strong>${c200}</strong> (${p200.toFixed(1)}%)</span>
      <span class="legend-item"><span class="swatch seg-429"></span>429 Throttled: <strong>${c429}</strong> (${p429.toFixed(1)}%)</span>
      <span class="legend-item"><span class="swatch seg-other"></span>Other Non-200: <strong>${cOther}</strong> (${pOther.toFixed(1)}%)${extraCodes ? ` [${escHtml(extraCodes)}]` : ''}</span>
      ${m.http.functionErrorCount > 0 ? `<span class="legend-item">Lambda Function Errors: <strong>${m.http.functionErrorCount}</strong></span>` : ''}
    </div>
  `;
}

function renderHistogramSvg(containerId, buckets, stats, barColor = '#2563eb') {
  const el = $(containerId);
  if (!buckets || buckets.length === 0 || !stats || stats.count === 0) {
    el.innerHTML = '<div class="muted small">No latency samples yet.</div>';
    return;
  }

  const W = 520;
  const H = 220;
  const padL = 42;
  const padR = 16;
  const padT = 24;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxCount = Math.max(1, ...buckets.map((b) => b.count));
  const minVal = buckets[0].minMs;
  const maxVal = Math.max(minVal + 0.1, buckets[buckets.length - 1].maxMs);
  const bw = plotW / buckets.length;

  const xForVal = (v) => padL + Math.max(0, Math.min(1, (v - minVal) / (maxVal - minVal))) * plotW;

  let barsSvg = '';
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i];
    const bh = (b.count / maxCount) * plotH;
    const x = padL + i * bw + 1;
    const y = padT + plotH - bh;
    const w = Math.max(2, bw - 2);
    barsSvg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${bh.toFixed(1)}" fill="${barColor}" opacity="0.82" rx="1">
      <title>${b.minMs}–${b.maxMs} ms: ${b.count} samples</title>
    </rect>`;
  }

  // Percentile reference lines
  const markers = [
    { label: 'p50', val: stats.p50, color: '#0f766e', dy: 12 },
    { label: 'p95', val: stats.p95, color: '#d97706', dy: 12 },
    { label: 'p99', val: stats.p99, color: '#dc2626', dy: 22 },
  ];
  let markerSvg = '';
  for (const mk of markers) {
    const x = xForVal(mk.val);
    markerSvg += `
      <line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="${mk.color}" stroke-width="1.5" stroke-dasharray="3,2" />
      <text x="${Math.min(W - 28, Math.max(padL + 4, x + 2)).toFixed(1)}" y="${mk.dy}" fill="${mk.color}" font-size="10" font-family="monospace" font-weight="700">${mk.label}:${mk.val}</text>
    `;
  }

  // Y ticks (0, mid, max)
  const yTicks = [0, Math.round(maxCount / 2), maxCount];
  let gridSvg = '';
  for (const t of yTicks) {
    const y = padT + plotH - (t / maxCount) * plotH;
    gridSvg += `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#e5e7eb" stroke-width="1" />
      <text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="#6b7280" font-size="10" font-family="monospace">${t}</text>
    `;
  }

  // X ticks (min, mid, max)
  const midVal = Math.round(((minVal + maxVal) / 2) * 10) / 10;
  const xTicks = [
    { x: padL, txt: `${minVal}ms`, anchor: 'start' },
    { x: padL + plotW / 2, txt: `${midVal}ms`, anchor: 'middle' },
    { x: padL + plotW, txt: `${maxVal}ms`, anchor: 'end' },
  ];
  const xTickSvg = xTicks
    .map((t) => `<text x="${t.x.toFixed(1)}" y="${H - 10}" text-anchor="${t.anchor}" fill="#6b7280" font-size="10" font-family="monospace">${t.txt}</text>`)
    .join('');

  el.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      ${gridSvg}
      ${barsSvg}
      ${markerSvg}
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#9ca3af" stroke-width="1" />
      ${xTickSvg}
    </svg>
  `;
}

function renderTimelineSvg(containerId, timeline) {
  const el = $(containerId);
  if (!timeline || timeline.length === 0) {
    el.innerHTML = '<div class="muted small">No timeline buckets yet.</div>';
    return;
  }

  const W = 520;
  const H = 220;
  const padL = 38;
  const padR = 44;
  const padT = 22;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxAtt = Math.max(1, ...timeline.map((b) => b.http200 + b.http429 + b.otherNon200));
  const maxLat = Math.max(1, ...timeline.map((b) => b.p95E2eMs));
  const bw = plotW / Math.max(1, timeline.length);

  let barsSvg = '';
  const linePts = [];

  for (let i = 0; i < timeline.length; i++) {
    const b = timeline[i];
    const x = padL + i * bw + 1;
    const w = Math.max(3, Math.min(28, bw - 2));
    const cx = x + w / 2;

    const h200 = (b.http200 / maxAtt) * plotH;
    const h429 = (b.http429 / maxAtt) * plotH;
    const hOther = (b.otherNon200 / maxAtt) * plotH;

    let yCursor = padT + plotH;
    if (b.http200 > 0) {
      yCursor -= h200;
      barsSvg += `<rect x="${x.toFixed(1)}" y="${yCursor.toFixed(1)}" width="${w.toFixed(1)}" height="${h200.toFixed(1)}" fill="#16a34a" opacity="0.8">
        <title>t=${b.tSec}s | 200: ${b.http200}, 429: ${b.http429}, other: ${b.otherNon200}, p95 E2E: ${b.p95E2eMs}ms</title>
      </rect>`;
    }
    if (b.http429 > 0) {
      yCursor -= h429;
      barsSvg += `<rect x="${x.toFixed(1)}" y="${yCursor.toFixed(1)}" width="${w.toFixed(1)}" height="${h429.toFixed(1)}" fill="#d97706" opacity="0.85">
        <title>t=${b.tSec}s | 429: ${b.http429} (200: ${b.http200})</title>
      </rect>`;
    }
    if (b.otherNon200 > 0) {
      yCursor -= hOther;
      barsSvg += `<rect x="${x.toFixed(1)}" y="${yCursor.toFixed(1)}" width="${w.toFixed(1)}" height="${hOther.toFixed(1)}" fill="#dc2626" opacity="0.85">
        <title>t=${b.tSec}s | Other Non-200: ${b.otherNon200}</title>
      </rect>`;
    }

    if (b.p95E2eMs > 0) {
      const ly = padT + plotH - (b.p95E2eMs / maxLat) * plotH;
      linePts.push(`${cx.toFixed(1)},${ly.toFixed(1)}`);
    }

    if (b.compactions > 0) {
      barsSvg += `<circle cx="${cx.toFixed(1)}" cy="${(padT + 5).toFixed(1)}" r="3.5" fill="#7c3aed"><title>t=${b.tSec}s: ${b.compactions} WAL compaction(s)</title></circle>`;
    }
  }

  const lineSvg =
    linePts.length > 1
      ? `<polyline fill="none" stroke="#1d4ed8" stroke-width="2" points="${linePts.join(' ')}" />`
      : linePts.length === 1
        ? `<circle cx="${linePts[0].split(',')[0]}" cy="${linePts[0].split(',')[1]}" r="3" fill="#1d4ed8" />`
        : '';

  const firstT = timeline[0].tSec;
  const lastT = timeline[timeline.length - 1].tSec;

  el.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      <line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="#e5e7eb" />
      <line x1="${padL}" y1="${padT + plotH / 2}" x2="${W - padR}" y2="${padT + plotH / 2}" stroke="#e5e7eb" />
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#9ca3af" />

      ${barsSvg}
      ${lineSvg}

      <text x="${padL - 5}" y="${padT + 4}" text-anchor="end" fill="#6b7280" font-size="10" font-family="monospace">${maxAtt}</text>
      <text x="${padL - 5}" y="${padT + plotH + 3}" text-anchor="end" fill="#6b7280" font-size="10" font-family="monospace">0</text>
      <text x="${W - padR + 5}" y="${padT + 4}" text-anchor="start" fill="#1d4ed8" font-size="10" font-family="monospace">${Math.round(maxLat)}ms</text>
      <text x="${W - padR + 5}" y="${padT + plotH + 3}" text-anchor="start" fill="#1d4ed8" font-size="10" font-family="monospace">0ms</text>

      <text x="${padL}" y="${H - 10}" fill="#6b7280" font-size="10" font-family="monospace">t=${firstT}s</text>
      <text x="${W - padR}" y="${H - 10}" text-anchor="end" fill="#6b7280" font-size="10" font-family="monospace">t=${lastT}s</text>

      <text x="${padL}" y="12" fill="#16a34a" font-size="10" font-family="monospace" font-weight="700">■ 200</text>
      <text x="${padL + 42}" y="12" fill="#d97706" font-size="10" font-family="monospace" font-weight="700">■ 429</text>
      <text x="${padL + 84}" y="12" fill="#1d4ed8" font-size="10" font-family="monospace" font-weight="700">— p95 ms</text>
      <text x="${padL + 144}" y="12" fill="#7c3aed" font-size="10" font-family="monospace" font-weight="700">● compact</text>
    </svg>
  `;
}

function renderRetryDistSvg(containerId, dist) {
  const el = $(containerId);
  const keys = ['0', '1', '2', '3', '4', '5+', 'exhausted'];
  const values = keys.map((k) => dist?.[k] ?? 0);
  const total = values.reduce((a, b) => a + b, 0);

  if (total === 0) {
    el.innerHTML = '<div class="muted small">No operations recorded yet.</div>';
    return;
  }

  const W = 480;
  const H = 205;
  const padL = 40;
  const padR = 16;
  const padT = 22;
  const padB = 32;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = Math.max(1, ...values);
  const bw = plotW / keys.length;

  let svg = '';
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = values[i];
    const bh = (v / maxVal) * plotH;
    const x = padL + i * bw + 8;
    const w = Math.max(14, bw - 16);
    const y = padT + plotH - bh;
    const fill = k === '0' ? '#16a34a' : k === 'exhausted' ? '#dc2626' : '#d97706';

    svg += `
      <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${bh.toFixed(1)}" fill="${fill}" opacity="0.85" rx="2">
        <title>${k === 'exhausted' ? '429 Exhausted' : `${k} retries`}: ${v} ops (${((v / total) * 100).toFixed(1)}%)</title>
      </rect>
      ${v > 0 ? `<text x="${(x + w / 2).toFixed(1)}" y="${(y - 4).toFixed(1)}" text-anchor="middle" fill="#374151" font-size="10" font-family="monospace" font-weight="700">${v}</text>` : ''}
      <text x="${(x + w / 2).toFixed(1)}" y="${H - 11}" text-anchor="middle" fill="#6b7280" font-size="10" font-family="monospace">${k === 'exhausted' ? '429 fail' : `${k}r`}</text>
    `;
  }

  el.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#9ca3af" />
      <text x="${padL - 6}" y="${padT + 4}" text-anchor="end" fill="#6b7280" font-size="10" font-family="monospace">${maxVal}</text>
      <text x="${padL - 6}" y="${padT + plotH + 3}" text-anchor="end" fill="#6b7280" font-size="10" font-family="monospace">0</text>
      ${svg}
    </svg>
  `;
}

// =============================================================================
// TAB 2: Load Exerciser & Charts
// =============================================================================

$('bench-mode').addEventListener('change', () => {
  const isDur = $('bench-mode').value === 'duration';
  $('wrap-bench-requests').classList.toggle('hidden', isDur);
  $('wrap-bench-duration').classList.toggle('hidden', !isDur);
});

$('bench-workload').addEventListener('change', () => {
  const isMixed = $('bench-workload').value === 'mixed';
  $('wrap-bench-write-pct').classList.toggle('hidden', !isMixed);
});

$('bench-hist-series').addEventListener('change', () => {
  if (state.viewedBenchRun) renderBenchHistogram(state.viewedBenchRun.metrics);
});

function renderBenchHistogram(m) {
  const series = $('bench-hist-series').value;
  if (series === 'http200') {
    renderHistogramSvg('bench-hist-chart', m.http.http200Histogram, m.http.http200LatencyMs, '#16a34a');
  } else if (series === 'attempt') {
    renderHistogramSvg('bench-hist-chart', m.http.attemptHistogram, m.http.attemptLatencyMs, '#d97706');
  } else {
    renderHistogramSvg('bench-hist-chart', m.operations.e2eHistogram, m.operations.e2eLatencyMs, '#2563eb');
  }
}

function renderBenchRun(run) {
  state.viewedBenchRun = run;
  if (!run) {
    $('bench-results-area').classList.add('hidden');
    $('btn-bench-export').disabled = true;
    return;
  }

  $('bench-results-area').classList.remove('hidden');
  $('btn-bench-export').disabled = false;

  const isActive = state.activeBenchRun && state.activeBenchRun.id === run.id;
  const banner = $('bench-viewing-banner');
  if (!isActive && state.activeBenchRun) {
    banner.classList.remove('hidden');
    banner.innerHTML = `<span>Viewing historical run <strong>${escHtml(run.id)}</strong></span> <button type="button" id="btn-jump-active" class="btn btn-sm">Return to Live Run</button>`;
    $('btn-jump-active').addEventListener('click', () => renderBenchRun(state.activeBenchRun));
  } else {
    banner.classList.add('hidden');
  }

  const m = run.metrics;
  updateDbPill(m.db);
  renderKpiCards('bench-kpis', m);
  renderStatusBreakdown('bench-status-chart', 'bench-status-summary', m);
  renderTimelineSvg('bench-timeline-chart', m.timeline);
  renderBenchHistogram(m);
  renderRetryDistSvg('bench-retry-chart', m.operations.retryDistribution);
  $('bench-retry-summary').textContent = `avg ${m.operations.avgRetriesPerOp}/op | max ${m.operations.maxRetriesForOp}`;

  // Percentiles Table
  const latRows = [
    ['E2E Operation', m.operations.e2eLatencyMs],
    ['HTTP 200 Attempt', m.http.http200LatencyMs],
    ['HTTP 429 Attempt', m.http.http429LatencyMs],
    ['All Attempts', m.http.attemptLatencyMs],
  ];
  $('bench-latency-tbody').innerHTML = latRows
    .map(
      ([name, s]) => `
      <tr>
        <td>${name}</td>
        <td class="right">${s.count}</td>
        <td class="right">${s.min}</td>
        <td class="right">${s.mean}</td>
        <td class="right"><strong>${s.p50}</strong></td>
        <td class="right">${s.p90}</td>
        <td class="right"><strong>${s.p95}</strong></td>
        <td class="right">${s.p99}</td>
        <td class="right">${s.max}</td>
      </tr>`,
    )
    .join('');

  // Breakdown by operation
  $('bench-db-summary').textContent =
    `Writes: ${m.db.writes} | Compactions: ${m.db.compactions} | Gen: ${m.db.latestGeneration ?? '-'} | WAL: ${m.db.latestWalSeq ?? '-'} | Cleaned: ${run.cleanedUpRows}`;
  const opEntries = Object.entries(m.operations.byOperation);
  $('bench-ops-tbody').innerHTML =
    opEntries.length === 0
      ? '<tr><td colspan="8" class="muted center">Waiting for operations...</td></tr>'
      : opEntries
          .map(
            ([op, b]) => `
          <tr>
            <td>${escHtml(op)}</td>
            <td class="right">${b.count}</td>
            <td class="right">${b.succeeded}</td>
            <td class="right">${b.failed}</td>
            <td class="right">${b.totalAttempts}</td>
            <td class="right">${b.http429Count}</td>
            <td class="right">${b.avgE2eMs}</td>
            <td class="right">${b.p95E2eMs}</td>
          </tr>`,
          )
          .join('');
}

function renderBenchHistory(history) {
  state.benchHistory = history || [];
  const tbody = $('bench-history-tbody');
  if (state.benchHistory.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" class="muted center">No completed runs yet.</td></tr>';
    return;
  }

  tbody.innerHTML = state.benchHistory
    .map((h) => {
      const cfg = h.config;
      const retryLabel = cfg.retryPolicy.enabled ? `retry(${cfg.retryPolicy.maxRetries})` : 'NO-RETRY';
      const cfgText = `c=${cfg.concurrency} ${cfg.workload} ${retryLabel}`;
      const selected = state.viewedBenchRun?.id === h.id ? 'selected-row' : '';
      return `
        <tr class="clickable ${selected}" data-run-id="${escHtml(h.id)}">
          <td>${escHtml(h.id)}</td>
          <td><span class="chip ${h.status === 'completed' ? 'chip-200' : 'chip-429'}">${escHtml(h.status)}</span></td>
          <td>${escHtml(cfgText)}</td>
          <td class="right">${h.summary.totalAttempts}</td>
          <td class="right"><strong>${h.summary.non200Percent.toFixed(1)}%</strong></td>
          <td class="right">${h.summary.http429Count}</td>
          <td class="right">${h.summary.successRatePercent.toFixed(1)}%</td>
          <td class="right">${h.summary.p50E2eMs} / ${h.summary.p95E2eMs}</td>
          <td class="right">${h.summary.opsPerSec}</td>
        </tr>`;
    })
    .join('');

  tbody.querySelectorAll('[data-run-id]').forEach((row) => {
    row.addEventListener('click', async () => {
      try {
        const fullRun = await apiJson(`/api/bench/runs/${encodeURIComponent(row.dataset.runId)}`);
        renderBenchRun(fullRun);
        renderBenchHistory(state.benchHistory);
      } catch (err) {
        $('bench-progress-text').textContent = `Error loading run: ${err.message}`;
      }
    });
  });
}

function updateProgressUI(run) {
  const running = run && run.status === 'running';
  $('btn-bench-start').disabled = Boolean(running);
  $('btn-bench-stop').disabled = !running;

  if (!run) return;
  let pct = 100;
  let desc = '';
  if (run.config.mode === 'requests' && run.targetOps) {
    pct = Math.min(100, Math.round((run.completedOps / run.targetOps) * 100));
    desc = `${run.status.toUpperCase()} — ${run.completedOps}/${run.targetOps} ops (${pct}%)`;
  } else {
    const elapsedSec = run.metrics.elapsedMs / 1000;
    pct = run.status === 'running' ? Math.min(99, Math.round((elapsedSec / run.config.durationSec) * 100)) : 100;
    desc = `${run.status.toUpperCase()} — ${run.completedOps} ops in ${elapsedSec.toFixed(1)}s / ${run.config.durationSec}s`;
  }
  const m = run.metrics;
  $('bench-progress-fill').style.width = `${pct}%`;
  $('bench-progress-text').textContent =
    `${desc} | attempts=${m.http.totalAttempts} | non-200=${m.http.non200Percent.toFixed(1)}% (429=${m.http.http429Count}) | in-flight=${run.inFlight}`;
}

async function refreshBenchStatus() {
  try {
    const data = await apiJson('/api/bench/status');
    state.activeBenchRun = data.activeRun;
    renderBenchHistory(data.history);

    if (data.activeRun) {
      updateProgressUI(data.activeRun);
      if (!state.viewedBenchRun || state.viewedBenchRun.id === data.activeRun.id) {
        renderBenchRun(data.activeRun);
      }
      startBenchPolling();
    } else {
      stopBenchPolling();
      if (data.latestRun) {
        updateProgressUI(data.latestRun);
        if (!state.viewedBenchRun || state.viewedBenchRun.status === 'running') {
          renderBenchRun(data.latestRun);
        }
      }
    }
  } catch {
    // ignore transient poll errors
  }
}

function startBenchPolling() {
  if (state.benchPollTimer) return;
  state.benchPollTimer = setInterval(refreshBenchStatus, 500);
}

function stopBenchPolling() {
  if (state.benchPollTimer) {
    clearInterval(state.benchPollTimer);
    state.benchPollTimer = null;
  }
}

$('btn-bench-start').addEventListener('click', async () => {
  const payload = {
    concurrency: Number($('bench-concurrency').value),
    mode: $('bench-mode').value,
    totalRequests: Number($('bench-requests').value),
    durationSec: Number($('bench-duration').value),
    workload: $('bench-workload').value,
    writePercent: Number($('bench-write-pct').value),
    cleanup: $('bench-cleanup').checked,
    retryPolicy: {
      enabled: $('bench-retry-enabled').checked,
      maxRetries: Number($('bench-max-retries').value),
      baseDelayMs: Number($('bench-base-delay').value),
      maxDelayMs: Number($('bench-max-delay').value),
      jitter: $('bench-jitter').value,
      retryServerErrors: true,
    },
  };
  try {
    const res = await apiJson('/api/bench/start', { method: 'POST', body: JSON.stringify(payload) });
    state.activeBenchRun = res.run;
    renderBenchRun(res.run);
    updateProgressUI(res.run);
    startBenchPolling();
  } catch (err) {
    $('bench-progress-text').textContent = `Start failed: ${err.message}`;
  }
});

$('btn-bench-stop').addEventListener('click', async () => {
  await apiJson('/api/bench/stop', { method: 'POST' });
  await refreshBenchStatus();
});

$('btn-bench-export').addEventListener('click', () => {
  if (!state.viewedBenchRun) return;
  const blob = new Blob([JSON.stringify(state.viewedBenchRun, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `geomagnetic-storm-${state.viewedBenchRun.id}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});

// =============================================================================
// TAB 3: Session Metrics & Activity Log
// =============================================================================

function renderStatusChips(trail) {
  return (trail || [])
    .map((s) => {
      const cls = s === '200' ? 'chip-200' : s === '429' ? 'chip-429' : 'chip-err';
      return `<span class="chip ${cls}">${escHtml(s)}</span>`;
    })
    .join('');
}

async function refreshSessionMetrics() {
  try {
    const m = await apiJson('/api/metrics');
    updateDbPill(m.db);
    renderKpiCards('session-kpis', m);
    renderStatusBreakdown('session-status-chart', 'session-status-summary', m);
    renderHistogramSvg('session-hist-chart', m.operations.e2eHistogram, m.operations.e2eLatencyMs, '#2563eb');
    renderRetryDistSvg('session-retry-chart', m.operations.retryDistribution);

    const events = m.recentEvents || [];
    $('session-log-count').textContent = `Showing latest ${events.length} calls`;
    const tbody = $('session-log-tbody');
    if (events.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="muted center">No manual CRUD calls recorded yet.</td></tr>';
      return;
    }

    tbody.innerHTML = events
      .map((ev) => {
        const timeStr = ev.timestamp.slice(11, 23);
        const dbStr =
          typeof ev.generation === 'number'
            ? `gen=${ev.generation} wal=${ev.walSeq ?? 0}${ev.compacted ? ' [COMPACT]' : ''}`
            : '-';
        const resultHtml = ev.succeeded
          ? '<span class="chip chip-200">OK</span>'
          : `<span class="chip chip-err" title="${escHtml(ev.error || '')}">${escHtml((ev.error || 'ERR').slice(0, 48))}</span>`;
        return `
          <tr>
            <td>${escHtml(timeStr)}</td>
            <td>${escHtml(ev.op)}</td>
            <td>${renderStatusChips(ev.statusTrail)}</td>
            <td class="right">${ev.e2eLatencyMs.toFixed(1)}</td>
            <td class="right">${ev.backoffWaitMs > 0 ? ev.backoffWaitMs.toFixed(0) : '-'}</td>
            <td>${escHtml(dbStr)}</td>
            <td>${resultHtml}</td>
          </tr>`;
      })
      .join('');
  } catch {
    // ignore transient errors
  }
}

$('btn-metrics-refresh').addEventListener('click', refreshSessionMetrics);
$('btn-metrics-reset').addEventListener('click', async () => {
  await apiJson('/api/metrics/reset', { method: 'POST' });
  await refreshSessionMetrics();
});

// =============================================================================
// Bootstrap
// =============================================================================

async function init() {
  const initialTab = tabFromPath(window.location.pathname);
  setActiveTab(initialTab, false);
  await loadConfig();
  await loadStorms();
  await refreshBenchStatus();
}

init();
