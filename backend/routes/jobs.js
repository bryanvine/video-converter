import { Router } from 'express';
import { getJob, cleanupJob } from '../services/jobs.js';
import { apiLimiter } from '../middleware/rateLimit.js';

const router = Router();

router.get('/api/jobs/:id', apiLimiter, (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({
    id: job.id,
    state: job.state,
    progress: job.progress,
    message: job.message,
    error: job.error,
    inputSize: null,
    outputSize: job.outputSize,
    outputName: job.outputName,
    originalName: job.originalName,
    opts: job.opts,
  });
});

router.delete('/api/jobs/:id', apiLimiter, async (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  await cleanupJob(req.params.id);
  res.json({ ok: true });
});

export default router;
