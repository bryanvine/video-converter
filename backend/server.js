import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import uploadRouter from './routes/upload.js';
import jobsRouter from './routes/jobs.js';
import downloadRouter from './routes/download.js';
import { startReaper } from './services/jobs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.SERVER_PORT || 21000);

// Behind cloudflared / reverse proxy
app.set('trust proxy', 1);

app.use(express.json({ limit: '64kb' }));
app.use(express.urlencoded({ extended: false, limit: '64kb' }));

app.use(uploadRouter);
app.use(jobsRouter);
app.use(downloadRouter);

app.get('/healthz', (_req, res) => res.json({ ok: true }));

app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  setHeaders: (res, p) => {
    if (p.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));

app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err);
  if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
});

startReaper();

app.listen(PORT, () => {
  console.log(`converter listening on :${PORT}`);
});
