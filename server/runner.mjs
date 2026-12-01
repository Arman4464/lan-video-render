import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';

const execFileAsync = promisify(execFile);

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.gif']);

export class RenderRunner extends EventEmitter {
  constructor({ dataDir, maxConcurrent = 1, capabilities }) {
    super();
    this.dataDir = dataDir;
    this.jobsDir = path.join(dataDir, 'jobs');
    this.npmCacheDir = path.join(dataDir, 'npm-cache');
    this.dbPath = path.join(dataDir, 'jobs.json');
    this.maxConcurrent = maxConcurrent;
    this.capabilities = capabilities;

    fs.mkdirSync(this.jobsDir, { recursive: true });
    fs.mkdirSync(this.npmCacheDir, { recursive: true });

    this.jobs = new Map();
    this.queue = [];
    this.activeProcesses = new Map();
    this.runningCount = 0;

    this._loadJobs();
  }

  _loadJobs() {
    if (!fs.existsSync(this.dbPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.dbPath, 'utf8'));
      for (const job of raw) {
        job.attempts = job.attempts || 0;
        job.maxRetries = job.maxRetries ?? 1;
        if (job.status === 'queued') {
          this.queue.push(job.id);
        } else if (job.status === 'rendering' || job.status === 'preparing') {
          if (job.attempts <= job.maxRetries) {
            job.status = 'queued';
            job.error = null;
            this.queue.push(job.id);
            this._log(job, '[lan-render] Server restarted; resuming interrupted job...');
          } else {
            job.status = 'failed';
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
    const list = Array.from(this.jobs.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    fs.writeFileSync(this.dbPath, JSON.stringify(list.slice(0, 200), null, 2));
  }

  createJob({ name, type, cmd, outputFile, env = {}, inputFiles = [], archivePath = null, maxRetries = 1 }) {
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const jobRoot = path.join(this.jobsDir, id);
    const workDir = path.join(jobRoot, 'work');
    const outputDir = path.join(jobRoot, 'output');
    const logPath = path.join(jobRoot, 'render.log');

    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(logPath, '');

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
    };

    this.jobs.set(id, job);
    this.queue.push(id);
    this._saveJobs();
    this._log(job, `[lan-render] Job ${id} queued (type=${job.type}, name=${job.name})`);
    this._pump();
    return this.sanitizeJob(job);
  }

  sanitizeJob(job) {
    return {
      id: job.id,
      name: job.name,
      type: job.type,
      cmd: job.cmd,
      outputFile: job.outputFile,
      status: job.status,
      attempts: job.attempts || 0,
      maxRetries: job.maxRetries ?? 1,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      exitCode: job.exitCode,
      error: job.error,
      outputs: job.outputs,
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
    if (!job || !fs.existsSync(job.logPath)) return null;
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

  _log(job, line) {
    const text = line.endsWith('\n') ? line : `${line}\n`;
    fs.appendFileSync(job.logPath, text);
    this.emit(`log:${job.id}`, text);
  }

  async cancelJob(id) {
    const job = this.jobs.get(id);
    if (!job) return null;

    if (job.status === 'queued') {
      this.queue = this.queue.filter((qid) => qid !== id);
      job.status = 'cancelled';
      job.finishedAt = new Date().toISOString();
      this._log(job, '[lan-render] Job cancelled while queued.');
      this._saveJobs();
      this.emit(`status:${job.id}`, job.status);
      return this.sanitizeJob(job);
    }

    const child = this.activeProcesses.get(id);
    if (child && child.pid) {
      job.status = 'cancelled';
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
    fs.rmSync(job.jobRoot, { recursive: true, force: true });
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
    this.queue.push(id);
    this._saveJobs();
    this._log(job, `\n[lan-render] Manual retry requested. Re-queued job ${id}.`);
    this.emit(`status:${job.id}`, job.status);
    this._pump();
    return this.sanitizeJob(job);
  }

  cleanupJobs(statuses = ['completed', 'failed', 'cancelled']) {
    const set = new Set(statuses);
    let removed = 0;
    for (const [id, job] of this.jobs.entries()) {
      if (set.has(job.status)) {
        this.jobs.delete(id);
        fs.rmSync(job.jobRoot, { recursive: true, force: true });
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

    if (fs.existsSync(cachedNm)) {
      this._log(job, `[lan-render] Reusing cached node_modules (${hash})`);
      fs.symlinkSync(cachedNm, nmPath, process.platform === 'win32' ? 'junction' : 'dir');
      return;
    }

    this._log(job, `[lan-render] Installing npm dependencies (cache key ${hash})...`);
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const exitCode = await this._spawnAndStream(job, npmCmd, ['install', '--no-audit', '--no-fund'], job.workDir);
    if (exitCode !== 0) {
      throw new Error(`npm install failed with exit code ${exitCode}`);
    }

    if (fs.existsSync(nmPath)) {
      fs.mkdirSync(cachedDir, { recursive: true });
      fs.renameSync(nmPath, cachedNm);
      fs.symlinkSync(cachedNm, nmPath, process.platform === 'win32' ? 'junction' : 'dir');
      this._log(job, `[lan-render] Cached node_modules under ${hash}`);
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
    return cmd;
  }

  _spawnAndStream(job, command, args, cwd, extraEnv = {}, useShell = false) {
    const hints = this.capabilities?.renderHints || {};
    const hasNvenc = Boolean(this.capabilities?.tools?.ffmpeg?.nvenc);
    const chromiumFlags = (hints.chromiumFlags || []).join(' ');

    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd,
        shell: useShell,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: {
          ...process.env,
          ...extraEnv,
          LAN_RENDER_WORKER: '1',
          LAN_RENDER_OUTPUT_DIR: job.outputDir,
          LAN_RENDER_ENCODER: hints.recommendedEncoder || 'libx264',
          LAN_RENDER_NVENC: hasNvenc ? '1' : '0',
          LAN_RENDER_GL: hints.recommendedGl || 'angle',
          LAN_RENDER_CONCURRENCY: String(hints.recommendedConcurrency || 1),
          CHROMIUM_FLAGS: process.env.CHROMIUM_FLAGS || chromiumFlags,
        },
      });
      this.activeProcesses.set(job.id, child);

      child.stdout?.on('data', (d) => this._log(job, d.toString('utf8')));
      child.stderr?.on('data', (d) => this._log(job, d.toString('utf8')));
      child.on('error', (err) => {
        this.activeProcesses.delete(job.id);
        reject(err);
      });
      child.on('close', (code) => {
        this.activeProcesses.delete(job.id);
        resolve(code ?? 1);
      });
    });
  }

  _collectOutputs(job, startTimeMs) {
    const found = [];

    const walk = (dir, allowAll) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, allowAll);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          const stat = fs.statSync(full);
          if (allowAll || (VIDEO_EXTS.has(ext) && stat.mtimeMs >= startTimeMs - 2000)) {
            found.push({ full, name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
          }
        }
      }
    };

    // 1. Files already written to outputDir
    walk(job.outputDir, true);

    // 2. If user specified outputFile in workDir, copy it to outputDir
    if (job.outputFile) {
      const candidate = path.resolve(job.workDir, job.outputFile);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const dest = path.join(job.outputDir, path.basename(candidate));
        if (path.resolve(candidate) !== path.resolve(dest)) {
          fs.copyFileSync(candidate, dest);
        }
      }
    }

    // 3. Scan workDir for newly created video files
    const workVideos = [];
    const scanWork = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) scanWork(full);
        else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          const stat = fs.statSync(full);
          if (VIDEO_EXTS.has(ext) && stat.mtimeMs >= startTimeMs - 2000 && stat.size > 0) {
            workVideos.push({ full, name: entry.name, size: stat.size });
          }
        }
      }
    };
    scanWork(job.workDir);

    for (const v of workVideos) {
      const dest = path.join(job.outputDir, v.name);
      if (!fs.existsSync(dest)) {
        fs.copyFileSync(v.full, dest);
      }
    }

    // Final list from outputDir
    const finalOutputs = [];
    if (fs.existsSync(job.outputDir)) {
      for (const entry of fs.readdirSync(job.outputDir, { withFileTypes: true })) {
        if (entry.isFile()) {
          const stat = fs.statSync(path.join(job.outputDir, entry.name));
          finalOutputs.push({
            name: entry.name,
            size: stat.size,
            url: `/api/jobs/${job.id}/files/${encodeURIComponent(entry.name)}`,
          });
        }
      }
    }
    return finalOutputs;
  }

  async _runJob(job) {
    const startTimeMs = Date.now();
    job.attempts = (job.attempts || 0) + 1;
    job.startedAt = job.startedAt || new Date().toISOString();
    job.status = 'preparing';
    this._saveJobs();
    this.emit(`status:${job.id}`, job.status);

    let shouldRetry = false;
    try {
      await this._extractArchive(job);
      if (job.status === 'cancelled') return;

      await this._prepareNodeDeps(job);
      if (job.status === 'cancelled') return;

      const commandLine = this._buildCommand(job);
      job.status = 'rendering';
      this._saveJobs();
      this.emit(`status:${job.id}`, job.status);

      this._log(job, `[lan-render] Attempt ${job.attempts}/${1 + (job.maxRetries ?? 1)} — Executing: ${commandLine}`);
      const exitCode = await this._spawnAndStream(job, commandLine, [], job.workDir, job.env, true);
      job.exitCode = exitCode;

      if (job.status === 'cancelled') {
        job.finishedAt = new Date().toISOString();
        this._log(job, '[lan-render] Job cancelled.');
      } else if (exitCode === 0) {
        job.outputs = this._collectOutputs(job, startTimeMs);
        job.status = 'completed';
        job.error = null;
        job.finishedAt = new Date().toISOString();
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
          this._log(job, `[lan-render] ${job.error}`);
          this._saveJobs();
          this.emit(`status:${job.id}`, job.status);
          setTimeout(() => {
            if (job.status === 'queued') {
              this.queue.unshift(job.id);
              this._pump();
            }
          }, delayMs);
          return;
        }
        job.status = 'failed';
        job.error = msg;
        job.finishedAt = new Date().toISOString();
        this._log(job, `[lan-render] FAILED: ${job.error}`);
      }
    }

    if (!shouldRetry) {
      this._saveJobs();
      this.emit(`status:${job.id}`, job.status);
    }
  }
}
