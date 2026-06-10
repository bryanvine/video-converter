import fs from 'node:fs/promises';
import path from 'node:path';

const jobs = new Map();
let active = 0;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT_JOBS || 2);
const JOB_TTL_MS = Number(process.env.JOB_TTL_MS || 60 * 60 * 1000); // 1 hour
const queue = [];

export function createJob(id, inputPath, originalName, opts) {
  const job = {
    id,
    state: 'queued',
    progress: 0,
    message: 'Queued',
    inputPath,
    originalName,
    opts,
    outputPath: null,
    outputName: null,
    outputSize: null,
    error: null,
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  return job;
}

export function getJob(id) {
  return jobs.get(id);
}

export function listJobs() {
  return [...jobs.values()];
}

export function updateJob(id, patch) {
  const j = jobs.get(id);
  if (!j) return;
  Object.assign(j, patch);
}

export async function runJob(id, runner) {
  const job = jobs.get(id);
  if (!job) return;
  if (active >= MAX_CONCURRENT) {
    queue.push(id);
    job.message = `Waiting in queue (${queue.length} ahead)`;
    return;
  }
  active++;
  job.state = 'running';
  job.message = 'Starting…';
  try {
    await runner(job);
    if (job.state !== 'failed') {
      job.state = 'done';
      job.progress = 1;
      job.message = 'Complete';
    }
  } catch (err) {
    job.state = 'failed';
    job.error = err.message || String(err);
    job.message = 'Failed';
    console.error(`[job ${id}] failed: ${job.error}`);
  } finally {
    active--;
    const next = queue.shift();
    if (next) {
      const nextJob = jobs.get(next);
      if (nextJob && nextJob._runner) {
        runJob(next, nextJob._runner);
      }
    }
  }
}

export function enqueueJob(id, runner) {
  const job = jobs.get(id);
  if (!job) return;
  job._runner = runner;
  if (active >= MAX_CONCURRENT) {
    queue.push(id);
    job.message = `Waiting in queue (${queue.length} ahead)`;
  } else {
    runJob(id, runner);
  }
}

async function safeUnlink(p) {
  if (!p) return;
  try { await fs.unlink(p); } catch {}
}

export async function cleanupJob(id) {
  const j = jobs.get(id);
  if (!j) return;
  await safeUnlink(j.inputPath);
  await safeUnlink(j.outputPath);
  jobs.delete(id);
}

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.resolve('data/uploads');
const OUTPUT_DIR = process.env.OUTPUT_DIR || path.resolve('data/output');

export function startReaper() {
  setInterval(async () => {
    const now = Date.now();
    for (const j of jobs.values()) {
      if (now - j.createdAt > JOB_TTL_MS) {
        await cleanupJob(j.id);
      }
    }
    // Also sweep files past TTL with no live job — a restart wipes the job
    // map, which would otherwise orphan its files forever.
    for (const dir of [UPLOAD_DIR, OUTPUT_DIR]) {
      let entries = [];
      try { entries = await fs.readdir(dir); } catch { continue; }
      for (const e of entries) {
        const p = path.join(dir, e);
        try {
          const st = await fs.stat(p);
          if (now - st.mtimeMs > JOB_TTL_MS) await fs.unlink(p);
        } catch {}
      }
    }
  }, 5 * 60 * 1000).unref();
}

export async function diskUsage(dir) {
  let total = 0;
  try {
    const entries = await fs.readdir(dir);
    for (const e of entries) {
      try {
        const s = await fs.stat(path.join(dir, e));
        total += s.size;
      } catch {}
    }
  } catch {}
  return total;
}
