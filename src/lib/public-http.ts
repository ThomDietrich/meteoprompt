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

/**
 * Seconds a response may be reused. Shorter than the station's 5-minute archive
 * interval on purpose: a consumer polling on its own schedule should never wait
 * minutes for a reading that has already arrived.
 */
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
    "Access-Control-Allow-Headers": "If-None-Match, If-Modified-Since",
    "Access-Control-Expose-Headers": "ETag, Last-Modified",
    // Data files belong in other people's pages, not in a search index.
    "X-Robots-Tag": "noindex",
  });
  if (lastModified) headers.set("Last-Modified", lastModified);
  return headers;
}

/**
 * Is the consumer's cached copy still current according to `If-Modified-Since`?
 * Per RFC 9110 §13.1.3 this is only consulted when `If-None-Match` is absent.
 * Compared at second granularity, because `Last-Modified` has no sub-second part.
 */
function notModifiedSince(req: Request, observedAt: string | null): boolean {
  if (req.headers.has("if-none-match")) return false;
  const since = req.headers.get("if-modified-since");
  if (!since || !observedAt) return false;
  const sinceMs = Date.parse(since);
  const observedMs = Date.parse(observedAt);
  if (Number.isNaN(sinceMs) || Number.isNaN(observedMs)) return false;
  // Drop the sub-second part of the observation before comparing.
  return Math.floor(observedMs / 1000) * 1000 <= sinceMs;
}

/**
 * Send `body`, or `304 Not Modified` when the consumer already has this snapshot
 * (`If-None-Match`, else `If-Modified-Since`). `observedAt` becomes `Last-Modified`.
 *
 * `etagSource` is what the tag is computed over, and defaults to the body. Pass
 * it explicitly whenever the body contains something that changes per REQUEST
 * rather than per snapshot (a "generated at" clock, say) — otherwise every
 * response carries a fresh tag and the 304 can never fire.
 */
export function publicResponse(
  req: Request,
  body: string,
  contentType: string,
  observedAt: string | null,
  etagSource: string = body,
): Response {
  const etag = etagFor(etagSource);
  const lastModified =
    observedAt && !Number.isNaN(Date.parse(observedAt))
      ? new Date(observedAt).toUTCString()
      : null;
  const headers = publicHeaders(contentType, etag, lastModified);

  if (matchesEtag(req, etag) || notModifiedSince(req, observedAt)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
}

/**
 * CORS preflight. Only the access-control headers belong here — an entity tag or
 * a cache directive on a 204 preflight means nothing. `Max-Age` does: without it
 * a browser re-flights before every conditional poll, since `If-None-Match` is
 * not a CORS-safelisted request header.
 */
export function publicOptions(): Response {
  return new Response(null, {
    status: 204,
    headers: new Headers({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "If-None-Match, If-Modified-Since",
      "Access-Control-Max-Age": "86400",
    }),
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

/**
 * What an anonymous caller is told when a query fails: a code, never the
 * underlying message. These three URLs are public and CORS-open; InfluxDB
 * transport errors carry the internal host and port, and a Flux error echoes
 * the query with the bucket name in it. The detail goes to the server log.
 */
export function publicErrorBody(status: number): { error: string } {
  return { error: status === 503 ? "unavailable" : "data_error" };
}
