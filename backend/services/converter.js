import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { updateJob } from './jobs.js';

const FFMPEG = process.env.FFMPEG_BIN || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_BIN || 'ffprobe';

// Minimum video bitrate (kbps). Below this, video becomes unwatchable.
const MIN_VIDEO_BITRATE_KBPS = 150;

// Audio bitrate (kbps) used in our pipeline.
const AUDIO_BITRATE_KBPS = 96;

// Safety margin: aim for target * 0.92 to leave headroom for the well-known
// 2-pass overshoot (encoder ceiling rounding, container overhead, audio VBR drift).
// This means a 50 MB target lands around 46 MB — safely under hard caps like
// Outschool's 50 MB upload limit.
const SIZE_SAFETY = 0.92;

export function ffprobe(inputPath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      '-show_entries', 'format=duration,size:stream=codec_type,codec_name,width,height,r_frame_rate,bit_rate',
      '-of', 'json',
      inputPath,
    ];
    const proc = spawn(FFPROBE, args);
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffprobe failed: ${err || code}`));
      try {
        const data = JSON.parse(out);
        const videoStream = (data.streams || []).find((s) => s.codec_type === 'video');
        const audioStream = (data.streams || []).find((s) => s.codec_type === 'audio');
        resolve({
          duration: parseFloat(data.format?.duration || '0'),
          size: parseInt(data.format?.size || '0', 10),
          width: videoStream?.width || 0,
          height: videoStream?.height || 0,
          fps: parseFps(videoStream?.r_frame_rate),
          videoCodec: videoStream?.codec_name || null,
          audioCodec: audioStream?.codec_name || null,
          hasAudio: !!audioStream,
        });
      } catch (e) {
        reject(new Error(`ffprobe parse failed: ${e.message}`));
      }
    });
  });
}

function parseFps(rate) {
  if (!rate) return 30;
  const [num, den] = rate.split('/').map(Number);
  if (!den) return num || 30;
  return num / den;
}

function bitrateForTargetSize(targetSizeBytes, durationSec, hasAudio) {
  const audioKbps = hasAudio ? AUDIO_BITRATE_KBPS : 0;
  const totalKbps = (targetSizeBytes * 8 * SIZE_SAFETY) / 1000 / durationSec;
  const videoKbps = Math.floor(totalKbps - audioKbps);
  return { videoKbps, audioKbps };
}

// Heuristic: choose output resolution & fps based on target bitrate to keep visual quality acceptable.
function chooseScaleAndFps(videoKbps, srcWidth, srcHeight, srcFps) {
  // Bitrate ladders (kbps -> max long-edge resolution)
  let maxLongEdge;
  if (videoKbps >= 4500) maxLongEdge = 1920;
  else if (videoKbps >= 2200) maxLongEdge = 1280;
  else if (videoKbps >= 1100) maxLongEdge = 854;
  else if (videoKbps >= 600) maxLongEdge = 640;
  else maxLongEdge = 480;

  const longEdge = Math.max(srcWidth, srcHeight);
  let scale = null;
  if (longEdge > maxLongEdge) {
    if (srcWidth >= srcHeight) {
      scale = `scale=${maxLongEdge}:-2`;
    } else {
      scale = `scale=-2:${maxLongEdge}`;
    }
  }

  let fps = srcFps;
  if (videoKbps < 500 && srcFps > 24) fps = 24;
  else if (videoKbps < 1200 && srcFps > 30) fps = 30;

  return { scale, fps: Math.round(fps) };
}

function buildFilter(scale, fps) {
  const parts = [];
  if (scale) parts.push(scale);
  if (fps) parts.push(`fps=${fps}`);
  return parts.join(',');
}

function parseTimeToSec(t) {
  if (!t) return 0;
  const [hh, mm, ss] = t.split(':');
  return (parseInt(hh, 10) || 0) * 3600 + (parseInt(mm, 10) || 0) * 60 + parseFloat(ss || '0');
}

function runFfmpeg(args, onProgress) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args);
    let stderr = '';
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      if (stderr.length > 16384) stderr = stderr.slice(-8192);
      if (onProgress) {
        const m = s.match(/time=(\d{2}:\d{2}:\d{2}\.\d+)/);
        if (m) onProgress(parseTimeToSec(m[1]));
      }
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) return resolve();
      reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-1200)}`));
    });
  });
}

// H.265 squeezes ~25-40% more out of the same bitrate, so we let the heuristic
// allow a higher resolution for a given target bitrate.
function chooseScaleAndFpsH265(videoKbps, srcWidth, srcHeight, srcFps) {
  let maxLongEdge;
  if (videoKbps >= 3000) maxLongEdge = 1920;
  else if (videoKbps >= 1500) maxLongEdge = 1280;
  else if (videoKbps >= 750) maxLongEdge = 854;
  else if (videoKbps >= 400) maxLongEdge = 640;
  else maxLongEdge = 480;

  const longEdge = Math.max(srcWidth, srcHeight);
  let scale = null;
  if (longEdge > maxLongEdge) {
    if (srcWidth >= srcHeight) scale = `scale=${maxLongEdge}:-2`;
    else scale = `scale=-2:${maxLongEdge}`;
  }

  let fps = srcFps;
  if (videoKbps < 350 && srcFps > 24) fps = 24;
  else if (videoKbps < 900 && srcFps > 30) fps = 30;

  return { scale, fps: Math.round(fps) };
}

const CODECS = {
  h264: {
    name: 'H.264',
    encoder: 'libx264',
    preset: 'medium',
    minBitrate: MIN_VIDEO_BITRATE_KBPS,
    chooser: chooseScaleAndFps,
    passlogExts: ['-0.log', '-0.log.mbtree', '.log', '.log.mbtree'],
    pass1Extra: () => [],
    pass2Extra: () => [],
  },
  h265: {
    name: 'H.265',
    encoder: 'libx265',
    preset: 'medium',
    // x265 sustains quality at lower bitrates than x264; floor 110 kbps.
    minBitrate: 110,
    chooser: chooseScaleAndFpsH265,
    // x265 writes its own stats file path via -x265-params
    passlogExts: ['', '.cutree'],
    pass1Extra: (passLog) => ['-x265-params', `pass=1:stats=${passLog}:slow-firstpass=0`],
    pass2Extra: (passLog) => ['-x265-params', `pass=2:stats=${passLog}`],
  },
};

export async function compressToTargetSize(job) {
  const targetMB = Math.max(1, Math.min(2000, Number(job.opts.targetMB) || 50));
  const targetBytes = targetMB * 1024 * 1024;
  const codecKey = (job.opts.codec === 'h265') ? 'h265' : 'h264';
  const codec = CODECS[codecKey];

  updateJob(job.id, { message: 'Inspecting input…', progress: 0.02 });
  const probe = await ffprobe(job.inputPath);
  if (!probe.duration || probe.duration < 0.5) {
    throw new Error('Could not read input duration. The file may be corrupt or not a video.');
  }

  const { videoKbps, audioKbps } = bitrateForTargetSize(targetBytes, probe.duration, probe.hasAudio);
  if (videoKbps < codec.minBitrate) {
    throw new Error(
      `Target ${targetMB}MB is too small for a ${probe.duration.toFixed(0)}s video — ` +
      `would need <${videoKbps}kbps video. Try a larger target or trim the video first.`
    );
  }

  const { scale, fps } = codec.chooser(videoKbps, probe.width, probe.height, probe.fps);
  const filter = buildFilter(scale, fps);

  const passLog = path.join(path.dirname(job.outputPath), `pass-${job.id}`);

  const commonV = [
    '-c:v', codec.encoder,
    '-preset', codec.preset,
    '-b:v', `${videoKbps}k`,
    '-maxrate', `${Math.floor(videoKbps * 1.45)}k`,
    '-bufsize', `${videoKbps * 2}k`,
    '-pix_fmt', 'yuv420p',
  ];
  if (filter) commonV.push('-vf', filter);

  updateJob(job.id, { message: `Pass 1/2 (${codec.name}, ~${videoKbps}kbps)…`, progress: 0.05 });

  // Pass 1
  const pass1Args = [
    '-y',
    '-i', job.inputPath,
    ...commonV,
    ...(codecKey === 'h264' ? ['-pass', '1', '-passlogfile', passLog] : []),
    ...codec.pass1Extra(passLog),
    '-an',
    '-f', codecKey === 'h264' ? 'mp4' : 'null',
    process.platform === 'win32' ? 'NUL' : '/dev/null',
  ];
  await runFfmpeg(pass1Args, (sec) => {
    const p = 0.05 + Math.min(0.5, (sec / probe.duration) * 0.5);
    updateJob(job.id, { progress: p, message: `Pass 1/2 (${codec.name}) — ${Math.floor((sec / probe.duration) * 100)}%` });
  });

  updateJob(job.id, { message: `Pass 2/2 (${codec.name})…`, progress: 0.55 });

  // Pass 2
  const pass2Args = [
    '-y',
    '-i', job.inputPath,
    ...commonV,
    ...(codecKey === 'h264' ? ['-pass', '2', '-passlogfile', passLog] : []),
    ...codec.pass2Extra(passLog),
  ];
  if (codecKey === 'h265') {
    pass2Args.push('-tag:v', 'hvc1'); // Required for QuickTime / Apple playback
  }
  if (probe.hasAudio) {
    pass2Args.push('-c:a', 'aac', '-b:a', `${audioKbps}k`);
  } else {
    pass2Args.push('-an');
  }
  pass2Args.push('-movflags', '+faststart', job.outputPath);

  await runFfmpeg(pass2Args, (sec) => {
    const p = 0.55 + Math.min(0.42, (sec / probe.duration) * 0.42);
    updateJob(job.id, { progress: p, message: `Pass 2/2 (${codec.name}) — ${Math.floor((sec / probe.duration) * 100)}%` });
  });

  // Clean up pass-log artifacts
  for (const ext of codec.passlogExts) {
    try { await fs.unlink(passLog + ext); } catch {}
  }

  const stat = await fs.stat(job.outputPath);
  updateJob(job.id, {
    progress: 1,
    outputSize: stat.size,
    message: `Done — ${(stat.size / 1024 / 1024).toFixed(1)}MB`,
  });
}
