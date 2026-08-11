/**
 * Access control for a 3-4 person app on a public URL.
 *
 * The threat model is narrow but real: once the URL is public, anyone who finds
 * it can burn Azure and Gemini quota. This is not protecting secrets — it is
 * protecting a metered spend. So the bar is "cheap to use, expensive to abuse",
 * not full authentication infrastructure.
 *
 * A 4-digit PIN is only 10,000 combinations, which is weak on its own. What
 * makes it adequate here is the lockout below: at 5 attempts per 15 minutes,
 * exhausting the space takes weeks, and the URL itself is unguessable.
 */

import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';

export const SESSION_COOKIE = 'va_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days — these users must not be re-prompted often

// ---------------------------------------------------------------------------
// Signed session tokens
// ---------------------------------------------------------------------------

function sign(payload, secret) {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function createToken(secret) {
  const payload = `${Date.now() + SESSION_TTL_MS}.${randomBytes(9).toString('base64url')}`;
  return `${payload}.${sign(payload, secret)}`;
}

export function verifyToken(token, secret) {
  if (typeof token !== 'string') return false;

  const lastDot = token.lastIndexOf('.');
  if (lastDot < 1) return false;

  const payload = token.slice(0, lastDot);
  const provided = token.slice(lastDot + 1);
  const expected = sign(payload, secret);

  // Compare in constant time; equal-length buffers are required.
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;

  const expiry = Number(payload.split('.')[0]);
  return Number.isFinite(expiry) && Date.now() < expiry;
}

/** Constant-time PIN check, so response timing never leaks digits. */
export function pinMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function parseCookies(header) {
  const out = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

/**
 * Sliding-window counter, in memory.
 *
 * NOTE for serverless: each instance keeps its own counters, so limits are
 * per-instance rather than global. For a handful of users that is fine — it
 * still blocks a single attacker hammering one instance — but it is not a
 * hard global guarantee. A shared store (Upstash/Redis) would be, if this ever
 * grows past family use.
 */
export function createRateLimiter({ windowMs, max }) {
  const hits = new Map();

  // Keep the map from growing without bound on a long-lived server.
  const sweep = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, times] of hits) {
      const kept = times.filter((t) => t > cutoff);
      if (kept.length) hits.set(key, kept);
      else hits.delete(key);
    }
  }, windowMs).unref?.();
  void sweep;

  return function check(key) {
    const now = Date.now();
    const cutoff = now - windowMs;
    const times = (hits.get(key) || []).filter((t) => t > cutoff);

    if (times.length >= max) {
      const retryAfter = Math.ceil((times[0] + windowMs - now) / 1000);
      return { allowed: false, retryAfter };
    }

    times.push(now);
    hits.set(key, times);
    return { allowed: true, remaining: max - times.length };
  };
}

/** Best-effort client identity. Trusts Vercel's proxy header when present. */
export function clientKey(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

// ---------------------------------------------------------------------------
// Response headers
// ---------------------------------------------------------------------------

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  // Responses are played from blob: URLs, and the iOS unlock clip is a data: URI.
  "media-src 'self' blob: data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function securityHeaders(_req, res, next) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'microphone=(self), geolocation=(), camera=()');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
}
