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
        const k = a.slice(2, eq);
        const v = a.slice(eq + 1);
        if (flags[k] !== undefined) {
          flags[k] = Array.isArray(flags[k]) ? [...flags[k], v] : [flags[k], v];
        } else {
          flags[k] = v;
        }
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

function parseEnvFlags(rawEnv) {
  if (!rawEnv) return {};
  const list = Array.isArray(rawEnv) ? rawEnv : [rawEnv];
  const env = {};
  for (const item of list) {
    const str = String(item);
    const idx = str.indexOf('=');
    if (idx > 0) {
      env[str.slice(0, idx)] = str.slice(idx + 1);
    }
  }
  return env;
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
  let partPath = `${finalPath}.part`;

  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    const headers = makeHeaders(cfg, existing > 0 ? { Range: `bytes=${existing}-` } : {});
    try {
      const res = await fetch(`${cfg.url}/api/jobs/${encodeURIComponent(jobId)}/download`, { headers });
      if (res.status === 416) {
        const cr = res.headers.get('content-range') || '';
        const totalM = cr.match(/bytes\s+\*\/(\d+)/i);
        const total = totalM ? Number(totalM[1]) : null;
        if (total !== null && existing === total) {
          break;
        }
        // Oversized or stale .part file — reset and retry from 0
        fs.rmSync(partPath, { force: true });
        continue;
      }
      if (!res.ok) {
        throw new Error(`Download failed: HTTP ${res.status} ${res.statusText}`);
      }
      const cd = res.headers.get('content-disposition') || '';
      const m = cd.match(/filename="([^"]+)"/);
      if (m && outPath && fs.existsSync(outPath) && fs.statSync(outPath).isDirectory()) {
        const resolvedFinal = path.join(path.resolve(outPath), m[1]);
        if (resolvedFinal !== finalPath) {
          finalPath = resolvedFinal;
          const nextPart = `${finalPath}.part`;
          if (fs.existsSync(partPath) && !fs.existsSync(nextPart)) {
            fs.renameSync(partPath, nextPart);
          }
          partPath = nextPart;
        }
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
  const excludes = ['.git', '.cache', 'dist', 'out'];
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
    .update(`${meta.filename}|${stat.size}|${Math.round(stat.mtimeMs)}|${meta.cmd || ''}`)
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

function getCliSchema() {
  return {
    name: 'lan-render',
    version: '1.1.0',
    configPath: CONFIG_PATH,
    recommendedAgentWorkflow: [
      '1. Run `lan-render status --json` (or `lan-render doctor --json`) to confirm server reachability, encoder (`libx264` vs `h264_nvenc`), and GPU concurrency.',
      '2. Submit project directory with `lan-render submit --dir <projectDir> --cmd "<cmd>" --out <local.mp4> --json` (or `--no-watch --json` for async).',
      '3. Poll/inspect structured progress & ffprobe specs with `lan-render inspect <jobId> --json` (no need to parse raw logs).',
      '4. Download finished output with `lan-render download <jobId> --out <local.mp4> --json`.',
      '5. Keep completed jobs on the host so the user can inspect telemetry and preview/replay videos in the Web UI. Do NOT run `lan-render delete` or `cleanup` automatically unless the user explicitly asks to delete jobs.',
    ],
    workerEnvVarsInjectedOnServer: {
      LAN_RENDER_WORKER: '1',
      LAN_RENDER_OUTPUT_DIR: 'Absolute path to job output directory',
      LAN_RENDER_ENCODER: 'libx264 or h264_nvenc',
      LAN_RENDER_NVENC: '1 or 0',
      LAN_RENDER_GL: 'angle (Windows) or egl (Linux)',
      LAN_RENDER_CONCURRENCY: 'Recommended concurrency (1 on GT 710)',
      CHROMIUM_FLAGS: 'ANGLE/D3D11 WebGL flags for low-VRAM GPUs',
    },
    commands: {
      config: { usage: 'lan-render config --url <http://ip:8787> [--token <secret>] [--json]' },
      status: { usage: 'lan-render status [--json]', description: 'Fetch host CPU/RAM/GPU/FFmpeg capabilities, queue, and npm-cache stats' },
      doctor: { usage: 'lan-render doctor [--json]', description: 'Check local tar/node, config, and host server readiness' },
      schema: { usage: 'lan-render schema [--json]', description: 'Print machine-readable CLI & worker contract for LLMs' },
      submit: {
        usage: 'lan-render submit --dir <dir> [--type node|remotion|ffmpeg|custom] [--cmd "<cmd>"] [--out <local.mp4>] [--output-file <remoteOut>] [--name <name>] [--retries <n>] [--env KEY=VAL] [--include-node-modules] [--no-watch] [--json]',
      },
      ffmpeg: { usage: 'lan-render ffmpeg --in <file1> [--in <file2>] --args "<ffmpeg args using {in0} {out}>" --out <local.mp4> [--retries <n>] [--json]' },
      inspect: { usage: 'lan-render inspect <jobId> [--json]', description: 'Get structured job telemetry (frames, fps, speed, stage, eta, ffprobe media specs)' },
      wait: { usage: 'lan-render wait <jobId> [--out <local.mp4>] [--quiet] [--json]', description: 'Wait for an existing job to finish and optionally download output' },
      jobs: { usage: 'lan-render jobs [--json]' },
      logs: { usage: 'lan-render logs <jobId> [--follow]' },
      download: { usage: 'lan-render download <jobId> [--out <local.mp4>] [--json]' },
      retry: { usage: 'lan-render retry <jobId> [--out <local.mp4>] [--no-watch] [--json]' },
      cancel: { usage: 'lan-render cancel <jobId> [--json]' },
      delete: { usage: 'lan-render delete <jobId> [--json]', description: 'Delete job directory, upload archive, and metadata (keeps npm-cache). Only run when explicitly asked by the user.' },
      cleanup: { usage: 'lan-render cleanup [--json]', description: 'Delete all finished jobs and orphaned upload archives (keeps npm-cache). Only run when explicitly asked by the user.' },
      'cache-reset': { usage: 'lan-render cache-reset [--json]', description: 'Reset server data/npm-cache (requires no active/queued jobs)' },
    },
  };
}

function printHelp() {
  console.log(`lan-render - Resumable, LLM-ready CLI for LAN Distributed Video Render Server

Usage:
  lan-render config --url <http://ip:8787> [--token <secret>] [--json]
  lan-render status [--json]
  lan-render doctor [--json]
  lan-render schema [--json]
  lan-render submit --dir <projectDir> [--type node|remotion|ffmpeg|custom] [--cmd "<cmd>"] [--out <local.mp4>] [--output-file <remoteOut>] [--name <name>] [--retries <n>] [--env KEY=VAL] [--include-node-modules] [--no-watch] [--json]
  lan-render ffmpeg --in <file1> [--in <file2>] --args "<ffmpeg args using {in0} {out}>" --out <local.mp4> [--retries <n>] [--json]
  lan-render inspect <jobId> [--json]
  lan-render wait <jobId> [--out <local.mp4>] [--quiet] [--json]
  lan-render retry <jobId> [--out <local.mp4>] [--no-watch] [--json]
  lan-render jobs [--json]
  lan-render logs <jobId> [--follow]
  lan-render download <jobId> [--out <local.mp4>] [--json]
  lan-render cancel <jobId> [--json]
  lan-render delete <jobId> [--json]
  lan-render cleanup [--json]
  lan-render cache-reset [--json]
`);
}

function checkTarAvailable() {
  try {
    const out = execFileSync('tar', ['--version'], { encoding: 'utf8', windowsHide: true });
    return { ok: true, version: out.split(/\r?\n/)[0].trim() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  if (flags.url) cfg.url = String(flags.url).replace(/\/+$/, '');
  if (flags.token) cfg.token = String(flags.token);
  const asJson = Boolean(flags.json);

  if (command === 'schema') {
    console.log(JSON.stringify(getCliSchema(), null, 2));
    return;
  }

  if (command === 'help' || command === '--help' || flags.help) {
    if (asJson) {
      console.log(JSON.stringify(getCliSchema(), null, 2));
    } else {
      printHelp();
    }
    return;
  }

  if (command === 'config') {
    const existing = loadConfig();
    const updated = {
      url: flags.url ? String(flags.url).replace(/\/+$/, '') : existing.url,
      token: flags.token !== undefined ? String(flags.token) : existing.token,
    };
    saveConfig(updated);
    if (asJson) console.log(JSON.stringify({ ok: true, configPath: CONFIG_PATH, config: updated }, null, 2));
    else console.log(`Saved config to ${CONFIG_PATH}: url=${updated.url}`);
    return;
  }

  if (command === 'doctor') {
    const tar = checkTarAvailable();
    const configExists = fs.existsSync(CONFIG_PATH);
    let server = null;
    let serverError = null;
    try {
      server = await apiJson(cfg, '/api/capabilities');
    } catch (err) {
      serverError = err.message;
    }
    const ok = tar.ok && Boolean(server) && Boolean(server?.tools?.ffmpeg?.available);
    const report = {
      ok,
      client: {
        platform: `${os.platform()} ${os.arch()}`,
        node: process.version,
        tar,
        configPath: CONFIG_PATH,
        configExists,
        targetUrl: cfg.url,
        hasToken: Boolean(cfg.token),
      },
      server: server
        ? {
            reachable: true,
            hostname: server.hostname,
            gpus: server.gpus,
            ffmpeg: server.tools?.ffmpeg,
            renderHints: server.renderHints,
            npmCache: server.npmCache,
            queue: server.queue,
          }
        : { reachable: false, error: serverError },
    };
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Client Node: ${report.client.node} | tar: ${tar.ok ? tar.version : 'MISSING'}`);
      console.log(`Target URL:  ${cfg.url} (config ${configExists ? 'saved' : 'default'})`);
      if (server) {
        console.log(`Server:      OK (${server.hostname}) | FFmpeg: ${server.tools.ffmpeg.available ? 'OK' : 'MISSING'}`);
        console.log(`GPU/Encode:  ${server.gpus.map((g) => g.name).join(', ')} -> ${server.renderHints.recommendedEncoder}`);
        if (server.npmCache) {
          console.log(`npm Cache:   ${server.npmCache.entries} entries (${server.npmCache.totalMB} MB)`);
        }
      } else {
        console.log(`Server:      UNREACHABLE (${serverError})`);
      }
    }
    if (!ok) process.exitCode = 1;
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
      if (cap.npmCache) {
        console.log(`Cache:  ${cap.npmCache.entries} npm-cache entries (${cap.npmCache.totalMB} MB)`);
      }
      for (const n of cap.renderHints.notes || []) console.log(`Note:   ${n}`);
    }
    return;
  }

  if (command === 'jobs') {
    const { jobs } = await apiJson(cfg, '/api/jobs');
    if (asJson) {
      console.log(JSON.stringify({ ok: true, jobs }, null, 2));
    } else {
      for (const j of jobs) {
        const t = j.telemetry || {};
        const frameInfo = t.frameTotal ? `  ${t.frameCurrent ?? 0}/${t.frameTotal}f (${t.progressPct ?? 0}%)` : '';
        console.log(`${j.id}  [${j.status}]${frameInfo}  (try ${j.attempts || 1})  ${j.type}  ${j.name}`);
      }
    }
    return;
  }

  if (command === 'inspect') {
    const jobId = args[0];
    if (!jobId) throw new Error('Missing <jobId>');
    const { job } = await apiJson(cfg, `/api/jobs/${encodeURIComponent(jobId)}`);
    if (asJson) {
      console.log(JSON.stringify({ ok: true, job }, null, 2));
    } else {
      const t = job.telemetry || {};
      console.log(`Job:      ${job.name} (${job.id})`);
      console.log(`Status:   ${job.status} | Stage: ${t.stage || job.status} | Attempt: ${job.attempts || 1}/${1 + (job.maxRetries ?? 1)}`);
      console.log(`Command:  ${job.cmd || '(default)'}`);
      if (t.frameTotal != null || t.frameCurrent != null) {
        console.log(`Frames:   ${t.frameCurrent ?? '?'} / ${t.frameTotal ?? '?'} (${t.progressPct ?? '?'}%)`);
      }
      if (t.renderFps || t.encodeFps || t.encodeSpeed) {
        console.log(`Speed:    render=${t.renderFps ?? '-'} fps | encode=${t.encodeFps ?? '-'} fps (${t.encodeSpeed ?? '-'})`);
      }
      if (t.renderer) console.log(`Renderer: ${t.renderer}`);
      if (job.outputs?.length) {
        for (const o of job.outputs) {
          const m = o.media;
          const spec = m ? `${m.width}x${m.height} ${m.totalFrames || '?'}f ${m.fps || '?'}fps ${m.videoCodec || ''}` : '';
          console.log(`Output:   ${o.name} (${(o.size / (1024 * 1024)).toFixed(2)} MB) ${spec}`);
        }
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

  if (command === 'wait') {
    const jobId = args[0];
    if (!jobId) throw new Error('Missing <jobId>');
    const quiet = asJson || Boolean(flags.quiet);
    const doneJob = await watchJob(cfg, jobId, quiet);
    if (doneJob.status !== 'completed') {
      if (asJson) console.log(JSON.stringify({ ok: false, job: doneJob }, null, 2));
      else console.error(`Job ${doneJob.id} ended with status: ${doneJob.status} (${doneJob.error || ''})`);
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

  if (command === 'download') {
    const jobId = args[0];
    if (!jobId) throw new Error('Missing <jobId>');
    const saved = await downloadJobOutput(cfg, jobId, flags.out || '.');
    if (asJson) console.log(JSON.stringify({ ok: true, path: saved }, null, 2));
    else console.log(`Downloaded to ${saved}`);
    return;
  }

  if (command === 'cancel') {
    const jobId = args[0];
    if (!jobId) throw new Error('Missing <jobId>');
    const { job } = await apiJson(cfg, `/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
    if (asJson) console.log(JSON.stringify({ ok: true, job }, null, 2));
    else console.log(`Job ${job.id} status: ${job.status}`);
    return;
  }

  if (command === 'delete') {
    const jobId = args[0];
    if (!jobId) throw new Error('Missing <jobId>');
    const res = await apiJson(cfg, `/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
    if (asJson) console.log(JSON.stringify({ ok: true, deletedJobId: jobId, ...res }, null, 2));
    else console.log(`Deleted job ${jobId} and its uploaded archive.`);
    return;
  }

  if (command === 'retry') {
    const jobId = args[0];
    if (!jobId) throw new Error('Missing <jobId>');
    const { job } = await apiJson(cfg, `/api/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' });
    if (flags['no-watch']) {
      if (asJson) console.log(JSON.stringify({ ok: true, job }, null, 2));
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
    else console.log(`Deleted ${res.removed} finished jobs and ${res.prunedUploads} orphaned uploads (npm-cache kept).`);
    return;
  }

  if (command === 'cache-reset') {
    const res = await apiJson(cfg, '/api/cache/reset', { method: 'POST' });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Reset npm-cache: removed ${res.removedEntries} entries (${res.freedMB} MB freed).`);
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
        env: parseEnvFlags(flags.env),
        maxRetries: flags.retries !== undefined ? Number(flags.retries) : 1,
      }, asJson);

      if (flags['no-watch']) {
        if (asJson) console.log(JSON.stringify({ ok: true, job }, null, 2));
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
  const wantsJson = process.argv.includes('--json');
  if (wantsJson) {
    console.log(JSON.stringify({ ok: false, error: err.message, status: err.status || null }, null, 2));
  } else {
    console.error(`Error: ${err.message}`);
  }
  process.exit(1);
});
