#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const CONFIG_PATH = path.join(os.homedir(), '.lan-render.json');
const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB chunks for resumable uploads

function loadConfig() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch {
      fileCfg = {};
    }
  }
  return {
    url: (process.env.LAN_RENDER_URL || fileCfg.url || 'http://127.0.0.1:8787').replace(/\/+$/, ''),
    token: process.env.LAN_RENDER_TOKEN || fileCfg.token || '',
  };
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const k = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          if (flags[k] !== undefined) {
            flags[k] = Array.isArray(flags[k]) ? [...flags[k], next] : [flags[k], next];
          } else {
            flags[k] = next;
          }
          i++;
        } else {
          flags[k] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { command: positionals[0] || 'help', args: positionals.slice(1), flags };
}

function makeHeaders(cfg, extra = {}) {
  const h = { ...extra };
  if (cfg.token) h.Authorization = `Bearer ${cfg.token}`;
  return h;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchWithRetry(url, opts = {}, maxRetries = 4) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, opts);
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        throw new Error(`Transient HTTP ${res.status}`);
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt === maxRetries) break;
      const backoff = Math.min(8000, 500 * Math.pow(2, attempt)) + Math.floor(Math.random() * 250);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

async function apiJson(cfg, pathname, opts = {}) {
  const res = await fetchWithRetry(`${cfg.url}${pathname}`, {
    ...opts,
    headers: makeHeaders(cfg, opts.headers || {}),
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}: ${text}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function downloadJobOutput(cfg, jobId, outPath) {
  const headRes = await fetchWithRetry(`${cfg.url}/api/jobs/${encodeURIComponent(jobId)}/download`, {
    method: 'HEAD',
    headers: makeHeaders(cfg),
  }).catch(() => null);

  let remoteName = `${jobId}.mp4`;
  if (headRes?.ok) {
    const cd = headRes.headers.get('content-disposition') || '';
    const m = cd.match(/filename="([^"]+)"/);
    if (m) remoteName = m[1];
  }

  let finalPath = path.resolve(outPath || remoteName);
  if (fs.existsSync(finalPath) && fs.statSync(finalPath).isDirectory()) {
    finalPath = path.join(finalPath, remoteName);
  }
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  const partPath = `${finalPath}.part`;

  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    const headers = makeHeaders(cfg, existing > 0 ? { Range: `bytes=${existing}-` } : {});
    try {
      const res = await fetch(`${cfg.url}/api/jobs/${encodeURIComponent(jobId)}/download`, { headers });
      if (res.status === 416) {
        // Already complete
        break;
      }
      if (!res.ok) {
        throw new Error(`Download failed: HTTP ${res.status} ${res.statusText}`);
      }
      const cd = res.headers.get('content-disposition') || '';
      const m = cd.match(/filename="([^"]+)"/);
      if (m && outPath && fs.existsSync(outPath) && fs.statSync(outPath).isDirectory()) {
        finalPath = path.join(path.resolve(outPath), m[1]);
      }

      const append = res.status === 206 && existing > 0;
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' }));
      break;
    } catch (err) {
      if (attempt === 4) throw err;
      await sleep(800 * (attempt + 1));
    }
  }

  fs.renameSync(partPath, finalPath);
  return finalPath;
}

async function watchJob(cfg, jobId, quiet = false) {
  let offset = 0;
  while (true) {
    const data = await apiJson(cfg, `/api/jobs/${encodeURIComponent(jobId)}/logs?offset=${offset}`);
    if (data.text && !quiet) {
      process.stdout.write(data.text);
    }
    offset = data.nextOffset;
    if (['completed', 'failed', 'cancelled'].includes(data.status)) {
      const { job } = await apiJson(cfg, `/api/jobs/${encodeURIComponent(jobId)}`);
      return job;
    }
    await sleep(700);
  }
}

function packDirectory(dirPath, includeNodeModules = false) {
  const absDir = path.resolve(dirPath);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`Directory not found: ${absDir}`);
  }
  const tmpTar = path.join(os.tmpdir(), `lan-render-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.tar.gz`);
  const excludes = ['.git', '.cache', 'dist'];
  if (!includeNodeModules) excludes.push('node_modules');

  const tarArgs = ['-czf', tmpTar];
  for (const ex of excludes) {
    tarArgs.push('--exclude', ex);
  }
  tarArgs.push('-C', absDir, '.');

  execFileSync('tar', tarArgs, { stdio: 'inherit', windowsHide: true });
  return tmpTar;
}

function computeUploadKey(filePath, meta) {
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, 'r');
  const sampleLen = Math.min(65536, stat.size);
  const buf = Buffer.alloc(sampleLen);
  if (sampleLen > 0) fs.readSync(fd, buf, 0, sampleLen, 0);
  fs.closeSync(fd);
  return crypto
    .createHash('sha256')
    .update(`${meta.filename}|${stat.size}|${meta.cmd || ''}`)
    .update(buf)
    .digest('hex')
    .slice(0, 24);
}

async function uploadArchiveAndCreateJob(cfg, filePath, meta, quiet = false) {
  const stat = fs.statSync(filePath);
  const totalBytes = stat.size;
  const uploadKey = computeUploadKey(filePath, meta);

  const init = await apiJson(cfg, '/api/jobs/upload/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uploadKey,
      filename: meta.filename,
      totalBytes,
      meta,
    }),
  });

  const { uploadId } = init;
  let offset = init.receivedBytes || 0;
  if (offset > 0 && !quiet) {
    console.log(`Resuming upload from ${(offset / (1024 * 1024)).toFixed(2)} MB...`);
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    while (offset < totalBytes) {
      const len = Math.min(CHUNK_SIZE, totalBytes - offset);
      const chunk = Buffer.alloc(len);
      fs.readSync(fd, chunk, 0, len, offset);

      let uploaded = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const res = await fetch(`${cfg.url}/api/jobs/upload/${uploadId}`, {
            method: 'PUT',
            headers: makeHeaders(cfg, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(len),
              'X-Offset': String(offset),
            }),
            body: chunk,
          });
          if (res.status === 409) {
            const info = await res.json();
            offset = info.receivedBytes;
            uploaded = true;
            break;
          }
          if (!res.ok) throw new Error(`Chunk upload HTTP ${res.status}`);
          const info = await res.json();
          offset = info.receivedBytes;
          uploaded = true;
          break;
        } catch (err) {
          if (attempt === 4) throw err;
          await sleep(600 * (attempt + 1));
          const st = await apiJson(cfg, `/api/jobs/upload/${uploadId}`).catch(() => null);
          if (st && st.receivedBytes > offset) {
            offset = st.receivedBytes;
            uploaded = true;
            break;
          }
        }
      }
      if (!uploaded) throw new Error('Chunk upload failed');
    }
  } finally {
    fs.closeSync(fd);
  }

  const { job } = await apiJson(cfg, `/api/jobs/upload/${uploadId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  return job;
}

function printHelp() {
  console.log(`lan-render - Resumable CLI for LAN Distributed Video Render Server

Usage:
  lan-render config --url <http://ip:8787> [--token <secret>]
  lan-render status [--json]
  lan-render submit --dir <projectDir> [--type node|remotion|ffmpeg|custom] [--cmd "<cmd>"] [--out <local.mp4>] [--output-file <remoteOut>] [--name <name>] [--retries <n>] [--include-node-modules] [--no-watch] [--json]
  lan-render ffmpeg --in <file1> [--in <file2>] --args "<ffmpeg args using {in0} {out}>" --out <local.mp4> [--retries <n>] [--json]
  lan-render retry <jobId> [--out <local.mp4>] [--no-watch] [--json]
  lan-render jobs [--json]
  lan-render logs <jobId> [--follow]
  lan-render download <jobId> [--out <local.mp4>]
  lan-render cancel <jobId>
  lan-render cleanup [--json]
`);
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  if (flags.url) cfg.url = String(flags.url).replace(/\/+$/, '');
  if (flags.token) cfg.token = String(flags.token);
  const asJson = Boolean(flags.json);

  if (command === 'help' || command === '--help' || flags.help) {
    printHelp();
    return;
  }

  if (command === 'config') {
    const existing = loadConfig();
    const updated = {
      url: flags.url ? String(flags.url).replace(/\/+$/, '') : existing.url,
      token: flags.token !== undefined ? String(flags.token) : existing.token,
    };
    saveConfig(updated);
    if (asJson) console.log(JSON.stringify({ ok: true, configPath: CONFIG_PATH, config: updated }));
    else console.log(`Saved config to ${CONFIG_PATH}: url=${updated.url}`);
    return;
  }

  if (command === 'status' || command === 'ping') {
    const cap = await apiJson(cfg, '/api/capabilities');
    if (asJson) {
      console.log(JSON.stringify({ ok: true, url: cfg.url, ...cap }, null, 2));
    } else {
      console.log(`Server: ${cfg.url} (${cap.hostname})`);
      console.log(`CPU:    ${cap.cpu.model} (${cap.cpu.cores} cores)`);
      console.log(`RAM:    ${cap.memory.freeGB} / ${cap.memory.totalGB} GB free`);
      console.log(`GPU:    ${cap.gpus.map((g) => g.name).join(', ') || 'None'}`);
      console.log(`Encode: ${cap.renderHints.recommendedEncoder} (NVENC: ${cap.tools.ffmpeg.nvenc ? 'Yes' : 'No'})`);
      console.log(`Queue:  ${cap.queue.active}/${cap.queue.maxConcurrent} active, ${cap.queue.queued} queued`);
      for (const n of cap.renderHints.notes || []) console.log(`Note:   ${n}`);
    }
    return;
  }

  if (command === 'jobs') {
    const { jobs } = await apiJson(cfg, '/api/jobs');
    if (asJson) {
      console.log(JSON.stringify({ jobs }, null, 2));
    } else {
      for (const j of jobs) {
        console.log(`${j.id}  [${j.status}]  (try ${j.attempts || 1})  ${j.type}  ${j.name}`);
      }
    }
    return;
  }

  if (command === 'logs') {
    const jobId = args[0];
    if (!jobId) throw new Error('Missing <jobId>');
    if (flags.follow) {
      await watchJob(cfg, jobId, false);
    } else {
      const data = await apiJson(cfg, `/api/jobs/${encodeURIComponent(jobId)}/logs?offset=0`);
      process.stdout.write(data.text || '');
    }
    return;
  }

  if (command === 'download') {
    const jobId = args[0];
    if (!jobId) throw new Error('Missing <jobId>');
    const saved = await downloadJobOutput(cfg, jobId, flags.out || '.');
    if (asJson) console.log(JSON.stringify({ ok: true, path: saved }));
    else console.log(`Downloaded to ${saved}`);
    return;
  }

  if (command === 'cancel') {
    const jobId = args[0];
    if (!jobId) throw new Error('Missing <jobId>');
    const { job } = await apiJson(cfg, `/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
    if (asJson) console.log(JSON.stringify({ job }, null, 2));
    else console.log(`Job ${job.id} status: ${job.status}`);
    return;
  }

  if (command === 'retry') {
    const jobId = args[0];
    if (!jobId) throw new Error('Missing <jobId>');
    const { job } = await apiJson(cfg, `/api/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' });
    if (flags['no-watch']) {
      if (asJson) console.log(JSON.stringify({ job }, null, 2));
      else console.log(`Re-queued job ${job.id}`);
      return;
    }
    if (!asJson) console.log(`Re-queued job ${job.id}. Streaming logs...\n`);
    const doneJob = await watchJob(cfg, job.id, asJson);
    if (doneJob.status !== 'completed') {
      if (asJson) console.log(JSON.stringify({ ok: false, job: doneJob }, null, 2));
      process.exitCode = 1;
      return;
    }
    let downloadedTo = null;
    if (flags.out && doneJob.outputs?.length) {
      downloadedTo = await downloadJobOutput(cfg, doneJob.id, flags.out);
    }
    if (asJson) console.log(JSON.stringify({ ok: true, job: doneJob, downloadedTo }, null, 2));
    else if (downloadedTo) console.log(`\nSaved rendered video to: ${downloadedTo}`);
    return;
  }

  if (command === 'cleanup') {
    const res = await apiJson(cfg, '/api/jobs/cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Cleaned up ${res.removed} finished jobs and ${res.prunedUploads} stale uploads.`);
    return;
  }

  if (command === 'submit') {
    const dir = flags.dir;
    if (!dir) throw new Error('Missing --dir <projectDir>');
    const tarPath = packDirectory(dir, Boolean(flags['include-node-modules']));
    try {
      if (!asJson) console.log(`Uploading ${path.resolve(dir)} to ${cfg.url}...`);
      const job = await uploadArchiveAndCreateJob(cfg, tarPath, {
        filename: `${path.basename(path.resolve(dir))}.tar.gz`,
        name: flags.name || path.basename(path.resolve(dir)),
        type: flags.type || 'node',
        cmd: flags.cmd || '',
        outputFile: flags['output-file'] || (flags.out ? path.basename(flags.out) : null),
        maxRetries: flags.retries !== undefined ? Number(flags.retries) : 1,
      }, asJson);

      if (flags['no-watch']) {
        if (asJson) console.log(JSON.stringify({ job }, null, 2));
        else console.log(`Queued job ${job.id}`);
        return;
      }

      if (!asJson) console.log(`Job ${job.id} queued. Streaming logs...\n`);
      const doneJob = await watchJob(cfg, job.id, asJson);
      if (doneJob.status !== 'completed') {
        if (asJson) console.log(JSON.stringify({ ok: false, job: doneJob }, null, 2));
        process.exitCode = 1;
        return;
      }

      let downloadedTo = null;
      if (flags.out && doneJob.outputs?.length) {
        downloadedTo = await downloadJobOutput(cfg, doneJob.id, flags.out);
      }

      if (asJson) {
        console.log(JSON.stringify({ ok: true, job: doneJob, downloadedTo }, null, 2));
      } else if (downloadedTo) {
        console.log(`\nSaved rendered video to: ${downloadedTo}`);
      }
    } finally {
      fs.rmSync(tarPath, { force: true });
    }
    return;
  }

  if (command === 'ffmpeg') {
    const inputs = flags.in ? (Array.isArray(flags.in) ? flags.in : [flags.in]) : [];
    if (!inputs.length) throw new Error('Missing --in <file>');
    if (!flags.args) throw new Error('Missing --args "<ffmpeg args>"');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-render-ff-'));
    try {
      const inputNames = [];
      for (const inp of inputs) {
        const abs = path.resolve(inp);
        const base = path.basename(abs);
        fs.copyFileSync(abs, path.join(tmpDir, base));
        inputNames.push(base);
      }
      const tarPath = packDirectory(tmpDir, true);
      try {
        const outName = flags.out ? path.basename(flags.out) : 'output.mp4';
        const job = await uploadArchiveAndCreateJob(cfg, tarPath, {
          filename: 'ffmpeg-inputs.tar.gz',
          name: flags.name || `ffmpeg-${outName}`,
          type: 'ffmpeg',
          cmd: String(flags.args),
          outputFile: outName,
          inputFiles: inputNames,
          maxRetries: flags.retries !== undefined ? Number(flags.retries) : 1,
        }, asJson);

        const doneJob = await watchJob(cfg, job.id, asJson);
        if (doneJob.status !== 'completed') {
          if (asJson) console.log(JSON.stringify({ ok: false, job: doneJob }, null, 2));
          process.exitCode = 1;
          return;
        }
        const saved = await downloadJobOutput(cfg, doneJob.id, flags.out || outName);
        if (asJson) console.log(JSON.stringify({ ok: true, job: doneJob, downloadedTo: saved }, null, 2));
        else console.log(`\nSaved FFmpeg output to: ${saved}`);
      } finally {
        fs.rmSync(tarPath, { force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
