const CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_LOG_CHARS = 250000;

const tokenInput = document.getElementById('tokenInput');
tokenInput.value = localStorage.getItem('lan_render_token') || '';
tokenInput.addEventListener('change', () => {
  localStorage.setItem('lan_render_token', tokenInput.value.trim());
  refreshAll();
});

let activeEventSource = null;
let selectedJobId = null;
let currentFilter = 'all';
let cachedJobs = [];
let cachedCapabilities = null;
let rawLogText = '';
let rawLogLineCount = 0;
let derivedLogState = { jobId: null, subCmd: null, concurrency: null, glBackend: null, composition: null, frameRange: null, bundlePct: null, imageFormat: null, crf: null, targetCodec: null };
let logRenderRaf = 0;
let inspRenderRaf = 0;
let lastCapUiSig = '';
let lastJobsEtag = '';
let logMode = 'clean'; // 'clean' | 'raw'
let logErrorsOnly = false;
let lastQueueSignature = '';
let pollTimer = null;
let armTimers = new Map();
let currentPreview = { jobId: null, fileName: null, mode: 'original', waits: 0 };
let previewRequestSeq = 0;
let previewInFlightKey = null;
let lastInspOutputsSig = '';

function authHeaders(extra = {}) {
  const t = tokenInput.value.trim();
  return t ? { Authorization: `Bearer ${t}`, ...extra } : { ...extra };
}

function tokenQuery(sep = '?') {
  const t = tokenInput.value.trim();
  return t ? `${sep}token=${encodeURIComponent(t)}` : '';
}

async function apiFetch(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: authHeaders(opts.headers || {}),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fmtDurationMs(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = Math.round(totalSec % 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function fmtDurationDates(start, end) {
  if (!start) return '—';
  const s = new Date(start).getTime();
  const e = end ? new Date(end).getTime() : Date.now();
  return fmtDurationMs(Math.max(0, e - s));
}

function fmtClock(isoOrMs) {
  if (!isoOrMs) return '—';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtNumber(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return Number(n).toLocaleString();
}

function fmtAspect(w, h) {
  if (!w || !h) return '';
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(w, h);
  return `${w / d}:${h / d}`;
}

function renderKvChips(pairs) {
  const valid = pairs.filter(([, v]) => v != null && v !== '');
  if (!valid.length) return '—';
  return `<div class="kv-chips">${valid
    .map(([k, v]) =>
      k
        ? `<span class="kv-chip"><span class="kv-k">${escapeHtml(k)}</span> <b>${escapeHtml(v)}</b></span>`
        : `<span class="kv-chip"><b>${escapeHtml(v)}</b></span>`
    )
    .join('')}</div>`;
}

async function copyTextToClipboard(text) {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  if (!ok) throw new Error('Clipboard copy not permitted by browser');
}

function armTwoStepButton(btn, armedText, onConfirm, labelEl = btn) {
  if (btn.dataset.armed === '1') {
    clearTimeout(armTimers.get(btn));
    armTimers.delete(btn);
    btn.dataset.armed = '0';
    btn.classList.remove('confirm-arm');
    if (btn.dataset.prevText) labelEl.textContent = btn.dataset.prevText;
    onConfirm();
    return;
  }
  const prevText = labelEl.textContent;
  btn.dataset.prevText = prevText;
  btn.dataset.armed = '1';
  labelEl.textContent = armedText;
  btn.classList.add('confirm-arm');
  const timer = setTimeout(() => {
    btn.dataset.armed = '0';
    btn.classList.remove('confirm-arm');
    if (btn.dataset.prevText) labelEl.textContent = btn.dataset.prevText;
    armTimers.delete(btn);
  }, 3500);
  armTimers.set(btn, timer);
}

function stripAnsiClient(text) {
  return String(text || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

function updateDerivedFromChunk(jobId, chunk) {
  if (!chunk) return;
  if (derivedLogState.jobId !== jobId) {
    derivedLogState = { jobId, subCmd: null, concurrency: null, glBackend: null, composition: null, frameRange: null, bundlePct: null, imageFormat: null, crf: null, targetCodec: null };
  }
  const clean = stripAnsiClient(chunk);
  const subCmdMatch = clean.match(/^Running:\s+(.+)$/m);
  if (subCmdMatch) derivedLogState.subCmd = subCmdMatch[1].trim();
  const cmdSource = derivedLogState.subCmd || clean;
  const concM = cmdSource.match(/--concurrency[=\s]+(\d+)|-threads\s+(\d+)/i) || clean.match(/\bConcurrency\s+(\d+)x?\b/i);
  if (concM) derivedLogState.concurrency = Number(concM[1] || concM[2]);
  const glM = cmdSource.match(/--gl[=\s]+([A-Za-z0-9_-]+)/i);
  if (glM) derivedLogState.glBackend = glM[1];
  const compM = clean.match(/\bComposition\s+([^\r\n]+)/i);
  if (compM) derivedLogState.composition = compM[1].trim();
  const framesM = cmdSource.match(/--frames[=\s]+([\d]+-[\d]+)/i);
  if (framesM) derivedLogState.frameRange = framesM[1];
  const bundleMatches = clean.match(/Bundling\s+(\d+)%/gi);
  if (bundleMatches?.length) {
    const last = bundleMatches[bundleMatches.length - 1].match(/(\d+)/);
    if (last) derivedLogState.bundlePct = Number(last[1]);
  }
  const fmtM = cmdSource.match(/--image-format[=\s]+([A-Za-z0-9]+)/i);
  const jqM = cmdSource.match(/--jpeg-quality[=\s]+(\d+)/i);
  const isSeq = /--sequence\b/i.test(cmdSource);
  if (fmtM) derivedLogState.imageFormat = `${fmtM[1]}${jqM ? ` q${jqM[1]}` : ''}${isSeq ? ' seq' : ''}`;
  else if (isSeq && !derivedLogState.imageFormat) derivedLogState.imageFormat = 'sequence';
  const crfM = cmdSource.match(/--crf[=\s]+([\d.]+)/i);
  if (crfM) derivedLogState.crf = crfM[1];
  const codecM = cmdSource.match(/--codec[=\s]+([A-Za-z0-9_-]+)/i) || clean.match(/^Codec\s+([A-Za-z0-9_-]+)/im);
  if (codecM) derivedLogState.targetCodec = codecM[1];
}

function deriveJobDetails(job) {
  const t = job?.telemetry || {};
  const hints = cachedCapabilities?.renderHints || {};
  const ld = derivedLogState.jobId === job?.id ? derivedLogState : null;
  const subCmd = t.effectiveCmd && t.effectiveCmd !== job.cmd ? t.effectiveCmd : (ld?.subCmd || null);
  const combinedCmd = [job?.cmd || '', subCmd || ''].join(' ');

  let concurrency = t.concurrency ?? null;
  let concSource = t.concurrency != null ? 'telemetry' : null;
  const cmdConcMatch = combinedCmd.match(/--concurrency[=\s]+(\d+)|-threads\s+(\d+)/i);
  if (concurrency == null && cmdConcMatch) {
    concurrency = Number(cmdConcMatch[1] || cmdConcMatch[2]);
    concSource = 'cmd';
  } else if (concurrency == null && ld?.concurrency != null) {
    concurrency = ld.concurrency;
    concSource = 'log';
  } else if (concurrency == null && job?.env?.LAN_RENDER_CONCURRENCY) {
    concurrency = Number(job.env.LAN_RENDER_CONCURRENCY);
    concSource = 'env';
  } else if (concurrency == null && hints.recommendedConcurrency != null) {
    concurrency = Number(hints.recommendedConcurrency);
    concSource = 'host default';
  }

  let glBackend = t.glBackend || ld?.glBackend || null;
  const glMatch = combinedCmd.match(/--gl[=\s]+([A-Za-z0-9_-]+)/i);
  if (!glBackend && glMatch) glBackend = glMatch[1];
  else if (!glBackend && job?.env?.LAN_RENDER_GL) glBackend = job.env.LAN_RENDER_GL;
  else if (!glBackend && hints.recommendedGl) glBackend = hints.recommendedGl;

  const composition = t.composition || ld?.composition || null;
  const frameRangeMatch = combinedCmd.match(/--frames[=\s]+([\d]+-[\d]+)/i);
  const frameRange = t.frameRange || ld?.frameRange || (frameRangeMatch ? frameRangeMatch[1] : null);
  const bundlePct = t.bundlePct ?? ld?.bundlePct ?? null;

  const fmtMatch = combinedCmd.match(/--image-format[=\s]+([A-Za-z0-9]+)/i);
  const jqMatch = combinedCmd.match(/--jpeg-quality[=\s]+(\d+)/i);
  const isSeq = /--sequence\b/i.test(combinedCmd);
  const imageFormat = t.imageFormat || ld?.imageFormat || (fmtMatch ? `${fmtMatch[1]}${jqMatch ? ` q${jqMatch[1]}` : ''}${isSeq ? ' seq' : ''}` : (isSeq ? 'sequence' : null));

  const crfMatch = combinedCmd.match(/--crf[=\s]+([\d.]+)/i);
  const timeoutMatch = combinedCmd.match(/--timeout[=\s]+(\d+)/i);
  const codecCmdMatch = combinedCmd.match(/--codec[=\s]+([A-Za-z0-9_-]+)/i);
  const targetCodec = t.encoder || ld?.targetCodec || codecCmdMatch?.[1] || null;

  return {
    concurrency,
    concSource: concSource || 'host',
    glBackend,
    composition,
    frameRange,
    bundlePct,
    imageFormat,
    crf: ld?.crf || (crfMatch ? crfMatch[1] : null),
    timeoutMs: timeoutMatch ? Number(timeoutMatch[1]) : null,
    targetCodec,
    subCmd,
  };
}

async function loadCapabilities() {
  const dot = document.getElementById('healthDot');
  const hostText = document.getElementById('hostText');
  try {
    const cap = await apiFetch('/api/capabilities');
    cachedCapabilities = cap;
    dot.className = 'status-dot online';
    const ipList = cap.lanIps.map((i) => i.address).join(', ') || 'local';
    hostText.textContent = `${cap.hostname} (${ipList})`;

    document.getElementById('kpiCpu').textContent = `${cap.cpu.cores} Cores`;
    document.getElementById('kpiCpu').title = cap.cpu.model;
    document.getElementById('kpiCpuModel').textContent = cap.cpu.model || 'Unknown CPU';

    const usedGB = Math.max(0, cap.memory.totalGB - cap.memory.freeGB);
    const usedPct = cap.memory.totalGB > 0 ? Math.min(100, Math.round((usedGB / cap.memory.totalGB) * 100)) : 0;
    document.getElementById('kpiRam').textContent = `${cap.memory.freeGB} / ${cap.memory.totalGB} GB free (${usedPct}% used)`;
    document.getElementById('ramProgress').value = usedPct;

    const primaryGpu = cap.gpus?.[0];
    const gpus = cap.gpus.map((g) => g.name).join(', ') || 'None';
    document.getElementById('kpiGpu').textContent = gpus;
    document.getElementById('kpiGpuMeta').textContent = primaryGpu
      ? `${primaryGpu.vramMB ? `${primaryGpu.vramMB} MB VRAM` : 'GPU'}${primaryGpu.driver ? ` • Driver ${primaryGpu.driver}` : ''}`
      : 'No discrete GPU detected';
    const glLabel = (cap.renderHints?.recommendedGl || 'angle').toUpperCase();
    document.getElementById('kpiEncoder').textContent =
      `Encoder: ${cap.renderHints.recommendedEncoder} (${cap.tools.ffmpeg.nvenc ? 'NVENC' : 'CPU'}) • GL: ${glLabel}`;

    const recConc = cap.renderHints?.recommendedConcurrency ?? 1;
    document.getElementById('kpiConc').textContent = `Worker: ${recConc}x • Queue Slots: ${cap.queue.maxConcurrent}`;
    document.getElementById('kpiQueue').textContent = `Active: ${cap.queue.active} / Queued: ${cap.queue.queued}`;
    const cache = cap.npmCache || { entries: 0, totalMB: 0 };
    document.getElementById('kpiGlDefault').textContent =
      `VRAM Guard: ${cap.renderHints?.isLowVram ? 'Low-VRAM' : 'Standard'} • Cache: ${cache.entries} (${cache.totalMB} MB)`;

    const ffVerShort = (cap.tools?.ffmpeg?.version || '').match(/ffmpeg version ([^\s]+)/i)?.[1] || (cap.tools?.ffmpeg?.available ? 'OK' : 'Missing');
    document.getElementById('kpiToolchain').textContent =
      `Node ${cap.tools?.node || '?'} • FFmpeg ${ffVerShort} • tar`;

    const resetBtn = document.getElementById('resetCacheBtn');
    const resetLabel = document.getElementById('resetCacheLabel');
    if (resetBtn.dataset.armed !== '1') {
      resetLabel.textContent = `Reset npm Cache (${cache.entries}, ${cache.totalMB} MB)`;
    }
    resetBtn.disabled = cap.queue.active > 0 || cap.queue.queued > 0;

    if (cap.settings) {
      const prioSel = document.getElementById('workerPrioritySelect');
      const reserveChk = document.getElementById('reserveCoreToggle');
      if (prioSel && document.activeElement !== prioSel) {
        prioSel.value = cap.settings.workerPriority || 'below_normal';
      }
      if (reserveChk) {
        reserveChk.checked = Boolean(cap.settings.reserveCpuCore);
      }
      updateGuardHint(cap.settings);
    }

    const notesEl = document.getElementById('hwNotes');
    const nextNotesHtml = (cap.renderHints.notes || [])
      .map((n) => `<div class="hw-note">${escapeHtml(n)}</div>`)
      .join('');
    const capSig = JSON.stringify([
      cap.hostname, cap.memory.freeGB, cap.queue, cap.npmCache, cap.settings,
      cap.renderHints?.recommendedConcurrency, cap.renderHints?.recommendedGl,
      cap.gpus?.[0]?.name, cap.tools?.ffmpeg?.version,
    ]);
    if (capSig === lastCapUiSig) return;
    lastCapUiSig = capSig;

    if (notesEl.innerHTML !== nextNotesHtml) {
      notesEl.innerHTML = nextNotesHtml;
    }
    if (cachedJobs.length) {
      renderJobsList(true);
      if (selectedJobId) {
        const cur = cachedJobs.find((j) => j.id === selectedJobId);
        if (cur) renderInspectorDetails(cur);
      }
    }
  } catch (err) {
    dot.className = 'status-dot offline';
    hostText.textContent = `Offline (${err.message})`;
  }
}

function updateJobKpis(jobs) {
  const completed = jobs.filter((j) => j.status === 'completed');
  const failed = jobs.filter((j) => j.status === 'failed');
  document.getElementById('kpiTotals').textContent = `${completed.length} / ${failed.length}`;

  if (completed.length) {
    const avgMs =
      completed.reduce((acc, j) => {
        if (!j.startedAt || !j.finishedAt) return acc;
        return acc + (new Date(j.finishedAt) - new Date(j.startedAt));
      }, 0) / completed.length;
    document.getElementById('kpiAvg').textContent = `Avg render: ${fmtDurationMs(avgMs)}`;
  } else {
    document.getElementById('kpiAvg').textContent = 'Avg render: —';
  }
}

function buildQueueRowSummary(j) {
  const t = j.telemetry || {};
  const d = deriveJobDetails(j);
  const isActive = ['queued', 'preparing', 'rendering'].includes(j.status);

  let stageCol = '';
  let progressBar = '';
  if (j.status === 'queued') {
    stageCol = 'Queued';
  } else if (j.status === 'preparing' || t.stage === 'extracting' || t.stage === 'installing') {
    stageCol = t.stage === 'installing' ? 'Installing npm deps' : 'Extracting archive';
    progressBar = '<progress max="100" value="5" aria-label="Preparing job"></progress>';
  } else if (isActive) {
    if (t.frameTotal == null && t.frameCurrent == null && d.bundlePct != null) {
      stageCol = `Bundling ${d.bundlePct}%`;
      progressBar = `<progress max="100" value="${d.bundlePct}" aria-label="Bundling progress ${d.bundlePct}%"></progress>`;
    } else {
      const frames = t.frameTotal
        ? `${fmtNumber(t.frameCurrent ?? 0)} / ${fmtNumber(t.frameTotal)} f`
        : (t.frameCurrent ? `${fmtNumber(t.frameCurrent)} f` : 'Rendering');
      const pctVal = t.progressPct != null ? t.progressPct : 0;
      const pctLabel = t.progressPct != null ? ` (${t.progressPct}%)` : '';
      stageCol = `${frames}${pctLabel}`;
      progressBar = `<progress max="100" value="${pctVal}" aria-label="Render progress ${pctVal}%"></progress>`;
    }
  } else {
    const primaryMedia = (j.outputs || []).find((o) => o.media?.width)?.media;
    const totalF = primaryMedia?.totalFrames ?? t.frameTotal ?? t.frameCurrent;
    if (totalF) {
      stageCol = `${fmtNumber(totalF)} frames`;
    } else if (j.status === 'completed') {
      stageCol = 'Completed';
    } else if (j.status === 'failed') {
      stageCol = 'Failed';
    } else if (j.status === 'cancelled') {
      stageCol = 'Cancelled';
    } else {
      stageCol = t.stage || j.status;
    }
    if (j.status === 'completed') {
      progressBar = '<progress class="done" max="100" value="100" aria-label="Completed"></progress>';
    }
  }

  let speedOrMediaHtml = '<div class="job-col-text">—</div>';
  if (isActive) {
    const chips = [];
    if (d.concurrency != null) chips.push(['Conc', `${d.concurrency}x`]);
    if (t.renderFps) chips.push(['Render', `${t.renderFps} fps`]);
    else if (t.encodeFps) chips.push(['Encode', `${t.encodeFps} fps`]);
    if (t.encodeSpeed) chips.push(['Speed', t.encodeSpeed]);
    if (t.etaSec != null) chips.push(['ETA', fmtDurationMs(t.etaSec * 1000)]);
    speedOrMediaHtml = chips.length ? renderKvChips(chips) : '<div class="job-col-text">Starting worker...</div>';
  } else if (j.outputs?.length) {
    const o = j.outputs.find((item) => item.media?.width) || j.outputs[0];
    const m = o.media;
    if (m?.width && m?.height) {
      speedOrMediaHtml = renderKvChips([
        ['Res', `${m.width}×${m.height}`],
        ['FPS', m.fps || '?'],
        ['Codec', m.videoCodec || 'video'],
        ['Size', fmtBytes(o.size)],
      ]);
    } else {
      speedOrMediaHtml = renderKvChips([
        ['File', o.name],
        ['Size', fmtBytes(o.size)],
      ]);
    }
  } else if (t.inputSpec) {
    speedOrMediaHtml = `<div class="job-col-text">${escapeHtml(t.inputSpec)}</div>`;
  }

  return { stageCol, progressBar, speedOrMediaHtml, derived: d };
}

function renderJobsList(force = false) {
  const list = document.getElementById('jobsList');
  const q = document.getElementById('searchInput').value.trim().toLowerCase();

  const filtered = cachedJobs.filter((j) => {
    if (currentFilter === 'active' && !['preparing', 'rendering'].includes(j.status)) return false;
    if (currentFilter === 'queued' && j.status !== 'queued') return false;
    if (currentFilter === 'completed' && j.status !== 'completed') return false;
    if (currentFilter === 'failed' && !['failed', 'cancelled'].includes(j.status)) return false;
    if (q && !`${j.name} ${j.id} ${j.type} ${j.cmd}`.toLowerCase().includes(q)) return false;
    return true;
  });

  const sig = JSON.stringify({
    selectedJobId,
    currentFilter,
    q,
    items: filtered.map((j) => [
      j.id, j.status, j.attempts, j.error, j.finishedAt,
      j.telemetry?.stage, j.telemetry?.frameCurrent, j.telemetry?.frameTotal,
      j.telemetry?.progressPct, j.telemetry?.renderFps, j.telemetry?.etaSec,
      j.telemetry?.concurrency, j.telemetry?.glBackend, j.telemetry?.bundlePct,
      j.outputs?.length || 0,
      cachedCapabilities?.renderHints?.recommendedConcurrency ?? null,
    ]),
  });

  if (!force && sig === lastQueueSignature) return;
  lastQueueSignature = sig;

  if (!filtered.length) {
    list.innerHTML = '<div class="empty-row">No matching render jobs.</div>';
    return;
  }

  list.innerHTML = filtered.map((j) => {
    const isActive = ['queued', 'preparing', 'rendering'].includes(j.status);
    const canRetry = ['failed', 'cancelled', 'completed'].includes(j.status);
    const { stageCol, progressBar, speedOrMediaHtml, derived } = buildQueueRowSummary(j);
    const dl = j.outputs?.length
      ? `<a class="btn sm success" href="/api/jobs/${encodeURIComponent(j.id)}/download${tokenQuery()}" download>Download</a>`
      : '';
    const envKeys = j.env && typeof j.env === 'object' ? Object.keys(j.env) : [];
    return `
      <div class="job-row ${selectedJobId === j.id ? 'selected' : ''}" data-job-id="${escapeHtml(j.id)}">
        <div class="job-primary">
          <div class="job-name-line">
            <span class="job-name">${escapeHtml(j.name)}</span>
            <span class="status-tag ${j.status}">${j.status}</span>
            <span class="job-col-sub">Try ${j.attempts || 1}/${1 + (j.maxRetries ?? 1)}</span>
          </div>
          <div class="job-cmd-sub">
            <span class="kv-chip"><span class="kv-k">ID</span> <b>${escapeHtml(j.id)}</b></span>
            <span class="kv-chip"><span class="kv-k">Type</span> <b>${escapeHtml(j.type)}</b></span>
            ${derived.concurrency != null ? `<span class="kv-chip"><span class="kv-k">Conc</span> <b>${derived.concurrency}x</b></span>` : ''}
            ${derived.glBackend ? `<span class="kv-chip"><span class="kv-k">GL</span> <b>${escapeHtml(derived.glBackend)}</b></span>` : ''}
            ${derived.frameRange ? `<span class="kv-chip"><span class="kv-k">Frames</span> <b>${escapeHtml(derived.frameRange)}</b></span>` : ''}
            ${envKeys.length ? `<span class="kv-chip"><span class="kv-k">Env</span> <b>${envKeys.length} var</b></span>` : ''}
            <span class="kv-chip"><span class="kv-k">Cmd</span> <b>${escapeHtml(j.cmd || '(default)')}</b></span>
          </div>
          ${j.error ? `<div class="job-err-inline">${escapeHtml(j.error)}</div>` : ''}
        </div>
        <div class="job-col-frames">
          <div class="job-col-text">${escapeHtml(stageCol)}</div>
          ${progressBar}
        </div>
        <div>${speedOrMediaHtml}</div>
        <div class="job-col-text">${escapeHtml(fmtDurationDates(j.startedAt, j.finishedAt))}</div>
        <div class="job-actions">
          ${dl}
          <button type="button" class="btn sm" onclick="openLogs('${escapeHtml(j.id)}')">Inspect</button>
          ${canRetry ? `<button type="button" class="btn sm" onclick="retryJob('${escapeHtml(j.id)}')">Retry</button>` : ''}
          ${isActive
            ? `<button type="button" class="btn sm danger" onclick="cancelJob('${escapeHtml(j.id)}')">Cancel</button>`
            : `<button type="button" class="btn sm danger" onclick="deleteJob('${escapeHtml(j.id)}')">Delete</button>`}
        </div>
      </div>
    `;
  }).join('');
}

function updateStageRail(job) {
  const rail = document.getElementById('stageRail');
  const stage = job.telemetry?.stage || job.status;
  const order = ['extracting', 'installing', 'rendering', 'muxing', 'completed'];
  let activeIdx = order.indexOf(stage);
  if (stage === 'preparing' || stage === 'queued') activeIdx = 0;
  if (stage === 'encoding' || stage === 'bundling') activeIdx = 2;
  if (stage === 'probing') activeIdx = 4;

  const isFailed = job.status === 'failed' || job.status === 'cancelled';

  rail.querySelectorAll('.stage-step').forEach((el, idx) => {
    el.classList.remove('done', 'active', 'failed');
    if (job.status === 'completed') {
      el.classList.add('done');
    } else if (isFailed) {
      if (idx < activeIdx) el.classList.add('done');
      else if (idx === Math.max(0, activeIdx)) el.classList.add('failed');
    } else if (activeIdx >= 0) {
      if (idx < activeIdx) el.classList.add('done');
      else if (idx === activeIdx) el.classList.add('active');
    }
  });
}

function renderInspectorDetails(job) {
  if (!job) return;
  const t = job.telemetry || {};
  const d = deriveJobDetails(job);
  const primaryOutput = (job.outputs || []).find((o) => o.media?.width) || job.outputs?.[0];
  const primaryMedia = primaryOutput?.media;

  document.getElementById('inspJobMeta').innerHTML = renderKvChips([
    ['Job', job.name],
    ['ID', `#${job.id}`],
    ['Status', job.status.toUpperCase()],
    d.concurrency != null ? ['Conc', `${d.concurrency}x`] : null,
  ].filter(Boolean));

  const delBtn = document.getElementById('inspDeleteBtn');
  const isActive = ['queued', 'preparing', 'rendering'].includes(job.status);
  delBtn.hidden = isActive;

  updateStageRail(job);

  // 1. Frames & Progress (ALWAYS determinate progress bar once active/rendering)
  const framesEl = document.getElementById('telFrames');
  const bar = document.getElementById('telProgressBar');
  const pctSub = document.getElementById('telPctSub');

  const fCur = t.frameCurrent ?? (job.status === 'completed' ? primaryMedia?.totalFrames : null);
  const fTot = t.frameTotal ?? primaryMedia?.totalFrames;
  if (fTot != null && fCur != null) {
    framesEl.textContent = `${fmtNumber(fCur)} / ${fmtNumber(fTot)}`;
  } else if (fCur != null) {
    framesEl.textContent = `${fmtNumber(fCur)} frames`;
  } else if (isActive && d.bundlePct != null) {
    framesEl.textContent = `Bundling ${d.bundlePct}%`;
  } else {
    framesEl.textContent = job.status === 'completed' ? 'Complete' : '0 / ? frames';
  }
  framesEl.className = `tel-val tabular ${job.status === 'completed' ? 'ok' : 'accent'}`;

  bar.classList.toggle('done', job.status === 'completed');
  if (job.status === 'completed') {
    bar.value = 100;
    pctSub.innerHTML = renderKvChips([
      ['Progress', '100%'],
      fTot ? ['Total', `${fmtNumber(fTot)} frames`] : null,
      d.frameRange ? ['Range', d.frameRange] : null,
    ].filter(Boolean));
  } else if (t.progressPct != null) {
    bar.value = t.progressPct;
    const rem = fTot != null && fCur != null ? fmtNumber(Math.max(0, fTot - fCur)) : null;
    pctSub.innerHTML = renderKvChips([
      ['Progress', `${t.progressPct}%`],
      rem != null ? ['Remaining', `${rem} frames`] : null,
      d.frameRange ? ['Range', d.frameRange] : null,
      ['Stage', t.stage || job.status],
    ].filter(Boolean));
  } else if (isActive && d.bundlePct != null) {
    bar.value = d.bundlePct;
    pctSub.innerHTML = renderKvChips([
      ['Bundle', `${d.bundlePct}%`],
      d.frameRange ? ['Range', d.frameRange] : null,
      ['Stage', 'bundling'],
    ].filter(Boolean));
  } else {
    bar.value = job.status === 'rendering' ? 1 : 0;
    pctSub.innerHTML = renderKvChips([
      ['Stage', t.stage || job.status],
      d.frameRange ? ['Range', d.frameRange] : null,
    ].filter(Boolean));
  }

  // 2. Throughput & Concurrency
  const fpsEl = document.getElementById('telFps');
  const speedEl = document.getElementById('telSpeed');
  const avgRenderFps = t.renderFps ?? (
    fTot && t.renderDurationMs > 0 ? +(fTot / (t.renderDurationMs / 1000)).toFixed(2) : null
  );
  if (avgRenderFps != null) {
    const spf = avgRenderFps > 0 ? ` (${(1 / avgRenderFps).toFixed(1)}s/f)` : '';
    fpsEl.textContent = `${avgRenderFps} render fps${spf}`;
  } else if (t.encodeFps != null) {
    fpsEl.textContent = `${t.encodeFps} encode fps`;
  } else if (primaryMedia?.fps) {
    fpsEl.textContent = `${primaryMedia.fps} target fps`;
  } else if (d.concurrency != null) {
    fpsEl.textContent = `${d.concurrency}x worker`;
  } else {
    fpsEl.textContent = '—';
  }

  const speedChips = [];
  if (d.concurrency != null) speedChips.push(['Concurrency', `${d.concurrency}x`]);
  if (d.glBackend) speedChips.push(['GL', d.glBackend]);
  if (t.encodeFps) speedChips.push(['Encode', `${t.encodeFps} fps`]);
  if (t.encodeSpeed) speedChips.push(['Speed', t.encodeSpeed]);
  speedEl.innerHTML = speedChips.length ? renderKvChips(speedChips) : 'Waiting for metrics';

  // 3. Video Stream & Codec
  const streamEl = document.getElementById('telStream');
  const bitrateEl = document.getElementById('telBitrate');
  if (primaryMedia?.width && primaryMedia?.height) {
    const aspect = fmtAspect(primaryMedia.width, primaryMedia.height);
    streamEl.textContent = `${primaryMedia.width}×${primaryMedia.height}${aspect ? ` (${aspect})` : ''}`;
  } else if (t.inputSpec) {
    streamEl.textContent = t.inputSpec;
  } else if (d.composition || d.imageFormat) {
    streamEl.textContent = [d.composition, d.imageFormat].filter(Boolean).join(' • ');
  } else {
    streamEl.textContent = '—';
  }
  const brChips = [];
  if (primaryMedia?.fps) brChips.push(['FPS', primaryMedia.fps]);
  if (primaryMedia?.videoCodec || d.targetCodec) brChips.push(['Codec', primaryMedia?.videoCodec || d.targetCodec]);
  if (d.crf) brChips.push(['CRF', d.crf]);
  if (primaryMedia?.durationSec) brChips.push(['Length', `${primaryMedia.durationSec}s`]);
  if (primaryMedia?.bitrateKbps) brChips.push(['Bitrate', `${fmtNumber(primaryMedia.bitrateKbps)} kbps`]);
  else if (t.bitrate) brChips.push(['Bitrate', t.bitrate]);
  bitrateEl.innerHTML = brChips.length ? renderKvChips(brChips) : '—';

  // 4. ETA & Exit
  const etaEl = document.getElementById('telEta');
  const attEl = document.getElementById('telAttempts');
  const attChips = [
    ['Try', `${job.attempts || 1}/${1 + (job.maxRetries ?? 1)}`],
    ['Type', job.type],
  ];
  if (job.status === 'completed') {
    etaEl.textContent = `Done (${fmtDurationDates(job.startedAt, job.finishedAt)})`;
    etaEl.className = 'tel-val ok tabular';
  } else if (job.status === 'failed' || job.status === 'cancelled') {
    etaEl.textContent = `Exit ${job.exitCode ?? '—'}`;
    etaEl.className = 'tel-val tabular';
  } else if (t.etaSec != null) {
    const finishClock = fmtClock(Date.now() + t.etaSec * 1000);
    etaEl.textContent = `~${fmtDurationMs(t.etaSec * 1000)} left`;
    etaEl.className = 'tel-val accent tabular';
    attChips.unshift(['Est. Finish', finishClock]);
  } else {
    etaEl.textContent = `Elapsed ${fmtDurationDates(job.startedAt, null)}`;
    etaEl.className = 'tel-val tabular';
  }
  attEl.innerHTML = renderKvChips(attChips);

  // 5. Full Structured Spec Table
  const queueMax = cachedCapabilities?.queue?.maxConcurrent ?? 1;
  document.getElementById('specConcurrency').innerHTML = renderKvChips([
    ['Render Workers', d.concurrency != null ? `${d.concurrency}x (${d.concSource})` : 'Default'],
    ['Queue Slots', `${queueMax} parallel job`],
    ['GL Backend', d.glBackend || 'angle'],
  ]);

  const gpuInfo = cachedCapabilities?.gpus?.[0];
  const defaultRenderer = gpuInfo
    ? `${gpuInfo.name}${gpuInfo.vramMB ? ` (${gpuInfo.vramMB} MB)` : ''} • ${(d.glBackend || 'angle').toUpperCase()}`
    : 'Headless Chrome / FFmpeg (ANGLE host)';
  document.getElementById('specRenderer').textContent = t.renderer || defaultRenderer;

  document.getElementById('specCmd').innerHTML = renderKvChips([
    ['Command', job.cmd || '(default)'],
    d.subCmd ? ['Executed', d.subCmd] : null,
    d.composition ? ['Comp', d.composition] : null,
    job.outputFile ? ['Target', job.outputFile] : null,
  ].filter(Boolean));

  const envFlagChips = [];
  if (job.env && typeof job.env === 'object') {
    for (const [k, v] of Object.entries(job.env)) {
      envFlagChips.push([k, v]);
    }
  }
  if (d.frameRange) envFlagChips.push(['Frames', d.frameRange]);
  if (d.imageFormat) envFlagChips.push(['Format', d.imageFormat]);
  if (d.crf) envFlagChips.push(['CRF', d.crf]);
  if (d.timeoutMs) envFlagChips.push(['Timeout', `${Math.round(d.timeoutMs / 1000)}s`]);
  document.getElementById('specEnvFlags').innerHTML = envFlagChips.length
    ? renderKvChips(envFlagChips)
    : 'Default host environment';

  const archChips = [];
  if (t.archiveName) archChips.push(['Archive', t.archiveName]);
  if (t.archiveSizeBytes != null) archChips.push(['Upload', fmtBytes(t.archiveSizeBytes)]);
  if (job.inputFiles?.length) archChips.push(['Inputs', job.inputFiles.join(', ')]);
  if (job.outputs?.length) archChips.push(['Outputs', `${job.outputs.length} file(s)`]);
  document.getElementById('specArchive').innerHTML = archChips.length
    ? renderKvChips(archChips)
    : 'No archive uploaded';

  const codecChips = [];
  if (primaryMedia?.videoCodec || t.encoder) codecChips.push(['Video', primaryMedia?.videoCodec || t.encoder]);
  if (primaryMedia?.profile || t.codecProfile) codecChips.push(['Profile', primaryMedia?.profile || t.codecProfile]);
  if (primaryMedia?.pixFmt || t.pixFmt) codecChips.push(['Pixel', primaryMedia?.pixFmt || t.pixFmt]);
  if (t.quantizer) codecChips.push(['Quality', t.quantizer]);
  if (primaryMedia?.audioCodec) {
    const khz = primaryMedia.audioSampleRate ? `${(primaryMedia.audioSampleRate / 1000).toFixed(1)}kHz` : '';
    const ch = primaryMedia.audioChannels ? `${primaryMedia.audioChannels}ch` : '';
    codecChips.push(['Audio', [primaryMedia.audioCodec, khz, ch].filter(Boolean).join(' ')]);
  } else if (t.audioSpec) {
    codecChips.push(['Audio', t.audioSpec]);
  }
  document.getElementById('specCodec').innerHTML = renderKvChips(codecChips);

  if (t.npmCacheHit === true) {
    document.getElementById('specCache').innerHTML = renderKvChips([
      ['Status', 'HIT (reused)'],
      ['Key', t.npmCacheKey || 'cached'],
    ]);
  } else if (t.npmCacheHit === false) {
    document.getElementById('specCache').innerHTML = renderKvChips([
      ['Status', 'MISS (installed & cached)'],
      ['Key', t.npmCacheKey || 'new'],
    ]);
  } else {
    document.getElementById('specCache').textContent = 'Not required (no package.json)';
  }

  const timingChips = [];
  if (t.queueWaitMs != null) timingChips.push(['Queue', fmtDurationMs(t.queueWaitMs)]);
  if (t.prepDurationMs != null) timingChips.push(['Prep', fmtDurationMs(t.prepDurationMs)]);
  if (t.renderDurationMs != null) timingChips.push(['Render', fmtDurationMs(t.renderDurationMs)]);
  if (t.totalDurationMs != null) timingChips.push(['Total', fmtDurationMs(t.totalDurationMs)]);
  else if (job.startedAt) timingChips.push(['Elapsed', fmtDurationDates(job.startedAt, job.finishedAt)]);
  document.getElementById('specTiming').innerHTML = renderKvChips(timingChips);

  const tsChips = [];
  if (job.createdAt) tsChips.push(['Queued', fmtClock(job.createdAt)]);
  if (job.startedAt) tsChips.push(['Started', fmtClock(job.startedAt)]);
  if (job.finishedAt) tsChips.push(['Finished', fmtClock(job.finishedAt)]);
  document.getElementById('specTimestamps').innerHTML = renderKvChips(tsChips);

  const encChips = [];
  if (t.encodedSizeKB != null) encChips.push(['Buffer', `${(t.encodedSizeKB / 1024).toFixed(2)} MiB`]);
  if (t.encodedTime) encChips.push(['Media Time', t.encodedTime]);
  if (t.bitrate) encChips.push(['Bitrate', t.bitrate]);
  document.getElementById('specEncoded').innerHTML = renderKvChips(encChips);

  const errBanner = document.getElementById('inspErrorBanner');
  if (job.error) {
    errBanner.hidden = false;
    errBanner.textContent = job.error;
  } else {
    errBanner.hidden = true;
    errBanner.textContent = '';
  }

  if (job.status === 'failed') {
    document.getElementById('logDrawer').open = true;
  }
}

async function setPreviewSource(jobId, outputObj, mode, forceReload = false) {
  const video = document.getElementById('videoPreview');
  const origBtn = document.getElementById('previewOrigBtn');
  const smoothBtn = document.getElementById('previewSmoothBtn');
  const hint = document.getElementById('previewHint');

  const nextKey = `${jobId}:${outputObj.name}:${mode}`;
  if (!forceReload && previewInFlightKey === nextKey) {
    return;
  }

  const reqSeq = ++previewRequestSeq;
  previewInFlightKey = nextKey;
  const isSameTarget = currentPreview.jobId === jobId && currentPreview.fileName === outputObj.name;
  const resumeTime = isSameTarget && Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : 0;

  currentPreview.jobId = jobId;
  currentPreview.fileName = outputObj.name;
  currentPreview.mode = mode;
  currentPreview.waits = 0;

  origBtn.classList.toggle('active', mode === 'original');
  smoothBtn.classList.toggle('active', mode === 'smooth');

  const basePreviewUrl = `/api/jobs/${encodeURIComponent(jobId)}/preview/${encodeURIComponent(outputObj.name)}`;
  const nextSrc = mode === 'smooth'
    ? `${basePreviewUrl}${tokenQuery()}`
    : `${outputObj.url}${tokenQuery()}`;

  if (mode === 'smooth') {
    smoothBtn.disabled = true;
    smoothBtn.textContent = 'Building 720p...';
    hint.textContent = 'Preparing 720p faststart preview on host...';
    try {
      const prepareUrl = `${basePreviewUrl}?prepare=1${tokenQuery('&')}`;
      const probe = await fetch(prepareUrl, { headers: authHeaders({ Range: 'bytes=0-1' }) });
      if (!probe.ok) {
        let errText = probe.statusText;
        try {
          const j = await probe.json();
          if (j?.error) errText = j.error;
        } catch { /* ignore */ }
        throw new Error(errText || `HTTP ${probe.status}`);
      }
      await probe.arrayBuffer();
    } catch (err) {
      if (reqSeq !== previewRequestSeq) return;
      previewInFlightKey = null;
      smoothBtn.disabled = false;
      smoothBtn.textContent = 'Smooth LAN Preview (720p)';
      hint.textContent = `720p preview failed: ${err.message} (use Original or Download)`;
      return;
    }
    if (reqSeq !== previewRequestSeq) return;
    smoothBtn.disabled = false;
    smoothBtn.textContent = 'Smooth LAN Preview (720p)';
    hint.textContent = 'Loading 720p faststart video stream...';
  } else {
    smoothBtn.disabled = false;
    smoothBtn.textContent = 'Smooth LAN Preview (720p)';
    if (outputObj.media?.bitrateKbps > 15000) {
      hint.textContent = `High bitrate (${(outputObj.media.bitrateKbps / 1000).toFixed(1)} Mbps) — click Smooth LAN Preview (720p) if lagging`;
    } else {
      hint.textContent = 'Loading original video stream...';
    }
  }

  if (forceReload || video.getAttribute('src') !== nextSrc) {
    video.src = nextSrc;
    video.load();
    if (resumeTime > 0.5) {
      video.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(video.duration) && resumeTime < video.duration) {
          video.currentTime = resumeTime;
        }
      }, { once: true });
    }
    if (forceReload) {
      video.play().catch(() => {});
    }
  } else if (mode === 'smooth') {
    hint.textContent = 'Streaming 720p faststart preview (downloads remain full quality)';
  }
  previewInFlightKey = null;
}

function showInspectorOutputs(job) {
  const previewWrap = document.getElementById('videoPreviewWrap');
  const pendingBox = document.getElementById('mediaPendingBox');
  const video = document.getElementById('videoPreview');
  const sheetLink = document.getElementById('sheetPreviewLink');
  const sheetImg = document.getElementById('sheetPreviewImg');
  const specsEl = document.getElementById('outputMediaSpecs');
  const dlLinks = document.getElementById('downloadLinks');

  if (!job?.outputs?.length) {
    previewWrap.hidden = true;
    pendingBox.hidden = false;
    video.removeAttribute('src');
    video.load();
    currentPreview = { jobId: null, fileName: null, mode: 'original', waits: 0 };
    sheetLink.hidden = true;
    sheetImg.removeAttribute('src');
    specsEl.innerHTML = '';
    dlLinks.innerHTML = '';
    return;
  }

  pendingBox.hidden = true;
  previewWrap.hidden = false;

  const mp4 = job.outputs.find((o) => /\.(mp4|webm|mov)$/i.test(o.name));
  if (mp4) {
    const isSameFile = currentPreview.jobId === job.id && currentPreview.fileName === mp4.name;
    const defaultMode = mp4.media?.bitrateKbps > 15000 ? 'smooth' : 'original';
    const modeToUse = isSameFile ? currentPreview.mode : defaultMode;
    setPreviewSource(job.id, mp4, modeToUse);
  } else {
    video.removeAttribute('src');
    video.load();
    currentPreview = { jobId: null, fileName: null, mode: 'original', waits: 0 };
  }

  const sheet = job.outputs.find((o) => /\.(jpg|jpeg|png|webp)$/i.test(o.name));
  if (sheet) {
    const sheetUrl = `${sheet.url}${tokenQuery()}`;
    sheetLink.href = sheetUrl;
    sheetImg.src = sheetUrl;
    sheetLink.hidden = false;
  } else {
    sheetLink.hidden = true;
    sheetImg.removeAttribute('src');
  }

  specsEl.innerHTML = job.outputs.map((o) => {
    const m = o.media;
    const chips = m
      ? [
          m.width && m.height ? ['Res', `${m.width}×${m.height} (${fmtAspect(m.width, m.height)})`] : null,
          m.totalFrames ? ['Frames', fmtNumber(m.totalFrames)] : null,
          m.fps ? ['FPS', m.fps] : null,
          m.durationSec ? ['Duration', `${m.durationSec}s`] : null,
          m.videoCodec ? ['Video', [m.videoCodec, m.profile, m.pixFmt].filter(Boolean).join(' ')] : null,
          m.audioCodec
            ? [
                'Audio',
                [
                  m.audioCodec,
                  m.audioSampleRate ? `${(m.audioSampleRate / 1000).toFixed(1)}kHz` : '',
                  m.audioChannels ? `${m.audioChannels}ch` : '',
                ]
                  .filter(Boolean)
                  .join(' '),
              ]
            : null,
          m.bitrateKbps ? ['Bitrate', `${fmtNumber(m.bitrateKbps)} kbps`] : null,
          ['Size', fmtBytes(o.size)],
        ].filter(Boolean)
      : [['Size', fmtBytes(o.size)]];
    return `
      <div class="output-spec-item">
        <div class="output-spec-name">${escapeHtml(o.name)}</div>
        <div class="output-spec-meta">${renderKvChips(chips)}</div>
      </div>
    `;
  }).join('');

  dlLinks.innerHTML = job.outputs.map((o) =>
    `<a class="btn sm success" href="${o.url}?download=1${tokenQuery('&')}">Download ${escapeHtml(o.name)} (${fmtBytes(o.size)})</a>`
  ).join('');
}

function formatDisplayedLog(raw) {
  let text = raw;
  if (logMode === 'clean') {
    const out = [];
    const lines = text.split(/\n/);
    for (const line of lines) {
      const cleaned = line.includes('\r') ? line.split('\r').pop() : line;
      const isProgress = /^(frame=\s*\d+|frame \d+\/\d+|rendered frame \d+|rendering \d+%)/i.test(cleaned.trim());
      if (isProgress && out.length && /^(frame=\s*\d+|frame \d+\/\d+|rendered frame \d+|rendering \d+%)/i.test(out[out.length - 1].trim())) {
        out[out.length - 1] = cleaned;
      } else {
        out.push(cleaned);
      }
    }
    text = out.join('\n');
  }
  if (logErrorsOnly) {
    text = text
      .split(/\r?\n/)
      .filter((l) => /error|fail|exception|warn|fatal|err:|denied|enoent/i.test(l))
      .join('\n');
  }
  return text;
}

function renderLogBox() {
  const logBox = document.getElementById('logOutput');
  const formatted = formatDisplayedLog(rawLogText);
  logBox.textContent = formatted || (logErrorsOnly ? 'No matching errors or warnings.' : 'No log output yet.');
  document.getElementById('logCountBadge').textContent = `${fmtNumber(rawLogLineCount)} lines`;
  if (document.getElementById('autoScrollToggle').checked) {
    logBox.scrollTop = logBox.scrollHeight;
  }
}

function scheduleLogRender() {
  if (logRenderRaf) return;
  logRenderRaf = requestAnimationFrame(() => {
    logRenderRaf = 0;
    if (document.getElementById('logDrawer').open) {
      renderLogBox();
    } else {
      document.getElementById('logCountBadge').textContent = `${fmtNumber(rawLogLineCount)} lines`;
    }
  });
}

function scheduleInspRender(jobObj) {
  if (inspRenderRaf) return;
  inspRenderRaf = requestAnimationFrame(() => {
    inspRenderRaf = 0;
    if (selectedJobId === jobObj.id) {
      renderInspectorDetails(jobObj);
    }
  });
}

function appendRawLog(jobId, chunk) {
  updateDerivedFromChunk(jobId, chunk);
  for (let i = 0; i < chunk.length; i++) {
    if (chunk.charCodeAt(i) === 10) rawLogLineCount++;
  }
  rawLogText += chunk;
  if (rawLogText.length > MAX_LOG_CHARS) {
    rawLogText = rawLogText.slice(rawLogText.length - MAX_LOG_CHARS);
  }
}

function resetInspector() {
  if (activeEventSource) {
    activeEventSource.close();
    activeEventSource = null;
  }
  selectedJobId = null;
  rawLogText = '';
  rawLogLineCount = 0;
  derivedLogState.jobId = null;
  lastInspOutputsSig = '';
  previewInFlightKey = null;
  previewRequestSeq++;
  document.getElementById('inspJobMeta').textContent = 'Select any job below';
  document.getElementById('copyLogBtn').disabled = true;
  document.getElementById('inspDeleteBtn').hidden = true;
  document.getElementById('inspEmpty').hidden = false;
  document.getElementById('inspBody').hidden = true;
  const video = document.getElementById('videoPreview');
  video.removeAttribute('src');
  video.load();
  currentPreview = { jobId: null, fileName: null, mode: 'original', waits: 0 };
  document.getElementById('videoPreviewWrap').hidden = true;
  document.getElementById('logOutput').textContent = 'Select a job to view logs.';
  document.getElementById('logCountBadge').textContent = '0 lines';
}

function scheduleNextPoll() {
  if (pollTimer) clearTimeout(pollTimer);
  const hasBusy = cachedJobs.some((j) => ['queued', 'preparing', 'rendering'].includes(j.status));
  const delay = hasBusy ? 3000 : 10000;
  pollTimer = setTimeout(() => {
    if (!document.hidden) refreshAll();
    else scheduleNextPoll();
  }, delay);
}

async function loadJobs() {
  try {
    const headers = authHeaders(lastJobsEtag ? { 'If-None-Match': lastJobsEtag } : {});
    const res = await fetch('/api/jobs', { headers, cache: 'no-cache' });
    if (res.status === 304) return;
    if (!res.ok) return;
    const etag = res.headers.get('etag');
    if (etag) lastJobsEtag = etag;
    const { jobs } = await res.json();
    cachedJobs = jobs;
    updateJobKpis(jobs);
    if (selectedJobId) {
      const current = jobs.find((j) => j.id === selectedJobId);
      if (!current) {
        resetInspector();
      } else {
        renderInspectorDetails(current);
        const nextOutSig = JSON.stringify((current.outputs || []).map((o) => [o.name, o.size]));
        if (nextOutSig !== lastInspOutputsSig) {
          lastInspOutputsSig = nextOutSig;
          showInspectorOutputs(current);
        }
      }
    }
    renderJobsList();
  } catch {
    // ignore transient offline poll
  }
}

window.openLogs = async function (jobId) {
  selectedJobId = jobId;
  renderJobsList(true);

  if (activeEventSource) {
    activeEventSource.close();
    activeEventSource = null;
  }

  rawLogText = '';
  rawLogLineCount = 0;
  derivedLogState.jobId = null;
  document.getElementById('inspEmpty').hidden = true;
  document.getElementById('inspBody').hidden = false;
  document.getElementById('copyLogBtn').disabled = false;
  document.getElementById('logDrawer').open = false;

  const { job } = await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}`);
  lastInspOutputsSig = JSON.stringify((job.outputs || []).map((o) => [o.name, o.size]));
  renderInspectorDetails(job);
  showInspectorOutputs(job);

  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream${tokenQuery()}`);
  activeEventSource = es;

  es.addEventListener('log', (e) => {
    const { text } = JSON.parse(e.data);
    appendRawLog(jobId, text);
    const local = cachedJobs.find((j) => j.id === jobId) || job;
    scheduleInspRender(local);
    scheduleLogRender();
  });

  es.addEventListener('telemetry', (e) => {
    const { telemetry } = JSON.parse(e.data);
    const local = cachedJobs.find((j) => j.id === jobId) || job;
    local.telemetry = telemetry;
    if (selectedJobId === jobId) {
      renderInspectorDetails(local);
      renderJobsList();
    }
  });

  es.addEventListener('done', (e) => {
    const { job: doneJob } = JSON.parse(e.data);
    renderInspectorDetails(doneJob);
    showInspectorOutputs(doneJob);
    loadJobs();
    loadCapabilities();
    es.close();
    if (activeEventSource === es) activeEventSource = null;
  });

  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED && activeEventSource === es) {
      activeEventSource = null;
    }
  };
};

document.getElementById('logDrawer').addEventListener('toggle', (e) => {
  if (e.currentTarget.open) renderLogBox();
});

document.getElementById('previewOrigBtn').addEventListener('click', () => {
  if (!currentPreview.jobId) return;
  const job = cachedJobs.find((j) => j.id === currentPreview.jobId);
  const mp4 = job?.outputs?.find((o) => o.name === currentPreview.fileName);
  if (mp4) setPreviewSource(job.id, mp4, 'original', true);
});

document.getElementById('previewSmoothBtn').addEventListener('click', () => {
  if (!currentPreview.jobId) return;
  const job = cachedJobs.find((j) => j.id === currentPreview.jobId);
  const mp4 = job?.outputs?.find((o) => o.name === currentPreview.fileName);
  if (mp4) setPreviewSource(job.id, mp4, 'smooth', true);
});

document.getElementById('videoPreview').addEventListener('loadeddata', () => {
  const hint = document.getElementById('previewHint');
  if (currentPreview.mode === 'smooth') {
    hint.textContent = 'Streaming 720p faststart preview (downloads remain full quality)';
  } else if (/Loading original/i.test(hint.textContent)) {
    hint.textContent = '';
  }
});

document.getElementById('videoPreview').addEventListener('waiting', () => {
  currentPreview.waits++;
  if (currentPreview.mode === 'original' && currentPreview.waits >= 2) {
    document.getElementById('previewHint').textContent = 'Buffering detected — click Smooth LAN Preview (720p)';
  }
});

document.getElementById('videoPreview').addEventListener('error', (e) => {
  const v = e.currentTarget;
  const codeMap = { 1: 'ABORTED', 2: 'NETWORK', 3: 'DECODE', 4: 'SRC_NOT_SUPPORTED' };
  const code = v.error?.code ? ` (${codeMap[v.error.code] || `ERR_${v.error.code}`})` : '';
  document.getElementById('previewHint').textContent =
    `Playback failed${code} — try Smooth LAN Preview (720p) or Download`;
});

window.cancelJob = async function (jobId) {
  await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
  refreshAll();
};

window.retryJob = async function (jobId) {
  await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' });
  await refreshAll();
  openLogs(jobId);
};

window.deleteJob = async function (jobId) {
  if (selectedJobId === jobId) {
    resetInspector();
  }
  await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
  refreshAll();
};

document.getElementById('inspDeleteBtn').addEventListener('click', () => {
  if (selectedJobId) window.deleteJob(selectedJobId);
});

document.getElementById('copyLogBtn').addEventListener('click', async () => {
  const label = document.getElementById('copyLogLabel');
  const text = logMode === 'raw' ? rawLogText : formatDisplayedLog(rawLogText);
  try {
    await copyTextToClipboard(text || '');
    label.textContent = 'Copied!';
  } catch {
    label.textContent = 'Copy Failed';
  }
  setTimeout(() => {
    label.textContent = 'Copy Logs';
  }, 1600);
});

document.getElementById('downloadLogBtn').addEventListener('click', () => {
  if (!selectedJobId) return;
  const blob = new Blob([rawLogText || ''], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${selectedJobId}.log`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
});

document.getElementById('logModeCleanBtn').addEventListener('click', () => {
  logMode = 'clean';
  document.getElementById('logModeCleanBtn').classList.add('active');
  document.getElementById('logModeRawBtn').classList.remove('active');
  renderLogBox();
});

document.getElementById('logModeRawBtn').addEventListener('click', () => {
  logMode = 'raw';
  document.getElementById('logModeRawBtn').classList.add('active');
  document.getElementById('logModeCleanBtn').classList.remove('active');
  renderLogBox();
});

document.getElementById('logErrFilterBtn').addEventListener('click', (e) => {
  logErrorsOnly = !logErrorsOnly;
  e.currentTarget.classList.toggle('active', logErrorsOnly);
  renderLogBox();
});

// Presets (Remotion leaves --gl/--concurrency for GT 710 server auto-injection)
const PRESETS = {
  node: { type: 'node', cmd: 'node render.mjs', out: 'output.mp4' },
  remotion: { type: 'remotion', cmd: 'npx remotion render src/index.ts Main out.mp4', out: 'out.mp4' },
  ffmpeg: { type: 'ffmpeg', cmd: '-i {in0} -c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p {out}', out: 'output.mp4' },
};
document.querySelectorAll('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const p = PRESETS[btn.dataset.preset];
    if (!p) return;
    document.getElementById('jobType').value = p.type;
    document.getElementById('jobCmd').value = p.cmd;
    document.getElementById('jobOut').value = p.out;
  });
});

// Filters & Search
document.querySelectorAll('#filterPills .chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#filterPills .chip').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentFilter = btn.dataset.filter;
    renderJobsList(true);
  });
});
document.getElementById('searchInput').addEventListener('input', () => renderJobsList(true));

document.getElementById('cleanupBtn').addEventListener('click', (e) => {
  const btn = e.currentTarget;
  armTwoStepButton(btn, 'Confirm Delete All?', async () => {
    await apiFetch('/api/jobs/cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    btn.textContent = 'Delete All Jobs';
    await refreshAll();
  });
});

document.getElementById('resetCacheBtn').addEventListener('click', (e) => {
  const btn = e.currentTarget;
  const labelEl = document.getElementById('resetCacheLabel');
  armTwoStepButton(btn, 'Confirm Reset Cache?', async () => {
    try {
      await apiFetch('/api/cache/reset', { method: 'POST' });
    } catch (err) {
      alert(err.message);
    }
    await loadCapabilities();
  }, labelEl);
});

const fileInput = document.getElementById('jobFile');
const dropzone = document.getElementById('dropzone');
const dropText = document.getElementById('dropzoneText');
fileInput.addEventListener('change', () => {
  const f = fileInput.files[0];
  dropText.innerHTML = f
    ? `<strong>${escapeHtml(f.name)}</strong><span>${fmtBytes(f.size)} ready for chunked upload</span>`
    : '<strong>Drop project archive (.tar.gz / .zip) or media file</strong><span>Click to browse — 4 MB resumable chunked LAN upload</span>';
});
['dragenter', 'dragover'].forEach((ev) => dropzone.addEventListener(ev, () => dropzone.classList.add('dragover')));
['dragleave', 'drop'].forEach((ev) => dropzone.addEventListener(ev, () => dropzone.classList.remove('dragover')));

async function uploadFileResumable(file, meta) {
  const wrap = document.getElementById('uploadProgressWrap');
  const statusEl = document.getElementById('uploadStatusText');
  const pctEl = document.getElementById('uploadPctText');
  const barEl = document.getElementById('uploadProgressBar');
  wrap.hidden = false;

  const uploadKey = `${file.name}-${file.size}-${file.lastModified}-${meta.type || ''}-${meta.cmd || ''}`;
  const init = await apiFetch('/api/jobs/upload/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadKey, filename: file.name, totalBytes: file.size, meta }),
  });

  let offset = init.receivedBytes || 0;
  while (offset < file.size) {
    const slice = file.slice(offset, offset + CHUNK_SIZE);
    const res = await fetch(`/api/jobs/upload/${init.uploadId}`, {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': 'application/octet-stream', 'X-Offset': String(offset) }),
      body: slice,
    });
    if (res.status === 409) {
      const info = await res.json();
      offset = info.receivedBytes;
      continue;
    }
    if (!res.ok) throw new Error(`Upload failed: HTTP ${res.status}`);
    const info = await res.json();
    offset = info.receivedBytes;
    const pct = Math.min(100, Math.round((offset / file.size) * 100));
    statusEl.textContent = `Uploading (${(offset / (1024 * 1024)).toFixed(1)} / ${(file.size / (1024 * 1024)).toFixed(1)} MB)`;
    pctEl.textContent = `${pct}%`;
    barEl.value = pct;
  }

  const { job } = await apiFetch(`/api/jobs/upload/${init.uploadId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  wrap.hidden = true;
  return job;
}

document.getElementById('submitForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('submitBtn');
  btn.disabled = true;
  btn.textContent = 'Uploading & Queueing...';
  try {
    const file = fileInput.files[0];
    const meta = {
      name: document.getElementById('jobName').value.trim() || (file ? file.name : 'web-render'),
      type: document.getElementById('jobType').value,
      cmd: document.getElementById('jobCmd').value.trim(),
      outputFile: document.getElementById('jobOut').value.trim() || null,
      maxRetries: Number(document.getElementById('jobRetries').value),
      inputFiles: file ? [file.name] : [],
    };

    let job;
    if (file) {
      job = await uploadFileResumable(file, meta);
    } else {
      const res = await apiFetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(meta),
      });
      job = res.job;
    }
    await refreshAll();
    openLogs(job.id);
  } catch (err) {
    alert(`Error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Queue Render Job';
  }
});

function updateGuardHint(settings) {
  const hintEl = document.getElementById('guardStatusText');
  if (!hintEl || !settings) return;
  const prioText =
    settings.workerPriority === 'low'
      ? 'Low / Watch Video priority (+ 50% FFmpeg threads, yields CPU immediately)'
      : settings.workerPriority === 'normal'
        ? 'Normal CPU priority (full render priority)'
        : 'Below Normal CPU priority (keeps desktop & VLC responsive)';
  const coreText = settings.reserveCpuCore
    ? ' • 1 CPU core (2 threads) reserved for VLC/Browser • GT 710 GPU rendering'
    : ' • GT 710 GPU rendering';
  hintEl.textContent = `${prioText}${coreText}`;
}

async function saveDesktopGuardSettings() {
  const prioSel = document.getElementById('workerPrioritySelect');
  const reserveChk = document.getElementById('reserveCoreToggle');
  const hintEl = document.getElementById('guardStatusText');
  if (!prioSel || !reserveChk) return;
  hintEl.textContent = 'Applying priority & core reservation to active workers...';
  try {
    const res = await apiFetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workerPriority: prioSel.value,
        reserveCpuCore: reserveChk.checked,
      }),
    });
    updateGuardHint(res.settings);
    lastCapUiSig = '';
    loadCapabilities();
  } catch (err) {
    hintEl.textContent = `Failed to apply settings: ${err.message}`;
  }
}

document.getElementById('workerPrioritySelect')?.addEventListener('change', saveDesktopGuardSettings);
document.getElementById('reserveCoreToggle')?.addEventListener('change', saveDesktopGuardSettings);

document.getElementById('refreshBtn').addEventListener('click', refreshAll);

async function refreshAll() {
  await Promise.all([loadCapabilities(), loadJobs()]);
  scheduleNextPoll();
}

refreshAll();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshAll();
});
