/**
 * Local API protections (owner amendment 2026-11-28). The server binds to 127.0.0.1, but any website
 * open in a browser on this machine can still send requests to it, so:
 * - every request (API, SSE, static) must carry Host `127.0.0.1:<port>` or `localhost:<port>`
 *   (defeats DNS rebinding) → else 421;
 * - a request carrying a foreign `Origin` is refused → 403;
 * - every mutating request (anything but GET/HEAD) needs an allowed `Origin` AND header
 *   `X-Atrium-Token` equal to the per-launch control token (constant-time compare) → else 403.
 * The token reaches the UI only inside the served HTML page (`<meta name="atrium-token">`), never
 * through a JSON endpoint.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

export const TOKEN_HEADER = "x-atrium-token";
export const TOKEN_META = "atrium-token";

/** A fresh 32-byte token per launch; `ATRIUM_DEV_TOKEN` (≥32 url-safe chars) pins it for the Vite dev page. */
export function resolveControlToken(env: Record<string, string | undefined>): string {
  const dev = env.ATRIUM_DEV_TOKEN;
  if (dev !== undefined && dev !== "") {
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(dev)) throw new Error("ATRIUM_DEV_TOKEN must be 32-256 characters of [A-Za-z0-9_-]");
    return dev;
  }
  return randomBytes(32).toString("hex");
}

const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1):([1-9]\d{0,4})$/;

/** Extra allowed origins for the Vite dev server (`ATRIUM_DEV_ORIGIN`, comma-separated). Loopback http only. */
export function resolveDevOrigins(env: Record<string, string | undefined>): string[] {
  const raw = env.ATRIUM_DEV_ORIGIN;
  if (!raw) return [];
  const out = raw.split(",").map((s) => s.trim()).filter(Boolean);
  for (const o of out) {
    if (!LOOPBACK_ORIGIN.test(o)) throw new Error(`ATRIUM_DEV_ORIGIN entries must look like http://localhost:<port>: ${o}`);
  }
  return out;
}

/** Insert (or replace) `<meta name="atrium-token">` in an HTML document. Exported for the Vite dev plugin. */
export function injectTokenMeta(html: string, token: string): string {
  const tag = `<meta name="${TOKEN_META}" content="${escapeAttr(token)}">`;
  const existing = /<meta\s+name="atrium-token"[^>]*>/i;
  if (existing.test(html)) return html.replace(existing, tag);
  const i = html.search(/<\/head>/i);
  return i >= 0 ? html.slice(0, i) + tag + html.slice(i) : tag + html;
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function digest(s: string): Buffer {
  return createHash("sha256").update(s, "utf8").digest();
}

/** Constant-time token comparison (hashing first makes the lengths equal). */
export function tokenMatches(given: unknown, token: string): boolean {
  if (typeof given !== "string" || given.length === 0) return false;
  return timingSafeEqual(digest(given), digest(token));
}

export interface GuardOptions {
  /** The port the server is reachable on (resolved lazily: 0 means "whatever listen() picked"). */
  port: () => number;
  token: string;
  devOrigins: string[];
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

/** Fastify onRequest hook enforcing Host, Origin and control-token rules. */
export function makeGuard(o: GuardOptions) {
  return async function guard(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const port = o.port();
    const host = String(req.headers.host ?? "").toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      req.log.warn({ host }, "rejected request: bad Host");
      await reply.code(421).send({ error: "misdirected request: bad Host header" });
      return reply;
    }
    const allowed = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...o.devOrigins]);
    const origin = req.headers.origin;
    if (origin !== undefined && !allowed.has(origin.toLowerCase())) {
      req.log.warn({ origin }, "rejected request: foreign Origin");
      await reply.code(403).send({ error: "forbidden: foreign Origin" });
      return reply;
    }
    if (SAFE_METHODS.has(req.method)) return;
    if (origin === undefined) {
      req.log.warn("rejected mutation: missing Origin");
      await reply.code(403).send({ error: "forbidden: Origin required" });
      return reply;
    }
    if (!tokenMatches(req.headers[TOKEN_HEADER], o.token)) {
      req.log.warn("rejected mutation: missing or wrong control token");
      await reply.code(403).send({ error: "forbidden: missing or invalid control token" });
      return reply;
    }
  };
}
