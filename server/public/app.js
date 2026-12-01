const CHUNK_SIZE = 4 * 1024 * 1024;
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

function fmtDuration(start, end) {
  if (!start) return '';
  const s = new Date(start).getTime();
  const e = end ? new Date(end).getTime() : Date.now();
  return `${((e - s) / 1000).toFixed(1)}s`;
}

async function loadCapabilities() {
  const dot = document.getElementById('healthDot');
  const hostText = document.getElementById('hostText');
  try {
    const cap = await apiFetch('/api/capabilities');
    dot.className = 'dot online';
    hostText.textContent = `${cap.hostname} · ${cap.lanIps.map((i) => i.address).join(', ') || 'local'}`;

    document.getElementById('kpiCpu').textContent = `${cap.cpu.cores} Cores`;
    document.getElementById('kpiCpu').title = cap.cpu.model;
    document.getElementById('kpiRam').textContent = `${cap.memory.freeGB} / ${cap.memory.totalGB} GB free`;

    const gpus = cap.gpus.map((g) => g.name).join(', ') || 'None';
    document.getElementById('kpiGpu').textContent = gpus;
    document.getElementById('kpiEncoder').textContent =
      `Encoder: ${cap.renderHints.recommendedEncoder} · NVENC: ${cap.tools.ffmpeg.nvenc ? 'Yes' : 'No'}`;

    document.getElementById('kpiQueue').textContent = `${cap.queue.active} / ${cap.queue.queued}`;
    document.getElementById('kpiConc').textContent = `Max concurrency: ${cap.queue.maxConcurrent}`;

    const notesEl = document.getElementById('hwNotes');
    notesEl.innerHTML = (cap.renderHints.notes || [])
      .map((n) => `<div class="note">${escapeHtml(n)}</div>`)
      .join('');
  } catch (err) {
    dot.className = 'dot offline';
    hostText.textContent = `Offline (${err.message})`;
  }
}

function updateJobKpis(jobs) {
  const completed = jobs.filter((j) => j.status === 'completed');
  const failed = jobs.filter((j) => j.status === 'failed');
  document.getElementById('kpiTotals').textContent = `${completed.length} / ${failed.length}`;

  if (completed.length) {
    const avgSec =
      completed.reduce((acc, j) => {
        if (!j.startedAt || !j.finishedAt) return acc;
        return acc + (new Date(j.finishedAt) - new Date(j.startedAt)) / 1000;
      }, 0) / completed.length;
    document.getElementById('kpiAvg').textContent = `Avg render: ${avgSec.toFixed(1)}s`;
  } else {
    document.getElementById('kpiAvg').textContent = 'Avg render: —';
  }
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
    list.innerHTML = '<div class="muted">No matching render jobs.</div>';
    return;
  }

  list.innerHTML = filtered.map((j) => {
    const isActive = ['queued', 'preparing', 'rendering'].includes(j.status);
    const canRetry = ['failed', 'cancelled', 'completed'].includes(j.status);
    const dl = j.outputs?.length
      ? `<a class="btn sm success" href="/api/jobs/${encodeURIComponent(j.id)}/download${tokenQuery()}" download>Download</a>`
      : '';
    return `
      <div class="job-item ${selectedJobId === j.id ? 'selected' : ''}">
        <div class="job-meta">
          <div class="job-title">
            <span>${escapeHtml(j.name)}</span>
            <span class="status ${j.status}">${j.status}</span>
            <span class="muted">try ${j.attempts || 1}/${1 + (j.maxRetries ?? 1)}</span>
            <span class="muted">${fmtDuration(j.startedAt, j.finishedAt)}</span>
          </div>
          <div class="job-sub">${escapeHtml(j.id)} · ${escapeHtml(j.type)} · ${escapeHtml(j.cmd || '(default)')}</div>
          ${j.error ? `<div class="job-err">${escapeHtml(j.error)}</div>` : ''}
        </div>
        <div class="job-actions">
          ${dl}
          <button class="btn sm" onclick="openLogs('${escapeHtml(j.id)}')">Inspect</button>
          ${canRetry ? `<button class="btn sm secondary" onclick="retryJob('${escapeHtml(j.id)}')">↻ Retry</button>` : ''}
          ${isActive
            ? `<button class="btn sm danger" onclick="cancelJob('${escapeHtml(j.id)}')">Cancel</button>`
            : `<button class="btn sm danger" onclick="deleteJob('${escapeHtml(j.id)}')">Delete</button>`}
        </div>
      </div>
    `;
  }).join('');
}

async function loadJobs() {
  try {
    const { jobs } = await apiFetch('/api/jobs');
    cachedJobs = jobs;
    updateJobKpis(jobs);
    renderJobsList();
  } catch {
    // ignore when offline
  }
}

window.openLogs = async function (jobId) {
  selectedJobId = jobId;
  renderJobsList();

  if (activeEventSource) {
    activeEventSource.close();
    activeEventSource = null;
  }

  const logBox = document.getElementById('logOutput');
  const title = document.getElementById('logTitle');
  const previewWrap = document.getElementById('videoPreviewWrap');
  const video = document.getElementById('videoPreview');
  const dlLinks = document.getElementById('downloadLinks');

  title.textContent = `Inspector · ${jobId}`;
  logBox.textContent = '';
  previewWrap.style.display = 'none';
  video.removeAttribute('src');
  dlLinks.innerHTML = '';

  const showOutputs = (job) => {
    if (!job?.outputs?.length) return;
    const mp4 = job.outputs.find((o) => /\.(mp4|webm|mov)$/i.test(o.name));
    if (mp4) {
      video.src = `${mp4.url}${tokenQuery()}`;
      previewWrap.style.display = 'block';
    }
    dlLinks.innerHTML = job.outputs.map((o) =>
      `<a class="btn sm success" href="${o.url}?download=1${tokenQuery('&')}">⬇ ${escapeHtml(o.name)} (${(o.size / (1024 * 1024)).toFixed(2)} MB)</a>`
    ).join('');
  };

  const { job } = await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}`);
  showOutputs(job);

  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream${tokenQuery()}`);
  activeEventSource = es;

  es.addEventListener('log', (e) => {
    const { text } = JSON.parse(e.data);
    logBox.textContent += text;
    if (document.getElementById('autoScrollToggle').checked) {
      logBox.scrollTop = logBox.scrollHeight;
    }
  });
  es.addEventListener('done', (e) => {
    const { job: doneJob } = JSON.parse(e.data);
    showOutputs(doneJob);
    loadJobs();
    loadCapabilities();
    es.close();
  });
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
  await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
  if (selectedJobId === jobId) selectedJobId = null;
  refreshAll();
};

// Presets
const PRESETS = {
  node: { type: 'node', cmd: 'node render.mjs', out: 'output.mp4' },
  remotion: { type: 'remotion', cmd: 'npx remotion render src/index.ts Main out.mp4 --gl=angle --concurrency=2', out: 'out.mp4' },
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

// Filters & Search & Cleanup
document.querySelectorAll('#filterPills .chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#filterPills .chip').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentFilter = btn.dataset.filter;
    renderJobsList();
  });
});
document.getElementById('searchInput').addEventListener('input', renderJobsList);
document.getElementById('cleanupBtn').addEventListener('click', async () => {
  await apiFetch('/api/jobs/cleanup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  refreshAll();
});
document.getElementById('copyLogBtn').addEventListener('click', async () => {
  await navigator.clipboard.writeText(document.getElementById('logOutput').textContent);
});

// Dropzone feedback
const fileInput = document.getElementById('jobFile');
const dropzone = document.getElementById('dropzone');
const dropText = document.getElementById('dropzoneText');
fileInput.addEventListener('change', () => {
  const f = fileInput.files[0];
  dropText.innerHTML = f
    ? `<strong>${escapeHtml(f.name)}</strong><span>${(f.size / (1024 * 1024)).toFixed(2)} MB ready for chunked upload</span>`
    : '<strong>Drop project archive (.tar.gz / .zip) or media file</strong><span>or click to browse — resumable chunked upload</span>';
});
['dragenter', 'dragover'].forEach((ev) => dropzone.addEventListener(ev, () => dropzone.classList.add('dragover')));
['dragleave', 'drop'].forEach((ev) => dropzone.addEventListener(ev, () => dropzone.classList.remove('dragover')));

// Resumable chunked upload from Web UI
async function uploadFileResumable(file, meta) {
  const wrap = document.getElementById('uploadProgressWrap');
  const statusEl = document.getElementById('uploadStatusText');
  const pctEl = document.getElementById('uploadPctText');
  const fillEl = document.getElementById('uploadProgressFill');
  wrap.style.display = 'flex';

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
    fillEl.style.width = `${pct}%`;
  }

  const { job } = await apiFetch(`/api/jobs/upload/${init.uploadId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  wrap.style.display = 'none';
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

function refreshAll() {
  loadCapabilities();
  loadJobs();
}

refreshAll();
setInterval(refreshAll, 5000);
