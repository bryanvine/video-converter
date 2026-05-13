import rateLimit from 'express-rate-limit';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function keyByIp(req) {
  // Honor X-Forwarded-For when set by a trusted upstream (cloudflared sets it).
  const fwd = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.ip;
}

// Upload throttle: limited new uploads per IP per hour.
export const uploadLimiter = rateLimit({
  windowMs: HOUR,
  max: Number(process.env.RATE_UPLOADS_PER_HOUR || 10),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: keyByIp,
  message: { error: 'Too many uploads from this IP. Try again later.' },
});

// Daily cap: prevent sustained abuse.
export const dailyLimiter = rateLimit({
  windowMs: DAY,
  max: Number(process.env.RATE_UPLOADS_PER_DAY || 30),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: keyByIp,
  message: { error: 'Daily upload limit reached for this IP.' },
});

// Generic API throttle: protects job-status / download endpoints from polling abuse.
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_API_PER_MIN || 240),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: keyByIp,
});
