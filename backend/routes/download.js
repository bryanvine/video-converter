import { Router } from 'express';
import path from 'node:path';
import { getJob } from '../services/jobs.js';
import { apiLimiter } from '../middleware/rateLimit.js';

const router = Router();

router.get('/api/download/:id', apiLimiter, (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.state !== 'done') return res.status(409).json({ error: `Job is ${job.state}` });
  if (!job.outputPath) return res.status(404).json({ error: 'Output missing' });

  res.download(path.resolve(job.outputPath), job.outputName || 'output.mp4', (err) => {
    if (err && !res.headersSent) {
      res.status(500).json({ error: 'Download failed' });
    }
  });
});

export default router;
