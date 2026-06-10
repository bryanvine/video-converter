import { Router } from 'express';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { nanoid } from 'nanoid';
import { createJob, enqueueJob, diskUsage } from '../services/jobs.js';
import { compressToTargetSize } from '../services/converter.js';
import { uploadLimiter, dailyLimiter, apiLimiter } from '../middleware/rateLimit.js';

const router = Router();

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.resolve('data/uploads');
const OUTPUT_DIR = process.env.OUTPUT_DIR || path.resolve('data/output');
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 2 * 1024 * 1024 * 1024); // 2GB
const TOTAL_DISK_CAP = Number(process.env.TOTAL_DISK_CAP_BYTES || 20 * 1024 * 1024 * 1024); // 20GB

// Uploads arrive in chunks because the Cloudflare tunnel rejects any single
// HTTP request body over 100 MB (free plan). 16 MB stays far under that and
// keeps each request short enough for slow uplinks.
const CHUNK_BYTES = Number(process.env.UPLOAD_CHUNK_BYTES || 16 * 1024 * 1024);
const SESSION_IDLE_MS = 30 * 60 * 1000;

await fs.mkdir(UPLOAD_DIR, { recursive: true });
await fs.mkdir(OUTPUT_DIR, { recursive: true });

const ALLOWED_EXT = new Set([
  '.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', '.wmv', '.flv',
  '.mpg', '.mpeg', '.3gp', '.ts', '.mts', '.m2ts', '.ogv',
]);

// uploadId -> in-flight chunked upload session
const sessions = new Map();

// Sweep abandoned partial uploads (browser closed mid-upload, etc.)
setInterval(async () => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (now - s.lastActivity > SESSION_IDLE_MS) {
      sessions.delete(s.id);
      await fs.unlink(s.partPath).catch(() => {});
    }
  }
}, 5 * 60 * 1000).unref();

function expectedChunkBytes(s, index) {
  return index === s.totalChunks - 1 ? s.size - index * CHUNK_BYTES : CHUNK_BYTES;
}

router.post('/api/upload/init', uploadLimiter, dailyLimiter, async (req, res) => {
  const { filename, size: rawSize, targetMB: rawTarget, codec: rawCodec } = req.body || {};

  const ext = path.extname(String(filename || '')).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    return res.status(400).json({ error: `Unsupported file type: ${ext || '(none)'}. Supported: ${[...ALLOWED_EXT].join(', ')}` });
  }
  const size = Number(rawSize);
  if (!Number.isInteger(size) || size < 1) {
    return res.status(400).json({ error: 'Missing or invalid file size.' });
  }
  if (size > MAX_UPLOAD_BYTES) {
    return res.status(413).json({ error: `File exceeds ${(MAX_UPLOAD_BYTES / 1024 / 1024 / 1024).toFixed(1)}GB limit.` });
  }
  const targetMB = parseInt(rawTarget, 10) || 50;
  if (targetMB < 1 || targetMB > 2000) {
    return res.status(400).json({ error: 'targetMB must be between 1 and 2000.' });
  }
  const codec = rawCodec === 'h265' ? 'h265' : 'h264';

  const used = (await diskUsage(UPLOAD_DIR)) + (await diskUsage(OUTPUT_DIR));
  if (used + size > TOTAL_DISK_CAP) {
    return res.status(503).json({ error: 'Server is temporarily out of disk space. Please retry shortly.' });
  }

  const id = nanoid(12);
  const session = {
    id,
    ext,
    originalName: String(filename),
    size,
    totalChunks: Math.ceil(size / CHUNK_BYTES),
    received: new Set(),
    partPath: path.join(UPLOAD_DIR, `${id}.part`),
    targetMB,
    codec,
    completed: false,
    lastActivity: Date.now(),
  };
  // Chunk writes open the file 'r+', so it has to exist up front.
  await fs.writeFile(session.partPath, Buffer.alloc(0));
  sessions.set(id, session);

  res.json({ uploadId: id, chunkBytes: CHUNK_BYTES, totalChunks: session.totalChunks });
});

router.post('/api/upload/chunk/:id/:index', apiLimiter, async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s || s.completed) {
    return res.status(404).json({ error: 'Upload session not found or expired. Start over.' });
  }
  const index = Number.parseInt(req.params.index, 10);
  if (!Number.isInteger(index) || index < 0 || index >= s.totalChunks) {
    return res.status(400).json({ error: 'Bad chunk index.' });
  }
  const expected = expectedChunkBytes(s, index);
  s.lastActivity = Date.now();

  // Positional write at index * CHUNK_BYTES — re-sending a chunk after a
  // network hiccup is idempotent even if the first attempt half-finished.
  let written = 0;
  const guard = new Transform({
    transform(chunk, _enc, cb) {
      written += chunk.length;
      if (written > expected) return cb(new Error('Chunk is larger than expected.'));
      cb(null, chunk);
    },
  });
  try {
    await pipeline(req, guard, createWriteStream(s.partPath, { flags: 'r+', start: index * CHUNK_BYTES }));
    if (written !== expected) throw new Error(`Chunk ${index} incomplete (${written} of ${expected} bytes).`);
  } catch (err) {
    if (!res.headersSent) res.status(400).json({ error: err.message || 'Chunk upload failed.' });
    return;
  }
  s.received.add(index);
  s.lastActivity = Date.now();
  res.json({ ok: true, received: s.received.size, totalChunks: s.totalChunks });
});

router.post('/api/upload/complete', apiLimiter, async (req, res) => {
  const s = sessions.get((req.body || {}).uploadId);
  if (!s || s.completed) {
    return res.status(404).json({ error: 'Upload session not found or expired. Start over.' });
  }
  if (s.received.size !== s.totalChunks) {
    return res.status(400).json({ error: `Upload incomplete (${s.received.size}/${s.totalChunks} chunks received).` });
  }
  s.completed = true;
  sessions.delete(s.id);

  const inputPath = path.join(UPLOAD_DIR, `${s.id}${s.ext}`);
  try {
    await fs.rename(s.partPath, inputPath);
  } catch {
    return res.status(500).json({ error: 'Could not finalize upload.' });
  }

  const baseName = path.parse(s.originalName).name.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'video';

  const job = createJob(s.id, inputPath, s.originalName, { targetMB: s.targetMB, codec: s.codec });
  job.outputPath = path.join(OUTPUT_DIR, `${s.id}.mp4`);
  job.outputName = `${baseName}-compressed.mp4`;

  enqueueJob(s.id, compressToTargetSize);

  res.json({
    jobId: s.id,
    originalName: s.originalName,
    inputSize: s.size,
    targetMB: s.targetMB,
    codec: s.codec,
  });
});

router.delete('/api/upload/:id', apiLimiter, async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Upload session not found.' });
  sessions.delete(s.id);
  await fs.unlink(s.partPath).catch(() => {});
  res.json({ ok: true });
});

export default router;
