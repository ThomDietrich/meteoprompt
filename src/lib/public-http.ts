import "server-only";

/**
 * spec-18 — the HTTP contract shared by every public data endpoint.
 *
 * One place for the behaviour a well-behaved open-data endpoint owes its
 * consumers: conditional requests (ETag → 304, so a 5-minute poll costs almost
 * nothing), a cache window that matches the station's 5-minute archive interval,
 * permissive CORS for browser-side use, and `noindex` so measurement files do
 * not end up in search results.
 */

import { createHash } from "node:crypto";

/** Seconds a response may be reused — matches the station's archive interval. */
const MAX_AGE_S = 60;
/** Seconds a stale response may still be served while revalidating. */
const STALE_WHILE_REVALIDATE_S = 300;

/** Strong ETag over the exact bytes we are about to send. */
export function etagFor(body: string): string {
  return `"${createHash("sha1").update(body).digest("base64url")}"`;
}

/**
 * Does the request's `If-None-Match` match this ETag? Handles a comma-separated
 * list, the `W/` weak prefix and `*`, per RFC 9110.
 */
export function matchesEtag(req: Request, etag: string): boolean {
  const header = req.headers.get("if-none-match");
  if (!header) return false;
  if (header.trim() === "*") return true;
  const bare = (tag: string) => tag.trim().replace(/^W\//, "");
  return header.split(",").some((tag) => bare(tag) === bare(etag));
}

/** Headers every public endpoint sends, conditional-request bits included. */
export function publicHeaders(
  contentType: string,
  etag: string,
  lastModified: string | null,
): Headers {
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": `public, max-age=${MAX_AGE_S}, s-maxage=${MAX_AGE_S}, stale-while-revalidate=${STALE_WHILE_REVALIDATE_S}`,
    ETag: etag,
    // Open measurement data: readable from any site's JavaScript.
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "If-None-Match",
    "Access-Control-Expose-Headers": "ETag, Last-Modified",
    // Data files belong in other people's pages, not in a search index.
    "X-Robots-Tag": "noindex",
  });
  if (lastModified) headers.set("Last-Modified", lastModified);
  return headers;
}

/**
 * Send `body`, or `304 Not Modified` when the consumer already has these bytes.
 * `observedAt` (ISO) becomes `Last-Modified`, so `If-Modified-Since` works too.
 */
export function publicResponse(
  req: Request,
  body: string,
  contentType: string,
  observedAt: string | null,
): Response {
  const etag = etagFor(body);
  const lastModified =
    observedAt && !Number.isNaN(Date.parse(observedAt))
      ? new Date(observedAt).toUTCString()
      : null;
  const headers = publicHeaders(contentType, etag, lastModified);

  if (matchesEtag(req, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
}

/** CORS preflight — same allowances as the real response. */
export function publicOptions(): Response {
  return new Response(null, {
    status: 204,
    headers: publicHeaders("text/plain; charset=utf-8", '""', null),
  });
}

/**
 * Map a failed data resolution to a response. Missing configuration is a 503
 * (the deployment is not ready), anything else a 500 — same split as /api/now.
 */
export function publicErrorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  return /Missing InfluxDB configuration/.test(message) ? 503 : 500;
}
