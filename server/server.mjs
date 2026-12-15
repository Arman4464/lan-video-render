import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { detectCapabilities, getFastBaselineCapabilities } from './capabilities.mjs';
import { RenderRunner } from './runner.mjs';

const execFileAsync = promisify(execFile);
const gzipAsync = promisify(zlib.gzip);
const previewLocks = new Map();
const MAX_INLINE_RANGE_BYTES = 4 * 1024 * 1024; // Cap open-ended <video> Range responses to 4 MB chunks
const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.json', '.svg']);
const staticCache = new Map();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.LAN_RENDER_DATA_DIR || path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const AUTH_TOKEN = process.env.RENDER_TOKEN || '';
const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT_JOBS || 1));

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, data, extraHeaders = {}) {
  const json = JSON.stringify(data);
  const buf = Buffer.from(json, 'utf8');
  const acceptEnc = res._acceptEncoding || '';
  if (buf.length >= 1024 && /\bgzip\b/i.test(acceptEnc)) {
    gzipAsync(buf, { level: 6 })
      .then((gz) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Encoding': 'gzip',
          'Content-Length': gz.length,
          Vary: 'Accept-Encoding',
          'Access-Control-Allow-Origin': '*',
          ...extraHeaders,
        });
        res.end(gz);
      })
      .catch(() => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': buf.length,
          'Access-Control-Allow-Origin': '*',
          ...extraHeaders,
        });
        res.end(buf);
      });
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders,
  });
  res.end(buf);
}

function getOrLoadStaticAsset(filePath) {
  const cached = staticCache.get(filePath);
  if (cached) return cached;
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) return null;
  const raw = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const compressible = COMPRESSIBLE_EXTS.has(ext) && raw.length >= 512;
  const entry = {
    raw,
    gz: compressible ? zlib.gzipSync(raw, { level: 6 }) : null,
    br: compressible ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }) : null,
    contentType: MIME_TYPES[ext] || 'application/octet-stream',
    etag: `W/"${stat.size}-${Math.round(stat.mtimeMs)}"`,
    cacheControl: ext === '.woff2' || ext === '.png' ? 'public, max-age=604800, immutable' : 'no-cache',
  };
  staticCache.set(filePath, entry);
  return entry;
}

function preloadStaticAssets() {
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) getOrLoadStaticAsset(full);
    }
  };
  walk(PUBLIC_DIR);
  try {
    fs.watch(PUBLIC_DIR, { recursive: true }, () => {
      staticCache.clear();
    });
  } catch {
    // fs.watch recursive unsupported fallback
  }
}

function serveStaticCached(req, res, filePath) {
  const entry = getOrLoadStaticAsset(filePath);
  if (!entry) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const headers = {
    'Content-Type': entry.contentType,
    ETag: entry.etag,
    'Cache-Control': entry.cacheControl,
    'Access-Control-Allow-Origin': '*',
    Vary: 'Accept-Encoding',
  };
  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const acceptEnc = req.headers['accept-encoding'] || '';
  let payload = entry.raw;
  if (entry.br && /\bbr\b/i.test(acceptEnc)) {
    payload = entry.br;
    headers['Content-Encoding'] = 'br';
  } else if (entry.gz && /\bgzip\b/i.test(acceptEnc)) {
    payload = entry.gz;
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = payload.length;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(payload);
}

function isAuthorized(req, urlObj) {
  if (!AUTH_TOKEN) return true;
  const auth = req.headers.authorization || '';
  if (auth === `Bearer ${AUTH_TOKEN}`) return true;
  if (urlObj.searchParams.get('token') === AUTH_TOKEN) return true;
  return false;
}

function readJsonBody(req, maxBytes = 1024 * 1024 * 5) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function parseMultipart(req, boundary, destDir, maxBytes = 512 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        const err = new Error('Multipart body exceeds 512 MB limit (use resumable chunked upload)');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('error', reject);
    req.on('end', () => {
      try {
        const buf = Buffer.concat(chunks);
        const sep = Buffer.from(`--${boundary}`);
        const fields = {};
        const files = [];

        let pos = buf.indexOf(sep);
        while (pos !== -1) {
          const start = pos + sep.length;
          if (buf.subarray(start, start + 2).toString() === '--') break;
          const partStart = start + 2; // skip \r\n
          const nextPos = buf.indexOf(sep, partStart);
          if (nextPos === -1) break;

          const part = buf.subarray(partStart, nextPos - 2); // strip trailing \r\n
          const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
          if (headerEnd !== -1) {
            const headerStr = part.subarray(0, headerEnd).toString('utf8');
            const bodyBuf = part.subarray(headerEnd + 4);
            const nameMatch = headerStr.match(/name="([^"]+)"/);
            const fileMatch = headerStr.match(/filename="([^"]*)"/);
            const fieldName = nameMatch ? nameMatch[1] : 'field';

            if (fileMatch && fileMatch[1]) {
              const safeName = path.basename(fileMatch[1]).replace(/[^\w.\-() ]+/g, '_');
              const savedPath = path.join(destDir, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${safeName}`);
              fs.writeFileSync(savedPath, bodyBuf);
              files.push({ fieldName, originalName: safeName, path: savedPath, size: bodyBuf.length });
            } else {
              fields[fieldName] = bodyBuf.toString('utf8');
            }
          }
          pos = nextPos;
        }
        resolve({ fields, files });
      } catch (err) {
        reject(err);
      }
    });
  });
}

function serveFileWithRange(req, res, filePath, downloadName = null, isStatic = false) {
  if (!fs.existsSync(filePath)) {
    sendJson(res, 404, { error: 'File not found' });
    return;
  }
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
  };
  if (isStatic) {
    const etag = `W/"${stat.size}-${Math.round(stat.mtimeMs)}"`;
    headers.ETag = etag;
    headers['Cache-Control'] = ext === '.woff2' || ext === '.png'
      ? 'public, max-age=604800, immutable'
      : 'no-cache';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  if (downloadName) {
    headers['Content-Disposition'] = `attachment; filename="${downloadName}"`;
  }

  const range = req.headers.range;
  if (range) {
    const match = range.match(/bytes=(\d+)-(\d*)/);
    if (match) {
      const start = Number(match[1]);
      let end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (!downloadName && !match[2]) {
        end = Math.min(end, start + MAX_INLINE_RANGE_BYTES - 1);
      }
      if (start >= stat.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 256 * 1024 });
      res.on('close', () => stream.destroy());
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      stream.pipe(res);
      return;
    }
  }

  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  res.on('close', () => stream.destroy());
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}

async function main() {
  const CAP_CACHE_PATH = path.join(DATA_DIR, 'capabilities-cache.json');
  let capabilities = getFastBaselineCapabilities(CAP_CACHE_PATH);
  let capabilitiesProbed = Boolean(capabilities.tools?.ffmpeg?.version && capabilities.gpus?.length);
  let runner = null;

  const capPromise = detectCapabilities({ cachePath: CAP_CACHE_PATH })
    .then((fresh) => {
      capabilities = fresh;
      capabilitiesProbed = true;
      if (runner) runner.setCapabilities(fresh);
      return fresh;
    })
    .catch(() => capabilities);

  runner = new RenderRunner({
    dataDir: DATA_DIR,
    maxConcurrent: MAX_CONCURRENT,
    capabilities,
    capabilitiesReady: capPromise,
  });

  const server = http.createServer(async (req, res) => {
    res._acceptEncoding = req.headers['accept-encoding'] || '';
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Lan-Render-Meta, X-Offset',
      });
      res.end();
      return;
    }

    // API routes
    if (pathname.startsWith('/api/')) {
      if (!isAuthorized(req, urlObj)) {
        sendJson(res, 401, { error: 'Unauthorized. Provide valid Bearer token.' });
        return;
      }

      try {
        // GET /api/health
        if (req.method === 'GET' && pathname === '/api/health') {
          sendJson(res, 200, {
            ok: true,
            uptimeSec: Math.round(process.uptime()),
            activeJobs: runner.runningCount,
            queuedJobs: runner.queue.length,
            maxConcurrent: runner.maxConcurrent,
          });
          return;
        }

        // GET /api/capabilities
        if (req.method === 'GET' && pathname === '/api/capabilities') {
          if (!capabilitiesProbed) {
            await capPromise;
          }
          sendJson(res, 200, {
            ...capabilities,
            memory: {
              ...capabilities.memory,
              freeGB: +(os.freemem() / (1024 ** 3)).toFixed(2),
            },
            npmCache: runner.getNpmCacheStats(),
            settings: runner.getSettings(),
            queue: {
              active: runner.runningCount,
              queued: runner.queue.length,
              maxConcurrent: runner.maxConcurrent,
            },
          });
          return;
        }

        // POST /api/settings (live update worker priority & CPU-core reservation)
        if (req.method === 'POST' && pathname === '/api/settings') {
          const body = await readJsonBody(req).catch(() => ({}));
          const updated = await runner.updateSettings({
            workerPriority: body.workerPriority,
            reserveCpuCore: body.reserveCpuCore,
          });
          sendJson(res, 200, { ok: true, settings: updated });
          return;
        }

        // POST /api/cache/reset
        if (req.method === 'POST' && pathname === '/api/cache/reset') {
          try {
            const caller = req.socket?.remoteAddress || 'unknown';
            const ua = req.headers['user-agent'] || 'unknown';
            const result = runner.resetNpmCache();
            console.log(`[lan-render] CACHE RESET by ${caller} (${ua}) -> removedEntries=${result.removedEntries}, freedMB=${result.freedMB}`);
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, err.statusCode || 500, { error: err.message });
          }
          return;
        }

        // GET /api/jobs
        if (req.method === 'GET' && pathname === '/api/jobs') {
          const etag = `W/"jobs-${runner.stateVersion}"`;
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, {
              ETag: etag,
              'Cache-Control': 'no-cache',
              'Access-Control-Allow-Origin': '*',
            });
            res.end();
            return;
          }
          sendJson(res, 200, { jobs: runner.listJobs() }, { ETag: etag, 'Cache-Control': 'no-cache' });
          return;
        }

        // POST /api/jobs/cleanup
        if (req.method === 'POST' && pathname === '/api/jobs/cleanup') {
          const body = await readJsonBody(req).catch(() => ({}));
          const statuses = Array.isArray(body.statuses) ? body.statuses : ['completed', 'failed', 'cancelled'];
          const removed = runner.cleanupJobs(statuses);
          const referenced = runner.getReferencedArchivePaths();

          let prunedUploads = 0;
          const cutoff = Date.now() - 24 * 60 * 60 * 1000;
          for (const entry of fs.readdirSync(UPLOADS_DIR)) {
            const p = path.resolve(UPLOADS_DIR, entry);
            try {
              const st = fs.statSync(p);
              const isTempSession = entry.endsWith('.part') || entry.endsWith('.meta.json');
              if (isTempSession) {
                if (st.mtimeMs < cutoff) {
                  fs.rmSync(p, { force: true });
                  prunedUploads++;
                }
              } else if (!referenced.has(p)) {
                fs.rmSync(p, { force: true, maxRetries: 4, retryDelay: 120 });
                prunedUploads++;
              }
            } catch { /* ignore */ }
          }
          const caller = req.socket?.remoteAddress || 'unknown';
          const ua = req.headers['user-agent'] || 'unknown';
          console.log(`[lan-render] CLEANUP requested by ${caller} (${ua}) statuses=${JSON.stringify(statuses)} -> removed=${removed}, prunedUploads=${prunedUploads}`);
          sendJson(res, 200, { ok: true, removed, prunedUploads });
          return;
        }

        // Resumable Upload: POST /api/jobs/upload/init
        if (req.method === 'POST' && pathname === '/api/jobs/upload/init') {
          const body = await readJsonBody(req);
          const rawKey = body.uploadKey || `${body.filename || 'bundle.tar.gz'}-${body.totalBytes || 0}`;
          const uploadId = crypto.createHash('sha256').update(String(rawKey)).digest('hex').slice(0, 24);
          const partPath = path.join(UPLOADS_DIR, `${uploadId}.part`);
          const metaPath = path.join(UPLOADS_DIR, `${uploadId}.meta.json`);

          let receivedBytes = 0;
          if (fs.existsSync(partPath)) {
            receivedBytes = fs.statSync(partPath).size;
          } else {
            fs.writeFileSync(partPath, Buffer.alloc(0));
          }
          fs.writeFileSync(metaPath, JSON.stringify({
            uploadId,
            filename: path.basename(body.filename || 'bundle.tar.gz').replace(/[^\w.\-() ]+/g, '_'),
            totalBytes: Number(body.totalBytes || 0),
            meta: body.meta || {},
          }));
          sendJson(res, 200, { uploadId, receivedBytes });
          return;
        }

        // Resumable Upload: GET/PUT /api/jobs/upload/:uploadId and POST /complete
        const upMatch = pathname.match(/^\/api\/jobs\/upload\/([a-f0-9]+)(?:\/(complete))?$/i);
        if (upMatch) {
          const uploadId = upMatch[1];
          const action = upMatch[2] || '';
          const partPath = path.join(UPLOADS_DIR, `${uploadId}.part`);
          const metaPath = path.join(UPLOADS_DIR, `${uploadId}.meta.json`);

          if (!fs.existsSync(metaPath) || !fs.existsSync(partPath)) {
            return sendJson(res, 404, { error: 'Upload session not found' });
          }
          const session = JSON.parse(fs.readFileSync(metaPath, 'utf8'));

          if (req.method === 'GET' && !action) {
            const receivedBytes = fs.statSync(partPath).size;
            return sendJson(res, 200, { uploadId, receivedBytes, totalBytes: session.totalBytes });
          }

          if (req.method === 'PUT' && !action) {
            const offset = Number(req.headers['x-offset'] ?? -1);
            const currentSize = fs.statSync(partPath).size;
            if (offset !== currentSize) {
              return sendJson(res, 409, {
                error: `Offset mismatch: expected ${currentSize}, got ${offset}`,
                receivedBytes: currentSize,
              });
            }
            await pipeline(req, fs.createWriteStream(partPath, { flags: 'a' }));
            const receivedBytes = fs.statSync(partPath).size;
            return sendJson(res, 200, { uploadId, receivedBytes });
          }

          if (req.method === 'POST' && action === 'complete') {
            const finalPath = path.join(UPLOADS_DIR, `${Date.now()}-${uploadId.slice(0, 6)}-${session.filename}`);
            fs.renameSync(partPath, finalPath);
            fs.rmSync(metaPath, { force: true });

            const meta = session.meta || {};
            const lower = session.filename.toLowerCase();
            const isArchive = lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.tar') || lower.endsWith('.zip');
            const job = runner.createJob({
              name: meta.name || session.filename,
              type: meta.type || 'custom',
              cmd: meta.cmd || '',
              outputFile: meta.outputFile || null,
              env: meta.env || {},
              maxRetries: meta.maxRetries ?? 1,
              archivePath: isArchive ? finalPath : null,
              archiveName: isArchive ? session.filename : null,
              archiveSizeBytes: isArchive ? fs.statSync(finalPath).size : null,
              inputFiles: isArchive ? (meta.inputFiles || []) : [session.filename],
            });
            if (!isArchive) {
              fs.renameSync(finalPath, path.join(runner.getRawJob(job.id).workDir, session.filename));
            }
            return sendJson(res, 201, { job });
          }
        }

        // POST /api/jobs/stream (CLI streaming upload)
        if (req.method === 'POST' && pathname === '/api/jobs/stream') {
          const metaHeader = req.headers['x-lan-render-meta'];
          let meta = {};
          if (metaHeader) {
            try {
              meta = JSON.parse(Buffer.from(String(metaHeader), 'base64').toString('utf8'));
            } catch {
              return sendJson(res, 400, { error: 'Invalid X-Lan-Render-Meta header' });
            }
          }
          const filename = path.basename(meta.filename || 'bundle.tar.gz').replace(/[^\w.\-() ]+/g, '_');
          const uploadPath = path.join(UPLOADS_DIR, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${filename}`);

          try {
            await pipeline(req, fs.createWriteStream(uploadPath));
          } catch (err) {
            try { fs.rmSync(uploadPath, { force: true }); } catch { /* ignore */ }
            throw err;
          }

          const lower = filename.toLowerCase();
          const isArchive = lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.tar') || lower.endsWith('.zip');
          const job = runner.createJob({
            name: meta.name || filename,
            type: meta.type || 'custom',
            cmd: meta.cmd || '',
            outputFile: meta.outputFile || null,
            env: meta.env || {},
            archivePath: isArchive ? uploadPath : null,
            archiveName: isArchive ? filename : null,
            archiveSizeBytes: isArchive ? fs.statSync(uploadPath).size : null,
            inputFiles: isArchive ? (meta.inputFiles || []) : [filename],
          });

          if (!isArchive) {
            fs.renameSync(uploadPath, path.join(runner.getRawJob(job.id).workDir, filename));
          }

          sendJson(res, 201, { job });
          return;
        }

        // POST /api/jobs (Web UI multipart or JSON)
        if (req.method === 'POST' && pathname === '/api/jobs') {
          const ct = req.headers['content-type'] || '';
          if (ct.includes('multipart/form-data')) {
            const boundaryMatch = ct.match(/boundary=(?:"([^"]+)"|([^;]+))/);
            if (!boundaryMatch) {
              sendJson(res, 400, { error: 'Missing multipart boundary' });
              return;
            }
            const boundary = boundaryMatch[1] || boundaryMatch[2];
            const { fields, files } = await parseMultipart(req, boundary, UPLOADS_DIR);

            let archivePath = null;
            let archiveMeta = null;
            const inputFiles = [];
            for (const f of files) {
              const lower = f.originalName.toLowerCase();
              if (!archivePath && (lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.tar') || lower.endsWith('.zip'))) {
                archivePath = f.path;
                archiveMeta = { name: f.originalName, size: f.size };
              } else {
                inputFiles.push({ savedPath: f.path, originalName: f.originalName });
              }
            }

            const job = runner.createJob({
              name: fields.name || files[0]?.originalName || 'web-render',
              type: fields.type || 'custom',
              cmd: fields.cmd || '',
              outputFile: fields.outputFile || null,
              archivePath,
              archiveName: archiveMeta?.name || null,
              archiveSizeBytes: archiveMeta?.size ?? null,
              inputFiles: inputFiles.map((f) => f.originalName),
            });

            const rawJob = runner.getRawJob(job.id);
            for (const f of inputFiles) {
              fs.renameSync(f.savedPath, path.join(rawJob.workDir, f.originalName));
            }

            sendJson(res, 201, { job });
            return;
          }

          const body = await readJsonBody(req);
          const job = runner.createJob({
            name: body.name || 'json-render',
            type: body.type || 'custom',
            cmd: body.cmd || '',
            outputFile: body.outputFile || null,
            env: body.env || {},
          });
          sendJson(res, 201, { job });
          return;
        }

        // Job-specific routes: /api/jobs/:id/...
        const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)(?:\/(.+))?$/);
        if (jobMatch) {
          const jobId = decodeURIComponent(jobMatch[1]);
          const sub = jobMatch[2] || '';

          if (req.method === 'GET' && sub === '') {
            const job = runner.getJob(jobId);
            if (!job) return sendJson(res, 404, { error: 'Job not found' });
            return sendJson(res, 200, { job });
          }

          if (req.method === 'GET' && sub === 'logs') {
            const offset = Number(urlObj.searchParams.get('offset') || 0);
            const logs = runner.readLogs(jobId, offset);
            if (!logs) return sendJson(res, 404, { error: 'Job not found' });
            return sendJson(res, 200, logs);
          }

          if (req.method === 'GET' && sub === 'stream') {
            const job = runner.getJob(jobId);
            if (!job) return sendJson(res, 404, { error: 'Job not found' });

            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
              'Access-Control-Allow-Origin': '*',
            });

            const safeSseWrite = (chunk) => {
              if (res.writableEnded || res.destroyed) return false;
              try {
                res.write(chunk);
                return true;
              } catch {
                return false;
              }
            };

            const existing = runner.readLogs(jobId, 0);
            if (existing?.text) {
              safeSseWrite(`event: log\ndata: ${JSON.stringify({ text: existing.text })}\n\n`);
            }
            safeSseWrite(`event: status\ndata: ${JSON.stringify({ status: job.status })}\n\n`);
            safeSseWrite(`event: telemetry\ndata: ${JSON.stringify({ telemetry: job.telemetry })}\n\n`);

            if (['completed', 'failed', 'cancelled'].includes(job.status)) {
              safeSseWrite(`event: done\ndata: ${JSON.stringify({ job: runner.getJob(jobId) })}\n\n`);
              res.end();
              return;
            }

            const onLog = (text) => {
              safeSseWrite(`event: log\ndata: ${JSON.stringify({ text })}\n\n`);
            };
            const onTelemetry = (telemetry) => {
              safeSseWrite(`event: telemetry\ndata: ${JSON.stringify({ telemetry })}\n\n`);
            };
            const onStatus = (status) => {
              safeSseWrite(`event: status\ndata: ${JSON.stringify({ status })}\n\n`);
              if (['completed', 'failed', 'cancelled'].includes(status)) {
                safeSseWrite(`event: done\ndata: ${JSON.stringify({ job: runner.getJob(jobId) })}\n\n`);
                cleanup();
                if (!res.writableEnded) res.end();
              }
            };
            const cleanup = () => {
              runner.off(`log:${jobId}`, onLog);
              runner.off(`telemetry:${jobId}`, onTelemetry);
              runner.off(`status:${jobId}`, onStatus);
            };

            runner.on(`log:${jobId}`, onLog);
            runner.on(`telemetry:${jobId}`, onTelemetry);
            runner.on(`status:${jobId}`, onStatus);
            req.on('close', cleanup);
            res.on('error', cleanup);
            return;
          }

          if (req.method === 'POST' && sub === 'cancel') {
            const job = await runner.cancelJob(jobId);
            if (!job) return sendJson(res, 404, { error: 'Job not found' });
            return sendJson(res, 200, { job });
          }

          if (req.method === 'POST' && sub === 'retry') {
            const job = runner.retryJob(jobId);
            if (!job) return sendJson(res, 404, { error: 'Job not found' });
            return sendJson(res, 200, { job });
          }

          if (req.method === 'DELETE' && sub === '') {
            const caller = req.socket?.remoteAddress || 'unknown';
            const ua = req.headers['user-agent'] || 'unknown';
            const ok = runner.deleteJob(jobId);
            console.log(`[lan-render] DELETE job=${jobId} by ${caller} (${ua}) -> ${ok ? 'deleted' : 'not_found'}`);
            if (!ok) return sendJson(res, 404, { error: 'Job not found' });
            return sendJson(res, 200, { ok: true });
          }

          if ((req.method === 'GET' || req.method === 'HEAD') && sub === 'download') {
            const rawJob = runner.getRawJob(jobId);
            if (!rawJob) return sendJson(res, 404, { error: 'Job not found' });
            const primary =
              rawJob.outputs.find((o) => o.name.toLowerCase().endsWith('.mp4')) ||
              rawJob.outputs[0];
            if (!primary) return sendJson(res, 404, { error: 'No output files found for this job' });
            return serveFileWithRange(req, res, path.join(rawJob.outputDir, primary.name), primary.name);
          }

          if ((req.method === 'GET' || req.method === 'HEAD') && sub.startsWith('files/')) {
            const rawJob = runner.getRawJob(jobId);
            if (!rawJob) return sendJson(res, 404, { error: 'Job not found' });
            const fileName = path.basename(decodeURIComponent(sub.slice('files/'.length)));
            const filePath = path.join(rawJob.outputDir, fileName);
            const download = urlObj.searchParams.get('download') === '1' ? fileName : null;
            return serveFileWithRange(req, res, filePath, download);
          }

          if ((req.method === 'GET' || req.method === 'HEAD') && sub.startsWith('preview/')) {
            const rawJob = runner.getRawJob(jobId);
            if (!rawJob) return sendJson(res, 404, { error: 'Job not found' });
            const fileName = path.basename(decodeURIComponent(sub.slice('preview/'.length)));
            const srcPath = path.join(rawJob.outputDir, fileName);
            if (!fs.existsSync(srcPath)) return sendJson(res, 404, { error: 'Source file not found' });

            const previewDir = path.join(rawJob.jobRoot, 'preview');
            fs.mkdirSync(previewDir, { recursive: true });
            const previewPath = path.join(previewDir, `${fileName}.preview.mp4`);
            const tmpPreviewPath = path.join(previewDir, `${fileName}.preview.part.mp4`);

            const hasValidPreview = (() => {
              try {
                return fs.existsSync(previewPath) && fs.statSync(previewPath).size > 1024;
              } catch {
                return false;
              }
            })();

            if (!hasValidPreview) {
              try {
                if (fs.existsSync(previewPath)) fs.rmSync(previewPath, { force: true });
              } catch {
                // ignore
              }
              let lock = previewLocks.get(previewPath);
              if (!lock) {
                const previewThreads = String(Math.max(2, Math.floor(os.cpus().length / 2)));
                const ffProc = execFileAsync(
                  'ffmpeg',
                  [
                    '-nostdin',
                    '-y',
                    '-i', srcPath,
                    '-vf', "scale='min(720,iw)':-2,pad=ceil(iw/2)*2:ceil(ih/2)*2",
                    '-c:v', 'libx264',
                    '-preset', 'superfast',
                    '-threads', previewThreads,
                    '-crf', '24',
                    '-pix_fmt', 'yuv420p',
                    '-c:a', 'aac',
                    '-b:a', '128k',
                    '-movflags', '+faststart',
                    tmpPreviewPath,
                  ],
                  { timeout: 180000, windowsHide: true, maxBuffer: 1024 * 1024 * 2 }
                );
                if (ffProc.child?.pid) {
                  try {
                    os.setPriority(ffProc.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
                  } catch {
                    // ignore if exited
                  }
                }
                lock = ffProc
                  .then(() => {
                    if (!fs.existsSync(tmpPreviewPath) || fs.statSync(tmpPreviewPath).size === 0) {
                      throw new Error('FFmpeg produced an empty preview file');
                    }
                    fs.renameSync(tmpPreviewPath, previewPath);
                  })
                  .catch((err) => {
                    try {
                      if (fs.existsSync(tmpPreviewPath)) fs.rmSync(tmpPreviewPath, { force: true });
                    } catch {
                      // ignore
                    }
                    throw err;
                  })
                  .finally(() => previewLocks.delete(previewPath));
                previewLocks.set(previewPath, lock);
              }
              await lock;
            }
            if (urlObj.searchParams.get('prepare') === '1') {
              const st = fs.statSync(previewPath);
              return sendJson(res, 200, { ok: true, ready: true, size: st.size });
            }
            return serveFileWithRange(req, res, previewPath, null);
          }
        }

        sendJson(res, 404, { error: 'API route not found' });
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, err.statusCode || 500, { error: err.message || 'Internal server error' });
        }
      }
      return;
    }

    // Static Web UI routes (RAM + pre-compressed br/gzip + fs.watch invalidation)
    let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const targetPath = path.resolve(PUBLIC_DIR, relPath);
    if (targetPath !== PUBLIC_DIR && !targetPath.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    serveStaticCached(req, res, targetPath);
  });

  const gracefulShutdown = () => {
    try { runner.flushSync(); } catch { /* ignore */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.once('SIGINT', gracefulShutdown);
  process.once('SIGTERM', gracefulShutdown);

  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  server.listen(PORT, HOST, () => {
    setImmediate(() => preloadStaticAssets());
    console.log(`\n[lan-render] Render Server listening on http://${HOST}:${PORT}`);
    for (const ip of capabilities.lanIps) {
      console.log(`  -> LAN URL (${ip.interface}): http://${ip.address}:${PORT}`);
    }
    console.log(`  -> CPU: ${capabilities.cpu.model} (${capabilities.cpu.cores} cores)`);
    console.log(`  -> RAM: ${capabilities.memory.totalGB} GB`);
    capPromise.then((fresh) => {
      console.log(`  -> GPU: ${fresh.gpus.map((g) => g.name).join(', ') || 'None detected'}`);
      console.log(
        `  -> FFmpeg: ${fresh.tools.ffmpeg.available ? 'OK' : 'MISSING'} | Encoder: ${fresh.renderHints.recommendedEncoder}`
      );
      if (fresh.renderHints.notes.length) {
        for (const n of fresh.renderHints.notes) console.log(`  -> Note: ${n}`);
      }
      console.log('');
    });
  });
}

process.on('unhandledRejection', (err) => {
  console.error('[lan-render] Unhandled promise rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('[lan-render] Uncaught exception:', err);
});

main().catch((err) => {
  console.error('[lan-render] Fatal startup error:', err);
  process.exit(1);
});
