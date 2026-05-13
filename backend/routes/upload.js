import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs/promises';
import { nanoid } from 'nanoid';
import { createJob, enqueueJob, diskUsage } from '../services/jobs.js';
import { compressToTargetSize } from '../services/converter.js';
import { uploadLimiter, dailyLimiter } from '../middleware/rateLimit.js';

const router = Router();

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.resolve('data/uploads');
const OUTPUT_DIR = process.env.OUTPUT_DIR || path.resolve('data/output');
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 2 * 1024 * 1024 * 1024); // 2GB
const TOTAL_DISK_CAP = Number(process.env.TOTAL_DISK_CAP_BYTES || 20 * 1024 * 1024 * 1024); // 20GB

await fs.mkdir(UPLOAD_DIR, { recursive: true });
await fs.mkdir(OUTPUT_DIR, { recursive: true });

const ALLOWED_EXT = new Set([
  '.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', '.wmv', '.flv',
  '.mpg', '.mpeg', '.3gp', '.ts', '.mts', '.m2ts', '.ogv',
]);

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.bin';
    cb(null, `${nanoid(12)}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) {
      return cb(new Error(`Unsupported file type: ${ext}. Supported: ${[...ALLOWED_EXT].join(', ')}`));
    }
    cb(null, true);
  },
});

async function checkDiskSpace(req, res, next) {
  const used = (await diskUsage(UPLOAD_DIR)) + (await diskUsage(OUTPUT_DIR));
  if (used > TOTAL_DISK_CAP) {
    return res.status(503).json({ error: 'Server is temporarily out of disk space. Please retry shortly.' });
  }
  next();
}

router.post(
  '/api/upload',
  uploadLimiter,
  dailyLimiter,
  checkDiskSpace,
  (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({
            error: `File exceeds ${(MAX_UPLOAD_BYTES / 1024 / 1024 / 1024).toFixed(1)}GB limit.`,
          });
        }
        return res.status(400).json({ error: err.message });
      }
      next();
    });
  },
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

    const targetMB = parseInt(req.body.targetMB, 10) || 50;
    if (targetMB < 1 || targetMB > 2000) {
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(400).json({ error: 'targetMB must be between 1 and 2000.' });
    }
    const codec = req.body.codec === 'h265' ? 'h265' : 'h264';

    const id = nanoid(12);
    const baseName = path.parse(req.file.originalname).name.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'video';
    const outputName = `${baseName}-compressed.mp4`;
    const outputPath = path.join(OUTPUT_DIR, `${id}.mp4`);

    const job = createJob(id, req.file.path, req.file.originalname, { targetMB, codec });
    job.outputPath = outputPath;
    job.outputName = outputName;

    enqueueJob(id, compressToTargetSize);

    res.json({
      jobId: id,
      originalName: req.file.originalname,
      inputSize: req.file.size,
      targetMB,
      codec,
    });
  }
);

export default router;
