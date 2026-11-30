/**
 * Station metadata for the PUBLIC data endpoints (spec-18).
 *
 * Deliberately environment-driven, never hard-coded: the repo is public, the
 * station stands in a private garden, and the published coordinates are a
 * deliberately imprecise point (village-level) — not the exact sensor mast.
 * Nothing here is invented: when a value is unset, it is omitted from the
 * payload rather than guessed.
 *
 * Pure (no server-only import) so the formatters and their unit tests can use it.
 */

import { siteName } from "@/lib/site";

export interface StationMeta {
  /** Short stable id used by consumers to key the station. */
  id: string;
  /** Human-readable station name. */
  name: string;
  /** Canonical public URL of the station page (empty when unset). */
  url: string;
  /** Published latitude in degrees — deliberately coarse. Null when unset. */
  latitude: number | null;
  /** Published longitude in degrees — deliberately coarse. Null when unset. */
  longitude: number | null;
  /** Station elevation in metres above sea level. Null when unset. */
  elevationM: number | null;
  /**
   * IANA zone the station's local day is measured in. NOT configurable: the
   * Flux queries truncate the day with a hardcoded `Europe/Berlin` preamble, so
   * an env override here would print timestamps in one zone while "rain today"
   * and the day extremes belonged to another.
   */
  timeZone: string;
  /** Free-text hardware/software description, or null. */
  hardware: string | null;
}

/**
 * The station's local calendar day (rain today, day extremes, realtime.txt
 * timestamps). Must stay in step with `TZ_PREAMBLE` in flux-helpers.ts, which
 * is what truncates the day inside the queries.
 */
export const DEFAULT_TIME_ZONE = "Europe/Berlin";

function str(name: string): string | null {
  const raw = process.env[name]?.trim();
  return raw ? raw : null;
}

function num(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolve the station metadata from the environment. Read per request (the app
 * renders dynamically), so a deployment can change it without a rebuild.
 */
export function stationMeta(): StationMeta {
  return {
    id: str("STATION_ID") ?? "station",
    name: str("STATION_NAME") ?? siteName(),
    url: str("STATION_URL") ?? "",
    latitude: num("STATION_LAT"),
    longitude: num("STATION_LON"),
    elevationM: num("STATION_ELEVATION_M"),
    timeZone: DEFAULT_TIME_ZONE,
    hardware: str("STATION_HARDWARE"),
  };
}

/** Licence under which the public readings are released (spec-18). */
export interface LicenseMeta {
  name: string;
  url: string;
  attribution: string;
}

/**
 * CC BY 4.0 — it encodes exactly what re-users are asked for anyway (name the
 * source, link back) and binds everyone downstream, not just the one person who
 * happened to write and ask.
 */
export function licenseMeta(station: StationMeta): LicenseMeta {
  const where = station.url ? ` (${station.url.replace(/^https?:\/\//, "")})` : "";
  return {
    name: "CC BY 4.0",
    url: "https://creativecommons.org/licenses/by/4.0/deed.de",
    attribution: `Quelle: ${station.name}${where}`,
  };
}
