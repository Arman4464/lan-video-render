const CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_DOM_LOG_CHARS = 250000;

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
let rawLogText = '';
let logMode = 'clean'; // 'clean' | 'raw'
let logErrorsOnly = false;
let armTimers = new Map();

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
  const m = Math.floor(totalSec / 60);
  const s = Math.round(totalSec % 60);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function fmtDurationDates(start, end) {
  if (!start) return '—';
  const s = new Date(start).getTime();
  const e = end ? new Date(end).getTime() : Date.now();
  return fmtDurationMs(Math.max(0, e - s));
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

async function loadCapabilities() {
  const dot = document.getElementById('healthDot');
  const hostText = document.getElementById('hostText');
  try {
    const cap = await apiFetch('/api/capabilities');
    dot.className = 'status-dot online';
    hostText.textContent = `${cap.hostname} · ${cap.lanIps.map((i) => i.address).join(', ') || 'local'}`;

    document.getElementById('kpiCpu').textContent = `${cap.cpu.cores} Cores`;
    document.getElementById('kpiCpu').title = cap.cpu.model;

    const usedGB = Math.max(0, cap.memory.totalGB - cap.memory.freeGB);
    const usedPct = cap.memory.totalGB > 0 ? Math.min(100, Math.round((usedGB / cap.memory.totalGB) * 100)) : 0;
    document.getElementById('kpiRam').textContent = `${cap.memory.freeGB} / ${cap.memory.totalGB} GB free`;
    document.getElementById('ramProgress').value = usedPct;

    const gpus = cap.gpus.map((g) => g.name).join(', ') || 'None';
    document.getElementById('kpiGpu').textContent = gpus;
    document.getElementById('kpiEncoder').textContent =
      `Encoder: ${cap.renderHints.recommendedEncoder} · NVENC: ${cap.tools.ffmpeg.nvenc ? 'Yes' : 'No'}`;

    document.getElementById('kpiQueue').textContent = `${cap.queue.active} / ${cap.queue.queued}`;
    document.getElementById('kpiConc').textContent = `Max concurrency: ${cap.queue.maxConcurrent}`;

    const cache = cap.npmCache || { entries: 0, totalMB: 0 };
    const resetBtn = document.getElementById('resetCacheBtn');
    const resetLabel = document.getElementById('resetCacheLabel');
    if (resetBtn.dataset.armed !== '1') {
      resetLabel.textContent = `Reset npm Cache (${cache.entries} · ${cache.totalMB} MB)`;
    }
    resetBtn.disabled = cap.queue.active > 0 || cap.queue.queued > 0;

    const notesEl = document.getElementById('hwNotes');
    notesEl.innerHTML = (cap.renderHints.notes || [])
      .map((n) => `<div class="hw-note">${escapeHtml(n)}</div>`)
      .join('');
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
  const isActive = ['queued', 'preparing', 'rendering'].includes(j.status);

  let stageCol = '';
  let progressBar = '';
  if (j.status === 'queued') {
    stageCol = 'Queued';
  } else if (j.status === 'preparing' || t.stage === 'extracting' || t.stage === 'installing') {
    stageCol = t.stage === 'installing' ? 'Installing npm deps' : 'Extracting archive';
    progressBar = '<progress aria-label="Preparing job"></progress>';
  } else if (isActive) {
    const frames = t.frameTotal ? `${fmtNumber(t.frameCurrent)} / ${fmtNumber(t.frameTotal)} f` : (t.frameCurrent ? `${fmtNumber(t.frameCurrent)} f` : 'Rendering');
    const pct = t.progressPct != null ? ` (${t.progressPct}%)` : '';
    stageCol = `${frames}${pct}`;
    if (t.progressPct != null) {
      progressBar = `<progress max="100" value="${t.progressPct}" aria-label="Render progress"></progress>`;
    } else {
      progressBar = '<progress aria-label="Render progress"></progress>';
    }
  } else {
    const m = j.outputs?.[0]?.media;
    const totalF = m?.totalFrames ?? t.frameTotal ?? t.frameCurrent;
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

  let speedOrMedia = '—';
  if (isActive) {
    const parts = [];
    if (t.renderFps) parts.push(`${t.renderFps} fps`);
    else if (t.encodeFps) parts.push(`${t.encodeFps} enc fps`);
    if (t.encodeSpeed) parts.push(t.encodeSpeed);
    if (t.etaSec != null) parts.push(`ETA ${fmtDurationMs(t.etaSec * 1000)}`);
    speedOrMedia = parts.join(' · ') || 'Starting...';
  } else if (j.outputs?.length) {
    const o = j.outputs[0];
    const m = o.media;
    if (m?.width && m?.height) {
      speedOrMedia = `${m.width}×${m.height} · ${m.fps || '?'} fps · ${m.videoCodec || 'video'} · ${fmtBytes(o.size)}`;
    } else {
      speedOrMedia = `${o.name} · ${fmtBytes(o.size)}`;
    }
  } else if (t.inputSpec) {
    speedOrMedia = t.inputSpec;
  }

  return { stageCol, progressBar, speedOrMedia };
}

function renderJobsList() {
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

  if (!filtered.length) {
    list.innerHTML = '<div class="empty-row">No matching render jobs.</div>';
    return;
  }

  list.innerHTML = filtered.map((j) => {
    const isActive = ['queued', 'preparing', 'rendering'].includes(j.status);
    const canRetry = ['failed', 'cancelled', 'completed'].includes(j.status);
    const { stageCol, progressBar, speedOrMedia } = buildQueueRowSummary(j);
    const dl = j.outputs?.length
      ? `<a class="btn sm success" href="/api/jobs/${encodeURIComponent(j.id)}/download${tokenQuery()}" download>Download</a>`
      : '';
    return `
      <div class="job-row ${selectedJobId === j.id ? 'selected' : ''}" data-job-id="${escapeHtml(j.id)}">
        <div class="job-primary">
          <div class="job-name-line">
            <span class="job-name">${escapeHtml(j.name)}</span>
            <span class="status-tag ${j.status}">${j.status}</span>
            <span class="job-col-sub">try ${j.attempts || 1}/${1 + (j.maxRetries ?? 1)}</span>
          </div>
          <div class="job-cmd-sub">${escapeHtml(j.id)} · ${escapeHtml(j.type)} · ${escapeHtml(j.cmd || '(default)')}</div>
          ${j.error ? `<div class="job-err-inline">${escapeHtml(j.error)}</div>` : ''}
        </div>
        <div class="job-col-frames">
          <div class="job-col-text">${escapeHtml(stageCol)}</div>
          ${progressBar}
        </div>
        <div class="job-col-text">${escapeHtml(speedOrMedia)}</div>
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
  if (stage === 'encoding') activeIdx = 3;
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
  const primaryMedia = job.outputs?.[0]?.media;

  document.getElementById('inspJobMeta').textContent =
    `${job.name} · #${job.id} · ${job.status.toUpperCase()}`;

  const delBtn = document.getElementById('inspDeleteBtn');
  const isActive = ['queued', 'preparing', 'rendering'].includes(job.status);
  delBtn.hidden = isActive;

  updateStageRail(job);

  // 1. Frames & Progress
  const framesEl = document.getElementById('telFrames');
  const bar = document.getElementById('telProgressBar');
  const pctSub = document.getElementById('telPctSub');

  const fCur = t.frameCurrent ?? (job.status === 'completed' ? primaryMedia?.totalFrames : null);
  const fTot = t.frameTotal ?? primaryMedia?.totalFrames;
  if (fTot != null && fCur != null) {
    framesEl.textContent = `${fmtNumber(fCur)} / ${fmtNumber(fTot)}`;
  } else if (fCur != null) {
    framesEl.textContent = `${fmtNumber(fCur)} frames`;
  } else {
    framesEl.textContent = job.status === 'completed' ? 'Complete' : 'Waiting...';
  }
  framesEl.className = `tel-val tabular ${job.status === 'completed' ? 'ok' : 'accent'}`;

  bar.classList.toggle('done', job.status === 'completed');
  if (t.progressPct != null) {
    bar.value = t.progressPct;
    pctSub.textContent = `${t.progressPct}% complete · Stage: ${t.stage || job.status}`;
  } else if (job.status === 'completed') {
    bar.value = 100;
    pctSub.textContent = `100% complete · ${fmtDurationDates(job.startedAt, job.finishedAt)}`;
  } else if (isActive) {
    bar.removeAttribute('value');
    pctSub.textContent = `Stage: ${t.stage || job.status}`;
  } else {
    bar.value = 0;
    pctSub.textContent = `Stage: ${t.stage || job.status}`;
  }

  // 2. Throughput & Speed
  const fpsEl = document.getElementById('telFps');
  const speedEl = document.getElementById('telSpeed');
  if (t.renderFps != null) fpsEl.textContent = `${t.renderFps} render fps`;
  else if (t.encodeFps != null) fpsEl.textContent = `${t.encodeFps} encode fps`;
  else if (primaryMedia?.fps) fpsEl.textContent = `${primaryMedia.fps} target fps`;
  else fpsEl.textContent = '—';

  const speedParts = [];
  if (t.encodeSpeed) speedParts.push(`${t.encodeSpeed} realtime`);
  if (t.encodeFps && t.renderFps) speedParts.push(`encode ${t.encodeFps} fps`);
  speedEl.textContent = speedParts.join(' · ') || 'Waiting for stream metrics';

  // 3. Video Stream & Codec
  const streamEl = document.getElementById('telStream');
  const bitrateEl = document.getElementById('telBitrate');
  if (primaryMedia?.width && primaryMedia?.height) {
    streamEl.textContent = `${primaryMedia.width}×${primaryMedia.height} @ ${primaryMedia.fps || '?'} fps`;
  } else {
    streamEl.textContent = t.inputSpec || '—';
  }
  const brParts = [];
  if (primaryMedia?.videoCodec || t.encoder) brParts.push(primaryMedia?.videoCodec || t.encoder);
  if (primaryMedia?.bitrateKbps) brParts.push(`${fmtNumber(primaryMedia.bitrateKbps)} kbps`);
  else if (t.bitrate) brParts.push(t.bitrate);
  bitrateEl.textContent = brParts.join(' · ') || '—';

  // 4. ETA & Exit
  const etaEl = document.getElementById('telEta');
  const attEl = document.getElementById('telAttempts');
  if (job.status === 'completed') {
    etaEl.textContent = `Done (${fmtDurationDates(job.startedAt, job.finishedAt)})`;
    etaEl.className = 'tel-val ok tabular';
  } else if (job.status === 'failed' || job.status === 'cancelled') {
    etaEl.textContent = `Exit ${job.exitCode ?? '—'}`;
    etaEl.className = 'tel-val tabular';
  } else if (t.etaSec != null) {
    etaEl.textContent = `~${fmtDurationMs(t.etaSec * 1000)} left`;
    etaEl.className = 'tel-val accent tabular';
  } else {
    etaEl.textContent = `Elapsed ${fmtDurationDates(job.startedAt, null)}`;
    etaEl.className = 'tel-val tabular';
  }
  attEl.textContent = `Attempt ${job.attempts || 1} of ${1 + (job.maxRetries ?? 1)} · Type: ${job.type}`;

  // 5. Spec Table
  document.getElementById('specRenderer').textContent = t.renderer || 'Not reported (FFmpeg / CPU script)';
  document.getElementById('specCmd').textContent = job.cmd || '(default)';
  const archParts = [];
  if (t.archiveName) archParts.push(t.archiveName);
  if (t.archiveSizeBytes != null) archParts.push(fmtBytes(t.archiveSizeBytes));
  if (job.inputFiles?.length) archParts.push(`inputs: ${job.inputFiles.join(', ')}`);
  document.getElementById('specArchive').textContent = archParts.join(' · ') || 'No archive uploaded';

  if (t.npmCacheHit === true) {
    document.getElementById('specCache').textContent = `HIT — reused node_modules (${t.npmCacheKey || 'cached'})`;
  } else if (t.npmCacheHit === false) {
    document.getElementById('specCache').textContent = `MISS — fresh install cached (${t.npmCacheKey || 'new'})`;
  } else {
    document.getElementById('specCache').textContent = 'Not required (no package.json)';
  }

  const timingParts = [];
  if (t.queueWaitMs != null) timingParts.push(`Queue ${fmtDurationMs(t.queueWaitMs)}`);
  if (t.prepDurationMs != null) timingParts.push(`Prep ${fmtDurationMs(t.prepDurationMs)}`);
  if (t.renderDurationMs != null) timingParts.push(`Render ${fmtDurationMs(t.renderDurationMs)}`);
  else if (job.startedAt) timingParts.push(`Elapsed ${fmtDurationDates(job.startedAt, job.finishedAt)}`);
  document.getElementById('specTiming').textContent = timingParts.join(' · ') || '—';

  const encParts = [];
  if (t.encodedSizeKB != null) encParts.push(`${(t.encodedSizeKB / 1024).toFixed(2)} MiB`);
  if (t.encodedTime) encParts.push(`time ${t.encodedTime}`);
  document.getElementById('specEncoded').textContent = encParts.join(' · ') || '—';

  const errBanner = document.getElementById('inspErrorBanner');
  if (job.error) {
    errBanner.hidden = false;
    errBanner.textContent = job.error;
  } else {
    errBanner.hidden = true;
    errBanner.textContent = '';
  }

  // Open log drawer automatically on failure so errors are easy to spot
  if (job.status === 'failed') {
    document.getElementById('logDrawer').open = true;
  }
}

function showInspectorOutputs(job) {
  const previewWrap = document.getElementById('videoPreviewWrap');
  const pendingBox = document.getElementById('mediaPendingBox');
  const video = document.getElementById('videoPreview');
  const specsEl = document.getElementById('outputMediaSpecs');
  const dlLinks = document.getElementById('downloadLinks');

  if (!job?.outputs?.length) {
    previewWrap.hidden = true;
    pendingBox.hidden = false;
    video.removeAttribute('src');
    video.load();
    specsEl.innerHTML = '';
    dlLinks.innerHTML = '';
    return;
  }

  pendingBox.hidden = true;
  previewWrap.hidden = false;

  const mp4 = job.outputs.find((o) => /\.(mp4|webm|mov)$/i.test(o.name));
  if (mp4) {
    const nextSrc = `${mp4.url}${tokenQuery()}`;
    if (video.getAttribute('src') !== nextSrc) {
      video.src = nextSrc;
    }
  } else {
    video.removeAttribute('src');
    video.load();
  }

  specsEl.innerHTML = job.outputs.map((o) => {
    const m = o.media;
    const details = m
      ? [
          m.width && m.height ? `${m.width}×${m.height}` : null,
          m.totalFrames ? `${fmtNumber(m.totalFrames)} frames` : null,
          m.fps ? `${m.fps} fps` : null,
          m.durationSec ? `${m.durationSec}s` : null,
          m.videoCodec ? `${m.videoCodec}${m.pixFmt ? ` (${m.pixFmt})` : ''}` : null,
          m.audioCodec ? `${m.audioCodec}${m.audioSampleRate ? ` ${(m.audioSampleRate / 1000).toFixed(1)}kHz` : ''}` : null,
          m.bitrateKbps ? `${fmtNumber(m.bitrateKbps)} kbps` : null,
          fmtBytes(o.size),
        ].filter(Boolean).join(' · ')
      : fmtBytes(o.size);
    return `
      <div class="output-spec-item">
        <div class="output-spec-name">${escapeHtml(o.name)}</div>
        <div class="output-spec-meta">${escapeHtml(details)}</div>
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
      const isProgress = /^(frame=\s*\d+|frame \d+\/\d+|rendering \d+%)/i.test(cleaned.trim());
      if (isProgress && out.length && /^(frame=\s*\d+|frame \d+\/\d+|rendering \d+%)/i.test(out[out.length - 1].trim())) {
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
  if (text.length > MAX_DOM_LOG_CHARS) {
    text = `... (truncated older output, showing last ${Math.round(MAX_DOM_LOG_CHARS / 1024)} KB) ...\n` +
      text.slice(text.length - MAX_DOM_LOG_CHARS);
  }
  return text;
}

function renderLogBox() {
  const logBox = document.getElementById('logOutput');
  const formatted = formatDisplayedLog(rawLogText);
  logBox.textContent = formatted || (logErrorsOnly ? 'No matching errors or warnings.' : 'No log output yet.');
  const lineCount = rawLogText ? rawLogText.split(/\r?\n/).length : 0;
  document.getElementById('logCountBadge').textContent = `${fmtNumber(lineCount)} lines`;
  if (document.getElementById('autoScrollToggle').checked) {
    logBox.scrollTop = logBox.scrollHeight;
  }
}

function resetInspector() {
  if (activeEventSource) {
    activeEventSource.close();
    activeEventSource = null;
  }
  selectedJobId = null;
  rawLogText = '';
  document.getElementById('inspJobMeta').textContent = 'Select any job below';
  document.getElementById('copyLogBtn').disabled = true;
  document.getElementById('inspDeleteBtn').hidden = true;
  document.getElementById('inspEmpty').hidden = false;
  document.getElementById('inspBody').hidden = true;
  const video = document.getElementById('videoPreview');
  video.removeAttribute('src');
  video.load();
  document.getElementById('videoPreviewWrap').hidden = true;
  document.getElementById('logOutput').textContent = 'Select a job to view logs.';
  document.getElementById('logCountBadge').textContent = '0 lines';
}

async function loadJobs() {
  try {
    const { jobs } = await apiFetch('/api/jobs');
    cachedJobs = jobs;
    updateJobKpis(jobs);
    if (selectedJobId) {
      const current = jobs.find((j) => j.id === selectedJobId);
      if (!current) {
        resetInspector();
      } else {
        renderInspectorDetails(current);
      }
    }
    renderJobsList();
  } catch {
    // ignore transient offline poll
  }
}

window.openLogs = async function (jobId) {
  selectedJobId = jobId;
  renderJobsList();

  if (activeEventSource) {
    activeEventSource.close();
    activeEventSource = null;
  }

  rawLogText = '';
  document.getElementById('inspEmpty').hidden = true;
  document.getElementById('inspBody').hidden = false;
  document.getElementById('copyLogBtn').disabled = false;
  document.getElementById('logDrawer').open = false;

  const { job } = await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}`);
  renderInspectorDetails(job);
  showInspectorOutputs(job);

  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream${tokenQuery()}`);
  activeEventSource = es;

  es.addEventListener('log', (e) => {
    const { text } = JSON.parse(e.data);
    rawLogText += text;
    renderLogBox();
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

// Copy Logs (HTTP-safe with fallback & user feedback)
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
    renderJobsList();
  });
});
document.getElementById('searchInput').addEventListener('input', renderJobsList);

// Delete All Finished Jobs (never touches npm-cache)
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

// Separate Reset npm Cache button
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

// Dropzone feedback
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

// Resumable chunked upload from Web UI
async function uploadFileResumable(file, meta) {
  const wrap = document.getElementById('uploadProgressWrap');
  const statusEl = document.getElementById('uploadStatusText');
  const pctEl = document.getElementById('uploadPctText');
  const barEl = document.getElementById('uploadProgressBar');
  wrap.hidden = false;

  const uploadKey = `${file.name}-${file.size}-${file.lastModified}`;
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

document.getElementById('refreshBtn').addEventListener('click', refreshAll);

async function refreshAll() {
  await Promise.all([loadCapabilities(), loadJobs()]);
}

refreshAll();
setInterval(() => {
  if (!document.hidden) refreshAll();
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshAll();
});
