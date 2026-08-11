/**
 * Vercel entry point.
 *
 * server.js exports the Express app and only starts a listener when run
 * directly (it checks VERCEL), so importing it here is safe — Vercel invokes
 * the exported app as the function handler.
 */
import app from '../server.js';

export default app;
