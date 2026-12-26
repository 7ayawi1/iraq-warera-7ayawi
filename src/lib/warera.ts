import { createHmac, timingSafeEqual } from "node:crypto";

export const WARERA_TRPC = process.env.WARERA_TRPC_URL || "https://api2.warera.io/trpc";

/** Origin used for heavy aggregation endpoints that are not re-implemented locally. */
export const UPSTREAM_ORIGIN = (process.env.UPSTREAM_ORIGIN || "https://warera.ai.studio").replace(/\/$/, "");

export function serverKey(): string {
  return (process.env.WARERA_API_KEY || "").trim();
}

/** API key priority: key sent by the user's browser, then the server key. */
export function pickKey(req: Request): string {
  const h = req.headers;
  return (h.get("x-api-key") || h.get("x-warera-key") || serverKey() || "").trim();
}

export function upstreamHeaders(key: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (key) headers["X-API-Key"] = key;
  return headers;
}

export async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = 25000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal, cache: "no-store" });
  } finally {
    clearTimeout(timer);
  }
}

/** Run async tasks with limited concurrency, keeping result order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Tiny in-memory TTL cache (per server instance). */
const cache = new Map<string, { exp: number; value: unknown }>();
export function cacheGet<T>(key: string): T | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.exp < Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return hit.value as T;
}
export function cacheSet(key: string, value: unknown, ttlMs: number) {
  if (cache.size > 20000) cache.clear();
  cache.set(key, { exp: Date.now() + ttlMs, value });
}

/* ---------- admin token helpers ---------- */
function secret() {
  return process.env.ADMIN_TOKEN_SECRET || process.env.ADMIN_PASSCODE || "skospy-dev-secret";
}
export function signAdminToken(): string {
  const payload = Buffer.from(JSON.stringify({ r: "admin", exp: Date.now() + 12 * 3600 * 1000 })).toString("base64url");
  const sig = createHmac("sha256", secret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}
export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
