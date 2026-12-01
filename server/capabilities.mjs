import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function runCmd(cmd, args, timeout = 5000) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout,
      windowsHide: true,
      maxBuffer: 1024 * 1024 * 2,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: (err.stdout || '').toString().trim(),
      stderr: (err.stderr || err.message || '').toString().trim(),
    };
  }
}

export function getLanIps() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        ips.push({ interface: name, address: addr.address });
      }
    }
  }
  return ips;
}

async function detectGpus() {
  if (process.platform === 'win32') {
    const res = await runCmd('powershell', [
      '-NoProfile',
      '-Command',
      'Get-CimInstance Win32_VideoController | Select-Object Name, AdapterRAM, DriverVersion | ConvertTo-Json -Compress',
    ]);
    if (res.ok && res.stdout) {
      try {
        const parsed = JSON.parse(res.stdout);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        return list.map((g) => ({
          name: g.Name || 'Unknown GPU',
          vramMB: g.AdapterRAM ? Math.round(Number(g.AdapterRAM) / (1024 * 1024)) : null,
          driver: g.DriverVersion || null,
        }));
      } catch {
        return [];
      }
    }
  } else if (process.platform === 'linux') {
    const res = await runCmd('sh', ['-c', "lspci | grep -iE 'vga|3d|display'"]);
    if (res.ok && res.stdout) {
      return res.stdout.split('\n').map((line) => ({
        name: line.replace(/^[^:]+:\s*/, '').trim(),
        vramMB: null,
        driver: null,
      }));
    }
  }
  return [];
}

async function probeFfmpeg() {
  const ver = await runCmd('ffmpeg', ['-version']);
  if (!ver.ok) {
    return { available: false, version: null, libx264: false, nvenc: false };
  }
  const firstLine = ver.stdout.split(/\r?\n/)[0] || 'ffmpeg';
  const enc = await runCmd('ffmpeg', ['-hide_banner', '-encoders']);
  const hasX264 = enc.ok && /\blibx264\b/.test(enc.stdout);
  const listsNvenc = enc.ok && /\bh264_nvenc\b/.test(enc.stdout);

  let nvencWorks = false;
  if (listsNvenc) {
    // Actually test 1 frame encode; GT 710 (Kepler GK208) has no NVENC hardware block.
    const probe = await runCmd(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=128x128:d=0.1',
        '-frames:v',
        '1',
        '-c:v',
        'h264_nvenc',
        '-f',
        'null',
        '-',
      ],
      4000
    );
    nvencWorks = probe.ok;
  }

  return {
    available: true,
    version: firstLine,
    libx264: hasX264,
    nvencListed: listsNvenc,
    nvenc: nvencWorks,
  };
}

export async function detectCapabilities() {
  const cpus = os.cpus();
  const totalMemGB = +(os.totalmem() / (1024 ** 3)).toFixed(2);
  const freeMemGB = +(os.freemem() / (1024 ** 3)).toFixed(2);

  const [gpus, ffmpeg, nodeRes, pythonRes, tarRes] = await Promise.all([
    detectGpus(),
    probeFfmpeg(),
    runCmd('node', ['-v']),
    runCmd('python', ['--version']),
    runCmd('tar', ['--version']),
  ]);

  const gpuNames = gpus.map((g) => g.name).join(', ');
  const isLowVram =
    /gt\s*710|gt\s*730|gt\s*1030/i.test(gpuNames) ||
    gpus.some((g) => g.vramMB !== null && g.vramMB <= 2048);

  const recommendedEncoder = ffmpeg.nvenc ? 'h264_nvenc' : 'libx264';
  const notes = [];
  if (/gt\s*710/i.test(gpuNames)) {
    notes.push(
      'GT 710 detected: no NVENC hardware encoder; using CPU libx264 for video encoding and ANGLE/D3D11 WebGL with conservative concurrency for 1-2GB VRAM.'
    );
  } else if (!ffmpeg.nvenc && ffmpeg.available) {
    notes.push('NVENC unavailable; using CPU libx264 for video encoding.');
  }

  return {
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.arch()}`,
    lanIps: getLanIps(),
    cpu: {
      model: cpus[0]?.model?.trim() || 'Unknown CPU',
      cores: cpus.length,
    },
    memory: {
      totalGB: totalMemGB,
      freeGB: freeMemGB,
    },
    gpus,
    tools: {
      node: nodeRes.ok ? nodeRes.stdout : null,
      python: pythonRes.ok ? (pythonRes.stdout || pythonRes.stderr) : null,
      tar: tarRes.ok ? tarRes.stdout.split(/\r?\n/)[0] : null,
      ffmpeg,
    },
    renderHints: {
      recommendedEncoder,
      isLowVram,
      recommendedConcurrency: isLowVram
        ? 1
        : Math.max(2, Math.floor(cpus.length / 2)),
      recommendedGl: process.platform === 'win32' ? 'angle' : 'egl',
      chromiumFlags: [
        '--use-gl=angle',
        '--use-angle=d3d11',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--disable-dev-shm-usage',
      ],
      notes,
    },
  };
}
