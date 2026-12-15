import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';

const execFileAsync = promisify(execFile);

const PRIORITY_MAP = {
  low: os.constants.priority.PRIORITY_LOW,
  below_normal: os.constants.priority.PRIORITY_BELOW_NORMAL,
  normal: os.constants.priority.PRIORITY_NORMAL,
};

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.gif']);
const SHEET_RE = /^(?:contact_sheet|sheet)\.(?:jpg|jpeg|png|webp)$/i;
const RM_RETRY_OPTS = { recursive: true, force: true, maxRetries: 4, retryDelay: 120 };

function createDefaultTelemetry(extras = {}) {
  return {
    stage: 'queued',
    renderer: null,
    concurrency: null,
    glBackend: null,
    composition: null,
    frameRange: null,
    bundlePct: null,
    imageFormat: null,
    effectiveCmd: null,
    frameCurrent: null,
    frameTotal: null,
    progressPct: null,
    renderFps: null,
    encodeFps: null,
    encodeSpeed: null,
    bitrate: null,
    quantizer: null,
    codecProfile: null,
    pixFmt: null,
    encodedTime: null,
    encodedSizeKB: null,
    inputSpec: null,
    audioSpec: null,
    encoder: null,
    etaSec: null,
    npmCacheHit: null,
    npmCacheKey: null,
    archiveName: extras.archiveName || null,
    archiveSizeBytes: extras.archiveSizeBytes ?? null,
    queueWaitMs: null,
    prepDurationMs: null,
    renderDurationMs: null,
    totalDurationMs: null,
  };
}

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

function parseFraction(rateStr) {
  if (!rateStr) return null;
  const parts = String(rateStr).split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (den > 0 && Number.isFinite(num)) return +(num / den).toFixed(2);
  }
  const n = Number(rateStr);
  return Number.isFinite(n) && n > 0 ? +n.toFixed(2) : null;
}

async function dirSizeBytesAsync(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  let visitedDirs = 0;
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      try {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          const st = await fs.promises.stat(full);
          total += st.size;
        }
      } catch {
        // ignore transient file errors
      }
    }
    visitedDirs++;
    // Yield periodically so directory walks over large node_modules caches never block HTTP/SSE.
    if (visitedDirs % 40 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return total;
}

export class RenderRunner extends EventEmitter {
  constructor({ dataDir, maxConcurrent = 1, capabilities, capabilitiesReady = null }) {
    super();
    this.dataDir = dataDir;
    this.jobsDir = path.join(dataDir, 'jobs');
    this.npmCacheDir = path.join(dataDir, 'npm-cache');
    this.dbPath = path.join(dataDir, 'jobs.json');
    this.maxConcurrent = maxConcurrent;
    this.capabilities = capabilities;
    this.capabilitiesReady = capabilitiesReady || Promise.resolve(capabilities);
    this.stateVersion = 1;
    this._savePending = false;
    this._saveInFlight = false;

    fs.mkdirSync(this.jobsDir, { recursive: true });
    fs.mkdirSync(this.npmCacheDir, { recursive: true });

    this.jobs = new Map();
    this.queue = [];
    this.activeProcesses = new Map();
    this.runningCount = 0;
    this._telemetryTimers = new Map();
    this._logBuffers = new Map();
    this._logFlushTimers = new Map();
    this.npmCacheStatsPath = path.join(this.dataDir, 'npm-cache-stats.json');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.trashDir = path.join(this.dataDir, '.trash');
    this._npmCacheEntrySizes = new Map();
    this._npmCacheScanPromise = null;
    this._npmCacheGeneration = 0;
    this._npmCacheStats = null;
    this.settings = this._loadSettings();

    this._loadJobs();
    this._loadNpmCacheStatsFast();
    setImmediate(() => {
      this._refreshNpmCacheStatsAsync().catch(() => {});
      this._removePathBackground(this.trashDir);
    });
  }

  setCapabilities(cap) {
    this.capabilities = cap;
    this.capabilitiesReady = Promise.resolve(cap);
  }

  _loadSettings() {
    const defaults = { workerPriority: 'below_normal', reserveCpuCore: false };
    try {
      if (fs.existsSync(this.settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        return {
          workerPriority: PRIORITY_MAP[parsed?.workerPriority] !== undefined ? parsed.workerPriority : 'below_normal',
          reserveCpuCore: Boolean(parsed?.reserveCpuCore),
        };
      }
    } catch {
      // ignore corrupt settings file
    }
    return defaults;
  }

  getSettings() {
    return { ...this.settings };
  }

  async updateSettings(next = {}) {
    if (next.workerPriority && PRIORITY_MAP[next.workerPriority] !== undefined) {
      this.settings.workerPriority = next.workerPriority;
    }
    if (typeof next.reserveCpuCore === 'boolean') {
      this.settings.reserveCpuCore = next.reserveCpuCore;
    }
    try {
      await fs.promises.writeFile(this.settingsPath, JSON.stringify(this.settings, null, 2));
    } catch {
      // ignore optional settings write failure
    }
    // Live-apply updated CPU priority & core affinity to any active worker process trees
    await this.applyGuardToActiveWorkers();
    return this.getSettings();
  }

  _getAffinityMask() {
    const cores = Math.max(1, os.cpus().length);
    if (this.settings.reserveCpuCore && cores >= 4) {
      // Leave 2 logical threads (1 HT physical core on i7-3770) free for VLC/browser/DWM
      return ((1n << BigInt(Math.min(62, cores - 2))) - 1n).toString();
    }
    return ((1n << BigInt(Math.min(62, cores))) - 1n).toString();
  }

  async _applyProcessTreeGuard(rootPid, settings = this.settings) {
    if (!rootPid) return;
    const prio = PRIORITY_MAP[settings.workerPriority] ?? PRIORITY_MAP.below_normal;
    try {
      os.setPriority(rootPid, prio);
    } catch {
      return;
    }
    if (process.platform === 'win32') {
      const mask = this._getAffinityMask();
      try {
        await execFileAsync(
          'powershell',
          [
            '-NoProfile',
            '-Command',
            `$q = New-Object System.Collections.Generic.Queue[int]; $q.Enqueue(${Number(rootPid)}); $all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId; $pids = @(${Number(rootPid)}); while($q.Count -gt 0){ $cur=$q.Dequeue(); foreach($p in $all){ if($p.ParentProcessId -eq $cur){ $pids += $p.ProcessId; $q.Enqueue($p.ProcessId) } } }; foreach($id in $pids){ try{ (Get-Process -Id $id -ErrorAction Stop).ProcessorAffinity = [IntPtr]${mask} }catch{} }; $pids -join ','`,
          ],
          { timeout: 3000, windowsHide: true }
        ).then(({ stdout }) => {
          for (const s of (stdout || '').trim().split(',')) {
            const pid = Number(s);
            if (pid > 0) {
              try { os.setPriority(pid, prio); } catch { /* exited */ }
            }
          }
        });
      } catch {
        // ignore transient process tree query errors
      }
    }
  }

  async applyGuardToActiveWorkers() {
    const tasks = [];
    for (const child of this.activeProcesses.values()) {
      if (child?.pid) tasks.push(this._applyProcessTreeGuard(child.pid, this.settings));
    }
    await Promise.all(tasks);
  }

  _loadJobs() {
    if (!fs.existsSync(this.dbPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.dbPath, 'utf8'));
      for (const job of raw) {
        job.attempts = job.attempts || 0;
        job.maxRetries = job.maxRetries ?? 1;
        job.telemetry = {
          ...createDefaultTelemetry({
            archiveName: job.archivePath ? path.basename(job.archivePath) : null,
          }),
          stage: job.status,
          ...(job.telemetry || {}),
        };
        if (['completed', 'failed', 'cancelled'].includes(job.status) && job.telemetry.stage === 'queued') {
          job.telemetry.stage = job.status;
        }
        if (job.status === 'queued') {
          job.telemetry.stage = 'queued';
          this.queue.push(job.id);
        } else if (job.status === 'rendering' || job.status === 'preparing') {
          if (job.attempts <= job.maxRetries) {
            job.status = 'queued';
            job.telemetry.stage = 'queued';
            job.error = null;
            this.queue.push(job.id);
            this._log(job, '[lan-render] Server restarted; resuming interrupted job...');
          } else {
            job.status = 'failed';
            job.telemetry.stage = 'failed';
            job.error = 'Server restarted while job was active';
            job.finishedAt = new Date().toISOString();
          }
        }
        this.jobs.set(job.id, job);
      }
      this._saveJobs();
      if (this.queue.length > 0) {
        setTimeout(() => this._pump(), 200);
      }
    } catch {
      // Ignore corrupt db on startup
    }
  }

  _saveJobs() {
    this.stateVersion++;
    const list = Array.from(this.jobs.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    const kept = list.slice(0, 200);
    const evicted = list.slice(200);
    for (const oldJob of evicted) {
      if (['queued', 'preparing', 'rendering'].includes(oldJob.status)) continue;
      this.jobs.delete(oldJob.id);
      this._removeJobFiles(oldJob);
    }
    this._latestDbJson = JSON.stringify(kept, null, 2);
    if (!this._saveInFlight) {
      this._drainDbSave();
    } else {
      this._savePending = true;
    }
  }

  _drainDbSave() {
    if (!this._latestDbJson) return;
    this._saveInFlight = true;
    const payload = this._latestDbJson;
    this._savePending = false;
    const tmpPath = `${this.dbPath}.tmp`;
    fs.promises
      .writeFile(tmpPath, payload)
      .then(() => fs.promises.rename(tmpPath, this.dbPath))
      .catch(() => {
        try {
          fs.writeFileSync(this.dbPath, payload);
        } catch {
          // ignore
        }
      })
      .finally(() => {
        this._saveInFlight = false;
        if (this._savePending) {
          this._drainDbSave();
        }
      });
  }

  flushSync() {
    for (const id of this._logBuffers.keys()) {
      this._flushLog(id);
    }
    if (this._latestDbJson) {
      try {
        const tmpPath = `${this.dbPath}.tmp`;
        fs.writeFileSync(tmpPath, this._latestDbJson);
        fs.renameSync(tmpPath, this.dbPath);
      } catch {
        // ignore
      }
    }
  }

  _removePathBackground(targetPath) {
    if (!targetPath || !fs.existsSync(targetPath)) return;
    fs.promises
      .rm(targetPath, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
      .catch((err) => {
        console.warn(`[lan-render] Background cleanup warning (${targetPath}):`, err?.message || err);
      });
  }

  _moveToTrashAndDelete(targetPath) {
    if (!targetPath || !fs.existsSync(targetPath)) return;
    try {
      fs.mkdirSync(this.trashDir, { recursive: true });
      const dest = path.join(
        this.trashDir,
        `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}-${path.basename(targetPath)}`
      );
      fs.renameSync(targetPath, dest);
      setImmediate(() => this._removePathBackground(dest));
    } catch {
      // Fallback to non-blocking background removal if rename fails (e.g. EXDEV or locked handle)
      setImmediate(() => this._removePathBackground(targetPath));
    }
  }

  _removeJobFiles(job) {
    this._flushLog(job.id);
    if (job.jobRoot) {
      this._moveToTrashAndDelete(job.jobRoot);
    }
    if (job.archivePath) {
      const stillReferenced = Array.from(this.jobs.values()).some(
        (other) => other.id !== job.id && other.archivePath === job.archivePath
      );
      if (!stillReferenced) {
        try {
          fs.rmSync(job.archivePath, { force: true, maxRetries: 4, retryDelay: 120 });
        } catch {
          // ignore if missing
        }
      }
    }
  }

  getReferencedArchivePaths() {
    const set = new Set();
    for (const job of this.jobs.values()) {
      if (job.archivePath) set.add(path.resolve(job.archivePath));
    }
    return set;
  }

  _loadNpmCacheStatsFast() {
    try {
      if (fs.existsSync(this.npmCacheStatsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.npmCacheStatsPath, 'utf8'));
        if (parsed && typeof parsed.byEntry === 'object') {
          for (const [key, val] of Object.entries(parsed.byEntry)) {
            if (typeof val === 'number' && Number.isFinite(val)) {
              this._npmCacheEntrySizes.set(key, val);
            }
          }
        }
      }
    } catch {
      // ignore corrupt cache stats file
    }
    return this._computeNpmCacheSummarySync();
  }

  _computeNpmCacheSummarySync() {
    if (!fs.existsSync(this.npmCacheDir)) {
      this._npmCacheStats = { entries: 0, totalBytes: 0, totalMB: 0 };
      return this._npmCacheStats;
    }
    const entries = fs.readdirSync(this.npmCacheDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    let totalBytes = 0;
    const present = new Set();
    for (const e of entries) {
      present.add(e.name);
      totalBytes += this._npmCacheEntrySizes.get(e.name) || 0;
    }
    for (const k of this._npmCacheEntrySizes.keys()) {
      if (!present.has(k)) this._npmCacheEntrySizes.delete(k);
    }
    this._npmCacheStats = {
      entries: entries.length,
      totalBytes,
      totalMB: +(totalBytes / (1024 * 1024)).toFixed(1),
    };
    return this._npmCacheStats;
  }

  _saveNpmCacheStats() {
    try {
      const byEntry = {};
      for (const [k, v] of this._npmCacheEntrySizes.entries()) byEntry[k] = v;
      fs.writeFileSync(this.npmCacheStatsPath, JSON.stringify({ byEntry }, null, 2));
    } catch {
      // ignore disk write issues for optional stats cache
    }
  }

  _refreshNpmCacheStatsAsync(invalidateHash = null) {
    if (invalidateHash) this._npmCacheEntrySizes.delete(invalidateHash);
    if (this._npmCacheScanPromise) return this._npmCacheScanPromise;

    const gen = this._npmCacheGeneration;
    this._npmCacheScanPromise = (async () => {
      if (!fs.existsSync(this.npmCacheDir)) {
        if (gen === this._npmCacheGeneration) {
          this._npmCacheEntrySizes.clear();
          this._npmCacheStats = { entries: 0, totalBytes: 0, totalMB: 0 };
        }
        return this._npmCacheStats;
      }
      const entries = (await fs.promises.readdir(this.npmCacheDir, { withFileTypes: true })).filter((e) =>
        e.isDirectory()
      );
      if (gen !== this._npmCacheGeneration) return this._computeNpmCacheSummarySync();
      const present = new Set(entries.map((e) => e.name));
      for (const k of this._npmCacheEntrySizes.keys()) {
        if (!present.has(k)) this._npmCacheEntrySizes.delete(k);
      }
      let changed = false;
      for (const e of entries) {
        if (gen !== this._npmCacheGeneration) return this._computeNpmCacheSummarySync();
        if (!this._npmCacheEntrySizes.has(e.name)) {
          const bytes = await dirSizeBytesAsync(path.join(this.npmCacheDir, e.name));
          if (gen !== this._npmCacheGeneration) return this._computeNpmCacheSummarySync();
          this._npmCacheEntrySizes.set(e.name, bytes);
          changed = true;
        }
      }
      if (changed && gen === this._npmCacheGeneration) this._saveNpmCacheStats();
      return this._computeNpmCacheSummarySync();
    })().finally(() => {
      this._npmCacheScanPromise = null;
    });

    return this._npmCacheScanPromise;
  }

  getNpmCacheStats() {
    return this._npmCacheStats || this._computeNpmCacheSummarySync();
  }

  resetNpmCache() {
    if (this.runningCount > 0 || this.queue.length > 0) {
      const err = new Error('Cannot reset npm cache while jobs are active or queued.');
      err.statusCode = 409;
      throw err;
    }
    this._npmCacheGeneration++;
    const before = this._computeNpmCacheSummarySync();
    if (fs.existsSync(this.npmCacheDir)) {
      for (const entry of fs.readdirSync(this.npmCacheDir, { withFileTypes: true })) {
        this._moveToTrashAndDelete(path.join(this.npmCacheDir, entry.name));
      }
    }
    this._npmCacheEntrySizes.clear();
    try {
      fs.rmSync(this.npmCacheStatsPath, { force: true });
    } catch {
      // ignore
    }
    return {
      ok: true,
      removedEntries: before.entries,
      freedBytes: before.totalBytes,
      freedMB: before.totalMB,
      npmCache: this._computeNpmCacheSummarySync(),
    };
  }

  createJob({
    name,
    type,
    cmd,
    outputFile,
    env = {},
    inputFiles = [],
    archivePath = null,
    archiveName = null,
    archiveSizeBytes = null,
    maxRetries = 1,
  }) {
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const jobRoot = path.join(this.jobsDir, id);
    const workDir = path.join(jobRoot, 'work');
    const outputDir = path.join(jobRoot, 'output');
    const logPath = path.join(jobRoot, 'render.log');

    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(logPath, '');

    let resolvedSize = archiveSizeBytes;
    if (resolvedSize == null && archivePath && fs.existsSync(archivePath)) {
      try {
        resolvedSize = fs.statSync(archivePath).size;
      } catch {
        resolvedSize = null;
      }
    }

    const job = {
      id,
      name: name || `render-${id}`,
      type: type || 'custom',
      cmd: cmd || '',
      outputFile: outputFile || null,
      env,
      inputFiles,
      archivePath,
      jobRoot,
      workDir,
      outputDir,
      logPath,
      status: 'queued',
      attempts: 0,
      maxRetries: Math.max(0, Number(maxRetries ?? 1)),
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      error: null,
      outputs: [],
      telemetry: createDefaultTelemetry({
        archiveName: archiveName || (archivePath ? path.basename(archivePath) : null),
        archiveSizeBytes: resolvedSize,
      }),
    };

    this.jobs.set(id, job);
    this.queue.push(id);
    this._saveJobs();
    this._log(job, `[lan-render] Job ${id} queued (type=${job.type}, name=${job.name})`);
    this._pump();
    return this.sanitizeJob(job);
  }

  sanitizeJob(job) {
    const safeEnv = {};
    if (job.env && typeof job.env === 'object') {
      for (const [k, v] of Object.entries(job.env)) {
        safeEnv[k] = /(token|secret|password|passwd|auth|key)/i.test(k) ? '***' : v;
      }
    }
    return {
      id: job.id,
      name: job.name,
      type: job.type,
      cmd: job.cmd,
      outputFile: job.outputFile,
      env: safeEnv,
      inputFiles: job.inputFiles || [],
      status: job.status,
      attempts: job.attempts || 0,
      maxRetries: job.maxRetries ?? 1,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      exitCode: job.exitCode,
      error: job.error,
      outputs: job.outputs,
      telemetry: job.telemetry || createDefaultTelemetry(),
    };
  }

  listJobs() {
    return Array.from(this.jobs.values())
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((j) => this.sanitizeJob(j));
  }

  getJob(id) {
    const job = this.jobs.get(id);
    return job ? this.sanitizeJob(job) : null;
  }

  getRawJob(id) {
    return this.jobs.get(id) || null;
  }

  readLogs(id, offset = 0) {
    const job = this.jobs.get(id);
    if (!job) return null;
    this._flushLog(id);
    if (!fs.existsSync(job.logPath)) return null;
    const stat = fs.statSync(job.logPath);
    if (offset >= stat.size) {
      return { text: '', nextOffset: stat.size, status: job.status };
    }
    const fd = fs.openSync(job.logPath, 'r');
    const len = stat.size - offset;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, offset);
    fs.closeSync(fd);
    return { text: buf.toString('utf8'), nextOffset: stat.size, status: job.status };
  }

  _flushLog(jobId) {
    const timer = this._logFlushTimers.get(jobId);
    if (timer) {
      clearTimeout(timer);
      this._logFlushTimers.delete(jobId);
    }
    const buf = this._logBuffers.get(jobId);
    if (!buf) return;
    this._logBuffers.delete(jobId);
    const job = this.jobs.get(jobId);
    if (job && fs.existsSync(path.dirname(job.logPath))) {
      try {
        fs.appendFileSync(job.logPath, buf);
      } catch {
        // ignore if job directory deleted
      }
    }
  }

  _log(job, line) {
    const text = line.endsWith('\n') ? line : `${line}\n`;
    const prev = this._logBuffers.get(job.id) || '';
    this._logBuffers.set(job.id, prev + text);
    if (!this._logFlushTimers.has(job.id)) {
      const t = setTimeout(() => this._flushLog(job.id), 100);
      this._logFlushTimers.set(job.id, t);
    }
    this.emit(`log:${job.id}`, text);
  }

  _emitTelemetry(job, immediate = false) {
    this.stateVersion++;
    const key = job.id;
    if (immediate) {
      const pending = this._telemetryTimers.get(key);
      if (pending) {
        clearTimeout(pending);
        this._telemetryTimers.delete(key);
      }
      this.emit(`telemetry:${key}`, job.telemetry);
      return;
    }
    if (this._telemetryTimers.has(key)) return;
    const t = setTimeout(() => {
      this._telemetryTimers.delete(key);
      if (this.jobs.has(key)) {
        this.emit(`telemetry:${key}`, job.telemetry);
      }
    }, 250);
    this._telemetryTimers.set(key, t);
  }

  _setStage(job, stage) {
    if (!job.telemetry) job.telemetry = createDefaultTelemetry();
    if (job.telemetry.stage !== stage) {
      job.telemetry.stage = stage;
      this._emitTelemetry(job, true);
    }
  }

  _extractCommandHints(job, cmdText) {
    if (!job.telemetry) job.telemetry = createDefaultTelemetry();
    const t = job.telemetry;
    const hints = this.capabilities?.renderHints || {};
    const cmd = String(cmdText || '');
    if (cmd && !t.effectiveCmd) t.effectiveCmd = cmd;

    const concMatch = cmd.match(/--concurrency[=\s]+(\d+)|-threads\s+(\d+)/i);
    if (concMatch) {
      t.concurrency = Number(concMatch[1] || concMatch[2]);
    } else if (t.concurrency == null) {
      t.concurrency = Number(job.env?.LAN_RENDER_CONCURRENCY || hints.recommendedConcurrency || 1);
    }

    const glMatch = cmd.match(/--gl[=\s]+([A-Za-z0-9_-]+)/i);
    if (glMatch) t.glBackend = glMatch[1];
    else if (!t.glBackend) t.glBackend = job.env?.LAN_RENDER_GL || hints.recommendedGl || 'angle';

    const framesMatch = cmd.match(/--frames[=\s]+([\d]+-[\d]+)/i);
    if (framesMatch) t.frameRange = framesMatch[1];

    const crfMatch = cmd.match(/--crf[=\s]+([\d.]+)/i);
    if (crfMatch && !t.quantizer) t.quantizer = `crf ${crfMatch[1]}`;

    const codecMatch = cmd.match(/--codec[=\s]+([A-Za-z0-9_-]+)/i);
    if (codecMatch && !t.encoder) t.encoder = codecMatch[1];

    const fmtMatch = cmd.match(/--image-format[=\s]+([A-Za-z0-9]+)/i);
    const jqMatch = cmd.match(/--jpeg-quality[=\s]+(\d+)/i);
    const isSeq = /--sequence\b/i.test(cmd);
    if (fmtMatch) {
      t.imageFormat = `${fmtMatch[1]}${jqMatch ? ` q${jqMatch[1]}` : ''}${isSeq ? ' seq' : ''}`;
    } else if (isSeq && !t.imageFormat) {
      t.imageFormat = 'sequence';
    }
  }

  _parseTelemetryChunk(job, rawText, renderStartMs, perfState) {
    if (!job.telemetry) job.telemetry = createDefaultTelemetry();
    const t = job.telemetry;
    let changed = false;

    const lines = stripAnsi(rawText).split(/\r?\n|\r/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      const subCmdMatch = line.match(/^Running:\s+(.+)$/i);
      if (subCmdMatch) {
        t.effectiveCmd = subCmdMatch[1].trim();
        this._extractCommandHints(job, t.effectiveCmd);
        changed = true;
      }

      const bundleMatch = line.match(/^Bundling\s+(\d+)%/i);
      if (bundleMatch) {
        t.bundlePct = Math.min(100, Number(bundleMatch[1]));
        if (!t.frameTotal && t.stage !== 'rendering') t.stage = 'bundling';
        changed = true;
      }

      const compMatch = line.match(/^Composition\s+(.+)$/i);
      if (compMatch) {
        t.composition = compMatch[1].trim();
        changed = true;
      }

      const logConcMatch = line.match(/^Concurrency\s+(\d+)x?$/i);
      if (logConcMatch) {
        t.concurrency = Number(logConcMatch[1]);
        changed = true;
      }

      const logCodecMatch = line.match(/^Codec\s+([A-Za-z0-9_-]+)$/i);
      if (logCodecMatch) {
        t.encoder = logCodecMatch[1].trim();
        changed = true;
      }

      const remEtaMatch = line.match(/time remaining:\s*(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?/i);
      if (remEtaMatch && (remEtaMatch[1] || remEtaMatch[2] || remEtaMatch[3])) {
        const hrs = Number(remEtaMatch[1] || 0);
        const mins = Number(remEtaMatch[2] || 0);
        const secs = Number(remEtaMatch[3] || 0);
        t.etaSec = hrs * 3600 + mins * 60 + secs;
        changed = true;
      }

      const renMatch = line.match(/^Renderer:\s*(.+)$/i);
      if (renMatch) {
        t.renderer = renMatch[1].trim();
        changed = true;
      }

      const streamMatch = line.match(/Stream #\d+:\d+(?:\[[^\]]+\])?(?:\([^)]*\))?:\s*Video:.*?(\d{3,5}x\d{3,5}).*?([\d.]+)\s*fps/i);
      if (streamMatch) {
        t.inputSpec = `${streamMatch[1]} @ ${streamMatch[2]} fps`;
        changed = true;
      }

      const audioMatch = line.match(/Stream #\d+:\d+(?:\[[^\]]+\])?(?:\([^)]*\))?:\s*Audio:\s*([^,\s]+).*?(\d+)\s*Hz,\s*([^,\s]+)/i);
      if (audioMatch) {
        const khz = +(Number(audioMatch[2]) / 1000).toFixed(1);
        t.audioSpec = `${audioMatch[1]} ${khz}kHz ${audioMatch[3]}`;
        changed = true;
      }

      const encMatch = line.match(/Lavc[\d.]+\s+(libx264|h264_nvenc|libx265|libvpx(?:-vp9)?|libaom-av1)/i);
      if (encMatch) {
        t.encoder = encMatch[1];
        changed = true;
      }

      const profileMatch = line.match(/profile\s+([A-Za-z0-9 ]+,\s*level\s*[\d.]+),\s*([^,\s]+)/i);
      if (profileMatch) {
        t.codecProfile = profileMatch[1].trim();
        t.pixFmt = profileMatch[2].trim();
        changed = true;
      }

      const crfMatch = line.match(/\bcrf=([\d.]+)/i);
      if (crfMatch) {
        t.quantizer = `crf ${crfMatch[1]}`;
        changed = true;
      }

      // e.g. "frame 59/1424 (4.2%, 4.4 fps, elapsed 13.7s)"
      const frameScriptMatch = line.match(/frame\s+(\d+)\s*\/\s*(\d+)\s*\(\s*([\d.]+)%\s*(?:,\s*([\d.]+)\s*fps)?/i);
      if (frameScriptMatch) {
        const cur = Number(frameScriptMatch[1]);
        const tot = Number(frameScriptMatch[2]);
        t.frameCurrent = cur;
        t.frameTotal = tot;
        t.progressPct = +Math.min(100, Number(frameScriptMatch[3])).toFixed(1);
        if (frameScriptMatch[4]) t.renderFps = Number(frameScriptMatch[4]);
        t.stage = 'rendering';
        changed = true;
      } else {
        // Generic frame progress:
        // "Rendered frame 1 / 1881", "Rendered 120/900", "Encoding video 45/900", "Frame 12 of 900", "120 / 900 frames"
        const genFrameMatch =
          line.match(/^(?:Rendered|Encoding(?:\s+video|\s+frames)?|Rendering|Exported|Capturing)?\s*(?:frame|frames)?\s*#?\s*(\d+)\s*(?:\/|of)\s*(\d+)(?:\s*frames?)?/i);
        if (genFrameMatch) {
          const cur = Number(genFrameMatch[1]);
          const tot = Number(genFrameMatch[2]);
          if (tot > 0 && cur <= tot) {
            t.frameCurrent = cur;
            t.frameTotal = tot;
            t.progressPct = +Math.min(100, (cur / tot) * 100).toFixed(1);
            if (/encoding/i.test(line)) {
              t.stage = 'encoding';
            } else {
              t.stage = 'rendering';
              // Compute moving render FPS when script doesn't print FPS directly
              const now = Date.now();
              if (perfState && cur > 0) {
                if (perfState.lastFrame != null && cur > perfState.lastFrame && now > perfState.lastTs) {
                  const dt = (now - perfState.lastTs) / 1000;
                  if (dt >= 0.25) {
                    t.renderFps = +((cur - perfState.lastFrame) / dt).toFixed(2);
                    perfState.lastFrame = cur;
                    perfState.lastTs = now;
                  }
                } else {
                  if (renderStartMs && now > renderStartMs + 500) {
                    t.renderFps = +(cur / ((now - renderStartMs) / 1000)).toFixed(2);
                  }
                  perfState.lastFrame = cur;
                  perfState.lastTs = now;
                }
              }
            }
            changed = true;
          }
        }
      }

      // Generic percentage: "rendering 32% (11s of 35s)"
      const pctMatch = line.match(/rendering\s+([\d.]+)%\s*(?:\(\s*([\d.]+)s\s+of\s+([\d.]+)s\s*\))?/i);
      if (pctMatch) {
        t.progressPct = +Math.min(100, Number(pctMatch[1])).toFixed(1);
        if (pctMatch[2] && pctMatch[3]) {
          t.etaSec = Math.max(0, Math.round(Number(pctMatch[3]) - Number(pctMatch[2])));
        }
        t.stage = 'rendering';
        changed = true;
      }

      // Muxing / Contact sheet stage detection
      if (/Output #0,\s*mp4,\s*to\s*'.*final/i.test(line)) {
        if (t.frameTotal && t.frameCurrent != null && t.frameCurrent >= t.frameTotal - 2) {
          t.stage = 'muxing';
          changed = true;
        }
      } else if (/Output #0,\s*image2,\s*to\s*'.*(?:contact_sheet|sheet)/i.test(line)) {
        t.stage = 'muxing';
        changed = true;
      }

      // FFmpeg progress line: "frame=  148 fps=4.0 q=23.0 size= 3584KiB time=00:00:04.86 bitrate=6033.0kbits/s speed=0.132x"
      const ffMatch = line.match(
        /frame=\s*(\d+)\s+fps=\s*([\d.]+)\s+q=\s*([-\d.]+).*?(?:L?size=\s*(\d+)\s*KiB).*?time=\s*([0-9:.]+|N\/A)\s+bitrate=\s*([\S]+)\s+speed=\s*([\S]+)/i
      );
      if (ffMatch) {
        const ffFrame = Number(ffMatch[1]);
        const ffFps = Number(ffMatch[2]);
        const ffQ = Number(ffMatch[3]);
        t.encodeFps = Number.isFinite(ffFps) && ffFps > 0 ? ffFps : t.encodeFps;
        if (Number.isFinite(ffQ) && ffQ >= 0 && !t.quantizer) {
          t.quantizer = `q ${ffQ}`;
        }
        t.encodedSizeKB = Number(ffMatch[4]);
        t.encodedTime = ffMatch[5] === 'N/A' ? null : ffMatch[5];
        t.bitrate = ffMatch[6] === 'N/A' ? null : ffMatch[6];
        t.encodeSpeed = ffMatch[7] === 'N/A' ? null : ffMatch[7];
        // Only let FFmpeg frame= drive frameCurrent when no render-script frameTotal is active
        if (!t.frameTotal && ffFrame > 0) {
          t.frameCurrent = ffFrame;
        }
        if (t.stage === 'preparing' || t.stage === 'queued') {
          t.stage = 'encoding';
        }
        changed = true;
      }
    }

    if (changed) {
      if (t.frameTotal && t.frameCurrent !== null && t.frameTotal > t.frameCurrent) {
        const fps = t.renderFps || t.encodeFps || (renderStartMs && t.frameCurrent > 0
          ? t.frameCurrent / Math.max(0.5, (Date.now() - renderStartMs) / 1000)
          : null);
        if (fps && fps > 0) {
          t.etaSec = Math.max(0, Math.round((t.frameTotal - t.frameCurrent) / fps));
        }
      } else if (t.progressPct && t.progressPct > 1 && t.progressPct < 100 && renderStartMs) {
        const elapsedSec = (Date.now() - renderStartMs) / 1000;
        t.etaSec = Math.max(0, Math.round((elapsedSec * (100 - t.progressPct)) / t.progressPct));
      } else if (t.progressPct >= 100) {
        t.etaSec = 0;
      }
      this._emitTelemetry(job, false);
    }
  }

  async _probeOutputMedia(filePath) {
    try {
      const { stdout } = await execFileAsync(
        'ffprobe',
        ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
        { timeout: 6000, windowsHide: true, maxBuffer: 1024 * 1024 }
      );
      const parsed = JSON.parse(stdout || '{}');
      const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
      const format = parsed.format || {};
      const v = streams.find((s) => s.codec_type === 'video');
      const a = streams.find((s) => s.codec_type === 'audio');

      const durationSec = format.duration
        ? +Number(format.duration).toFixed(2)
        : v?.duration
          ? +Number(v.duration).toFixed(2)
          : null;
      const fps = parseFraction(v?.avg_frame_rate) || parseFraction(v?.r_frame_rate);
      const nbFrames = v?.nb_frames ? Number(v.nb_frames) : null;
      const totalFrames = Number.isFinite(nbFrames) && nbFrames > 0
        ? nbFrames
        : durationSec && fps
          ? Math.round(durationSec * fps)
          : null;

      return {
        width: v?.width || null,
        height: v?.height || null,
        fps,
        totalFrames,
        durationSec,
        videoCodec: v?.codec_name || null,
        profile: v?.profile || null,
        pixFmt: v?.pix_fmt || null,
        bitrateKbps: format.bit_rate ? Math.round(Number(format.bit_rate) / 1000) : null,
        audioCodec: a?.codec_name || null,
        audioSampleRate: a?.sample_rate ? Number(a.sample_rate) : null,
        audioChannels: a?.channels || null,
      };
    } catch {
      return null;
    }
  }

  async cancelJob(id) {
    const job = this.jobs.get(id);
    if (!job) return null;

    if (job.status === 'queued') {
      this.queue = this.queue.filter((qid) => qid !== id);
      job.status = 'cancelled';
      job.finishedAt = new Date().toISOString();
      this._setStage(job, 'cancelled');
      this._log(job, '[lan-render] Job cancelled while queued.');
      this._flushLog(id);
      this._saveJobs();
      this.emit(`status:${job.id}`, job.status);
      return this.sanitizeJob(job);
    }

    const child = this.activeProcesses.get(id);
    if (child && child.pid) {
      job.status = 'cancelled';
      this._setStage(job, 'cancelled');
      this._log(job, '[lan-render] Cancelling active render process...');
      await this._killTree(child.pid);
      return this.sanitizeJob(job);
    }
    return this.sanitizeJob(job);
  }

  deleteJob(id) {
    const job = this.jobs.get(id);
    if (!job) return false;
    if (job.status === 'rendering' || job.status === 'preparing') {
      throw new Error('Cannot delete an active job. Cancel it first.');
    }
    this.queue = this.queue.filter((qid) => qid !== id);
    this.jobs.delete(id);
    this._saveJobs();
    this._removeJobFiles(job);
    return true;
  }

  retryJob(id) {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.status === 'rendering' || job.status === 'preparing' || job.status === 'queued') {
      throw new Error('Job is already active or queued.');
    }
    job.status = 'queued';
    job.error = null;
    job.exitCode = null;
    job.finishedAt = null;
    job.outputs = [];
    job.telemetry = createDefaultTelemetry({
      archiveName: job.telemetry?.archiveName || (job.archivePath ? path.basename(job.archivePath) : null),
      archiveSizeBytes: job.telemetry?.archiveSizeBytes ?? null,
    });
    if (fs.existsSync(job.outputDir)) {
      for (const entry of fs.readdirSync(job.outputDir)) {
        fs.rmSync(path.join(job.outputDir, entry), RM_RETRY_OPTS);
      }
    }
    this.queue.push(id);
    this._saveJobs();
    this._log(job, `\n[lan-render] Manual retry requested. Re-queued job ${id}.`);
    this._emitTelemetry(job, true);
    this.emit(`status:${job.id}`, job.status);
    this._pump();
    return this.sanitizeJob(job);
  }

  cleanupJobs(statuses = ['completed', 'failed', 'cancelled']) {
    const set = new Set(statuses);
    let removed = 0;
    for (const [id, job] of this.jobs.entries()) {
      if (set.has(job.status)) {
        this.queue = this.queue.filter((qid) => qid !== id);
        this.jobs.delete(id);
        this._removeJobFiles(job);
        removed++;
      }
    }
    this._saveJobs();
    return removed;
  }

  async _killTree(pid) {
    if (process.platform === 'win32') {
      try {
        await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      } catch {
        // Process may already have exited
      }
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  }

  _pump() {
    while (this.runningCount < this.maxConcurrent && this.queue.length > 0) {
      const nextId = this.queue.shift();
      const job = this.jobs.get(nextId);
      if (!job || job.status !== 'queued') continue;
      this.runningCount++;
      this._runJob(job).finally(() => {
        this.runningCount--;
        this._pump();
      });
    }
  }

  async _extractArchive(job) {
    if (!job.archivePath || !fs.existsSync(job.archivePath)) return;
    this._setStage(job, 'extracting');
    const lower = job.archivePath.toLowerCase();
    this._log(job, `[lan-render] Extracting uploaded archive: ${path.basename(job.archivePath)}`);
    if (lower.endsWith('.zip')) {
      if (process.platform === 'win32') {
        await execFileAsync(
          'powershell',
          [
            '-NoProfile',
            '-Command',
            `Expand-Archive -Path '${job.archivePath.replace(/'/g, "''")}' -DestinationPath '${job.workDir.replace(/'/g, "''")}' -Force`,
          ],
          { windowsHide: true }
        );
      } else {
        await execFileAsync('unzip', ['-o', job.archivePath, '-d', job.workDir]);
      }
    } else {
      await execFileAsync('tar', ['-xf', job.archivePath, '-C', job.workDir], {
        windowsHide: true,
      });
    }
  }

  async _prepareNodeDeps(job) {
    const pkgPath = path.join(job.workDir, 'package.json');
    const nmPath = path.join(job.workDir, 'node_modules');
    if (!fs.existsSync(pkgPath) || fs.existsSync(nmPath)) return;

    const lockPath = path.join(job.workDir, 'package-lock.json');
    const hashInput = fs.existsSync(lockPath)
      ? fs.readFileSync(lockPath)
      : fs.readFileSync(pkgPath);
    const hash = crypto.createHash('sha256').update(hashInput).digest('hex').slice(0, 16);
    const cachedDir = path.join(this.npmCacheDir, hash);
    const cachedNm = path.join(cachedDir, 'node_modules');

    job.telemetry.npmCacheKey = hash;

    if (fs.existsSync(cachedNm)) {
      job.telemetry.npmCacheHit = true;
      this._setStage(job, 'installing');
      this._log(job, `[lan-render] Reusing cached node_modules (${hash})`);
      fs.symlinkSync(cachedNm, nmPath, process.platform === 'win32' ? 'junction' : 'dir');
      this._emitTelemetry(job, true);
      return;
    }

    job.telemetry.npmCacheHit = false;
    this._setStage(job, 'installing');
    this._log(job, `[lan-render] Installing npm dependencies (cache key ${hash})...`);
    const exitCode = await this._spawnAndStream(job, 'npm install --no-audit --no-fund', [], job.workDir, {}, true);
    if (exitCode !== 0) {
      if (fs.existsSync(nmPath)) {
        fs.rmSync(nmPath, RM_RETRY_OPTS);
      }
      throw new Error(`npm install failed with exit code ${exitCode}`);
    }

    if (fs.existsSync(nmPath)) {
      fs.mkdirSync(cachedDir, { recursive: true });
      fs.renameSync(nmPath, cachedNm);
      fs.symlinkSync(cachedNm, nmPath, process.platform === 'win32' ? 'junction' : 'dir');
      this._log(job, `[lan-render] Cached node_modules under ${hash}`);
      this._refreshNpmCacheStatsAsync(hash).catch(() => {});
    }
  }

  _buildCommand(job) {
    let cmd = job.cmd.trim();
    const hints = this.capabilities?.renderHints || {};
    const hasNvenc = Boolean(this.capabilities?.tools?.ffmpeg?.nvenc);

    if (job.type === 'ffmpeg') {
      const outName = job.outputFile || 'output.mp4';
      const outPath = path.join(job.outputDir, path.basename(outName));
      let replaced = cmd.replace(/\{out\}/g, `"${outPath}"`);
      job.inputFiles.forEach((f, idx) => {
        const inPath = path.join(job.workDir, f);
        replaced = replaced.replace(new RegExp(`\\{in${idx}\\}`, 'g'), `"${inPath}"`);
      });
      if (!hasNvenc && /\bh264_nvenc\b/i.test(replaced)) {
        replaced = replaced.replace(/\bh264_nvenc\b/gi, 'libx264');
        this._log(job, '[lan-render] GT 710 / no-NVENC mode: swapped h264_nvenc -> libx264');
      }
      if (!/^ffmpeg\b/i.test(replaced)) {
        replaced = `ffmpeg -y ${replaced}`;
      }
      if (!replaced.includes(outPath)) {
        replaced = `${replaced} "${outPath}"`;
      }
      if (this.settings.workerPriority === 'low' && !/\s-threads\s+\d+/i.test(replaced)) {
        const ecoThreads = Math.max(2, Math.floor(os.cpus().length / 2));
        const outIdx = replaced.lastIndexOf(`"${outPath}"`);
        if (outIdx > 0) {
          replaced = `${replaced.slice(0, outIdx)}-threads ${ecoThreads} ${replaced.slice(outIdx)}`;
        }
      }
      this._extractCommandHints(job, replaced);
      return replaced;
    }

    if (job.type === 'remotion') {
      const gl = hints.recommendedGl || 'angle';
      const conc = hints.recommendedConcurrency || 1;
      if (!cmd) {
        const outPath = path.join(job.outputDir, job.outputFile || 'out.mp4');
        cmd = `npx remotion render --gl=${gl} --concurrency=${conc} --codec=h264 "${outPath}"`;
      } else {
        if (!/--gl[=\s]/.test(cmd)) cmd += ` --gl=${gl}`;
        if (!/--concurrency[=\s]/.test(cmd)) cmd += ` --concurrency=${conc}`;
      }
      this._extractCommandHints(job, cmd);
      return cmd;
    }

    if (!cmd) {
      if (fs.existsSync(path.join(job.workDir, 'render.mjs'))) {
        cmd = 'node render.mjs';
      } else if (fs.existsSync(path.join(job.workDir, 'render.js'))) {
        cmd = 'node render.js';
      } else {
        throw new Error('No render command specified and no render.mjs/render.js found.');
      }
    }
    if (!hasNvenc && /\bh264_nvenc\b/i.test(cmd)) {
      cmd = cmd.replace(/\bh264_nvenc\b/gi, 'libx264');
      this._log(job, '[lan-render] GT 710 / no-NVENC mode: swapped h264_nvenc -> libx264');
    }
    this._extractCommandHints(job, cmd);
    return cmd;
  }

  _spawnAndStream(job, command, args, cwd, extraEnv = {}, useShell = false, renderStartMs = null) {
    const hints = this.capabilities?.renderHints || {};
    const hasNvenc = Boolean(this.capabilities?.tools?.ffmpeg?.nvenc);
    const glBackend = hints.recommendedGl || 'angle';
    const chromiumFlags = (hints.chromiumFlags || []).join(' ');
    const perfState = { lastFrame: null, lastTs: Date.now() };
    const ecoEnv = this.settings.workerPriority === 'low' ? { UV_THREADPOOL_SIZE: '2' } : {};

    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd,
        shell: useShell,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: {
          ...process.env,
          ...ecoEnv,
          ...extraEnv,
          LAN_RENDER_WORKER: '1',
          LAN_RENDER_OUTPUT_DIR: job.outputDir,
          LAN_RENDER_ENCODER: hints.recommendedEncoder || 'libx264',
          LAN_RENDER_NVENC: hasNvenc ? '1' : '0',
          LAN_RENDER_GL: glBackend,
          LAN_RENDER_CONCURRENCY: String(hints.recommendedConcurrency || 1),
          CHROMIUM_FLAGS: process.env.CHROMIUM_FLAGS || chromiumFlags,
        },
      });
      this.activeProcesses.set(job.id, child);
      const guardTimers = [];
      if (child.pid) {
        const prio = PRIORITY_MAP[this.settings.workerPriority] ?? PRIORITY_MAP.below_normal;
        try {
          os.setPriority(child.pid, prio);
        } catch {
          // ignore if exited immediately
        }
        if (process.platform === 'win32') {
          for (const delay of [1200, 3500]) {
            const t = setTimeout(() => {
              if (this.activeProcesses.get(job.id) === child) {
                this._applyProcessTreeGuard(child.pid, this.settings).catch(() => {});
              }
            }, delay);
            t.unref?.();
            guardTimers.push(t);
          }
        }
      }

      const handleChunk = (d) => {
        const text = d.toString('utf8');
        this._log(job, text);
        this._parseTelemetryChunk(job, text, renderStartMs, perfState);
      };

      child.stdout?.on('data', handleChunk);
      child.stderr?.on('data', handleChunk);
      child.on('error', (err) => {
        guardTimers.forEach(clearTimeout);
        this.activeProcesses.delete(job.id);
        reject(err);
      });
      child.on('close', (code) => {
        guardTimers.forEach(clearTimeout);
        this.activeProcesses.delete(job.id);
        resolve(code ?? 1);
      });
    });
  }

  async _collectOutputs(job, startTimeMs) {
    const copiedSources = new Set();
    const resolvedWorkRoot = path.resolve(job.workDir);

    // 1. Copy specified outputFile in workDir -> outputDir (always overwrite on retry)
    if (job.outputFile) {
      const candidate = path.resolve(job.workDir, job.outputFile);
      const insideWork = candidate === resolvedWorkRoot || candidate.startsWith(resolvedWorkRoot + path.sep);
      if (insideWork && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const dest = path.join(job.outputDir, path.basename(candidate));
        if (path.resolve(candidate) !== path.resolve(dest)) {
          await fs.promises.copyFile(candidate, dest);
          copiedSources.add(path.resolve(candidate));
        }
      }
    }

    // 2. Scan workDir for newly created video files & QA contact sheets
    const workFiles = [];
    const scanWork = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) scanWork(full);
        else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          const stat = fs.statSync(full);
          if ((VIDEO_EXTS.has(ext) || SHEET_RE.test(entry.name)) && stat.mtimeMs >= startTimeMs - 2000 && stat.size > 0) {
            workFiles.push({ full, name: entry.name, size: stat.size });
          }
        }
      }
    };
    scanWork(job.workDir);

    await Promise.all(
      workFiles
        .filter((v) => !copiedSources.has(path.resolve(v.full)))
        .map((v) => fs.promises.copyFile(v.full, path.join(job.outputDir, v.name)))
    );

    // 3. Probe all outputs in outputDir with ffprobe in parallel
    let finalOutputs = [];
    if (fs.existsSync(job.outputDir)) {
      const entries = (await fs.promises.readdir(job.outputDir, { withFileTypes: true })).filter((e) => e.isFile());
      finalOutputs = await Promise.all(
        entries.map(async (entry) => {
          const fullPath = path.join(job.outputDir, entry.name);
          const stat = await fs.promises.stat(fullPath);
          const ext = path.extname(entry.name).toLowerCase();
          const media = VIDEO_EXTS.has(ext) ? await this._probeOutputMedia(fullPath) : null;
          return {
            name: entry.name,
            size: stat.size,
            url: `/api/jobs/${job.id}/files/${encodeURIComponent(entry.name)}`,
            media,
          };
        })
      );
    }
    return finalOutputs;
  }

  async _runJob(job) {
    if (this.capabilitiesReady) {
      try {
        await this.capabilitiesReady;
      } catch {
        // continue with baseline capabilities if probe failed
      }
    }
    const startTimeMs = Date.now();
    job.attempts = (job.attempts || 0) + 1;
    job.startedAt = job.startedAt || new Date().toISOString();
    job.status = 'preparing';
    if (!job.telemetry) job.telemetry = createDefaultTelemetry();
    job.telemetry.queueWaitMs = Math.max(0, new Date(job.startedAt).getTime() - new Date(job.createdAt).getTime());
    this._setStage(job, 'preparing');
    this._saveJobs();
    this.emit(`status:${job.id}`, job.status);

    let shouldRetry = false;
    try {
      await this._extractArchive(job);
      if (job.status === 'cancelled') return;

      await this._prepareNodeDeps(job);
      if (job.status === 'cancelled') return;

      const prepDoneMs = Date.now();
      job.telemetry.prepDurationMs = prepDoneMs - startTimeMs;

      const commandLine = this._buildCommand(job);
      job.status = 'rendering';
      this._setStage(job, job.type === 'ffmpeg' ? 'encoding' : 'rendering');
      this._saveJobs();
      this.emit(`status:${job.id}`, job.status);

      this._log(job, `[lan-render] Attempt ${job.attempts}/${1 + (job.maxRetries ?? 1)} — Executing: ${commandLine}`);
      const renderStartMs = Date.now();
      const exitCode = await this._spawnAndStream(job, commandLine, [], job.workDir, job.env, true, renderStartMs);
      job.exitCode = exitCode;
      job.telemetry.renderDurationMs = Date.now() - renderStartMs;

      if (job.status === 'cancelled') {
        job.finishedAt = new Date().toISOString();
        job.telemetry.totalDurationMs = Date.now() - startTimeMs;
        this._setStage(job, 'cancelled');
        this._log(job, '[lan-render] Job cancelled.');
      } else if (exitCode === 0) {
        this._setStage(job, 'probing');
        job.outputs = await this._collectOutputs(job, startTimeMs);
        job.status = 'completed';
        job.error = null;
        job.finishedAt = new Date().toISOString();
        job.telemetry.progressPct = 100;
        job.telemetry.etaSec = 0;
        job.telemetry.totalDurationMs = Date.now() - startTimeMs;
        const primaryOutput = job.outputs.find((o) => o.media?.width) || job.outputs[0];
        const primaryMedia = primaryOutput?.media;
        if (primaryMedia?.totalFrames) {
          if (!job.telemetry.frameTotal) job.telemetry.frameTotal = primaryMedia.totalFrames;
          job.telemetry.frameCurrent = job.telemetry.frameTotal;
        }
        if (primaryMedia?.width && primaryMedia?.height && !job.telemetry.inputSpec) {
          job.telemetry.inputSpec = `${primaryMedia.width}x${primaryMedia.height} @ ${primaryMedia.fps || '?'} fps`;
        }
        if (primaryMedia?.videoCodec && !job.telemetry.encoder) {
          job.telemetry.encoder = primaryMedia.videoCodec;
        }
        if (primaryMedia?.audioCodec && !job.telemetry.audioSpec) {
          const khz = primaryMedia.audioSampleRate ? ` ${(primaryMedia.audioSampleRate / 1000).toFixed(1)}kHz` : '';
          job.telemetry.audioSpec = `${primaryMedia.audioCodec}${khz}`;
        }
        this._setStage(job, 'completed');
        this._log(
          job,
          `[lan-render] Completed in ${((Date.now() - startTimeMs) / 1000).toFixed(1)}s. Outputs: ${
            job.outputs.map((o) => o.name).join(', ') || 'none'
          }`
        );
      } else {
        throw new Error(`Render command exited with code ${exitCode}`);
      }
    } catch (err) {
      if (job.status !== 'cancelled') {
        const msg = err.message || String(err);
        if (job.attempts <= (job.maxRetries ?? 1)) {
          shouldRetry = true;
          const delayMs = 2000 * job.attempts;
          job.status = 'queued';
          job.error = `Attempt ${job.attempts} failed (${msg}); retrying in ${delayMs / 1000}s...`;
          this._setStage(job, 'queued');
          this._log(job, `[lan-render] ${job.error}`);
          this._saveJobs();
          this.emit(`status:${job.id}`, job.status);
          setTimeout(() => {
            if (this.jobs.get(job.id) === job && job.status === 'queued') {
              this.queue.unshift(job.id);
              this._pump();
            }
          }, delayMs);
          return;
        }
        job.status = 'failed';
        job.error = msg;
        job.finishedAt = new Date().toISOString();
        job.telemetry.totalDurationMs = Date.now() - startTimeMs;
        this._setStage(job, 'failed');
        this._log(job, `[lan-render] FAILED: ${job.error}`);
      }
    }

    if (!shouldRetry) {
      this._flushLog(job.id);
      this._saveJobs();
      this._emitTelemetry(job, true);
      this.emit(`status:${job.id}`, job.status);
    }
  }
}
