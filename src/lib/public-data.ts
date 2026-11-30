import "server-only";

/**
 * spec-18 — resolve ONE public snapshot of the station from InfluxDB.
 *
 * Server-only: the InfluxDB token never leaves the server (hard project rule),
 * and the public endpoints read THIS module, never the database directly.
 *
 * The snapshot is cached in-process (`getPublicObservation`), so the number of
 * external consumers is decoupled from the number of database queries: ten sites
 * polling every minute still cost one query batch per TTL window.
 *
 * Every field maps to a series the station actually writes (verified against the
 * bucket's `entity_id` tag values). Where there is no series, the snapshot says
 * `null` — see the honesty rule in `public-format.ts`.
 */

import { TZ_PREAMBLE } from "@/lib/flux-helpers";
import {
  influxBucket,
  runFluxEntityRows,
  runFluxEntityStateRows,
  runFluxScalar,
  type EntityRow,
} from "@/lib/influx";
import type {
  DailyExtreme,
  PublicObservation,
  Reading,
} from "@/lib/public-format";

const P = "garten_ventus_w830_";

/** Continuously-updating readings — `last()` over a short window. */
const LATEST = {
  temperature: `${P}aussentemperatur`,
  apparentTemperature: `${P}gefuhlte_temperatur`,
  dewPoint: `${P}taupunkt`,
  heatIndex: `${P}hitzeindex`,
  humidex: `${P}humidex`,
  windChill: `${P}windkuhle`,
  humidity: `${P}luftfeuchte`,
  windSpeed: `${P}windgeschwindigkeit`,
  windGust: `${P}boengeschwindigkeit`,
  windDirection: `${P}windrichtung`,
  pressureQff: `${P}luftdruck_meereshohe_qff`,
  pressureQfe: `${P}luftdruck_absolut_qfe`,
  rainRate: `${P}regenrate`,
  rainLastHour: `${P}regen_stunde`,
  cloudBase: `${P}wolkenuntergrenze`,
  solarRadiation: `${P}sonnenstrahlung`,
  solarRadiationMax: `${P}sonnenstrahlung_maximum`,
  uvIndex: `${P}uv_index`,
} as const;

/** Monotonic daily accumulators — today's max is the total so far today. */
const DAILY_TOTAL = {
  rainToday: `${P}regen_tag`,
  sunshineToday: `${P}sonnenscheindauer_tag`,
  evapotranspirationToday: `${P}evapotranspiration_tag`,
} as const;

/**
 * Wind run is NOT an accumulator: `windweg` carries the kilometres covered in
 * each 5-minute archive record (verified against the bucket — the series
 * fluctuates, it does not climb). Today's wind run is therefore their SUM; a
 * max() would report the busiest five minutes of the day instead.
 */
const WIND_RUN = `${P}windweg`;

/** Station-computed calendar-day extremes (value series + `_zeitpunkt` state). */
const DAILY_EXTREME = {
  temperatureMax: `${P}aussentemperatur_tagesmaximum`,
  temperatureMin: `${P}aussentemperatur_tagesminimum`,
  windGustMax: `${P}boengeschwindigkeit_tagesmaximum`,
} as const;

/** Station accumulators that only move when it rains → wide read window. */
const RAIN_WEEK = `${P}regen_woche`;
const RAIN_MONTH = `${P}regen_monat`;
/** Station connectivity (on/off, `_field == "state"`). */
const CONNECTION = `${P}verbindung`;

/** Anchored OR-regex (`^id$|^id$…`) for an `entity_id =~` whitelist filter. */
function whitelistRegex(ids: readonly string[]): string {
  return ids.map((e) => `^${e}$`).join("|");
}

const EMPTY_READING: Reading = { value: null, t: null };
const EMPTY_EXTREME: DailyExtreme = { value: null, at: null };

function reading(row: EntityRow | undefined): Reading {
  return row ? { value: row.v, t: row.t } : EMPTY_READING;
}

/**
 * Resolve the snapshot. One parallel batch of short-range queries; every query is
 * either window-limited (`-6h`) or day-scoped, so none of them scans history.
 */
export async function resolvePublicObservation(): Promise<PublicObservation> {
  const bucket = influxBucket();

  const latestIds = Object.values(LATEST);
  const dailyTotalIds = Object.values(DAILY_TOTAL);
  const dailyExtremeIds = Object.values(DAILY_EXTREME);
  const extremeTimeIds = dailyExtremeIds.map((id) => `${id}_zeitpunkt`);

  // Live readings: last() per entity. The window is DELIBERATELY wide (-7d, not
  // the dashboard's -6h): Home Assistant records these as states and writes only
  // when the value CHANGES. A humidity pegged at 99 % through a saturated night,
  // or a UV index that has been 0 since the last sunny day, then has no row for
  // hours or days — and a narrow window would publish `null` for a reading the
  // station knows perfectly well. The last row IS the current state. Freshness is
  // carried honestly by each row's timestamp, by `observed_at` and by `online`.
  const latestFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -7d)
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${whitelistRegex(latestIds)}/)
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`;

  // Daily accumulators: today's max = the total so far today (local midnight).
  const dailyTotalFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: today())
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${whitelistRegex(dailyTotalIds)}/)
  |> group(columns: ["entity_id"])
  |> max()
  |> keep(columns: ["entity_id", "_time", "_value"])`;

  // Station-computed day extremes — TODAY-scoped on purpose: a wider window
  // would hand back YESTERDAY's extreme just after midnight and present it as
  // today's. No value yet today → null, which is the truth.
  const dailyExtremeFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: today())
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${whitelistRegex(dailyExtremeIds)}/)
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`;

  // …and the matching `_zeitpunkt` series (ISO strings in `_field == "state"`).
  const extremeTimeFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: today())
  |> filter(fn: (r) => r["_field"] == "state")
  |> filter(fn: (r) => r["entity_id"] =~ /${whitelistRegex(extremeTimeIds)}/)
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`;

  // Today's pressure (QFF) and wind-speed extremes: not station-computed, so
  // aggregate them here over the local day. min()/max() keep _time → the hh:mm
  // that realtime.txt wants comes straight out of the row.
  const todayAggBase = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: today())
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${whitelistRegex([LATEST.pressureQff, LATEST.windSpeed])}/)
  |> group(columns: ["entity_id"])`;
  const todayMinFlux = `${todayAggBase}
  |> min()
  |> keep(columns: ["entity_id", "_time", "_value"])`;
  const todayMaxFlux = `${todayAggBase}
  |> max()
  |> keep(columns: ["entity_id", "_time", "_value"])`;

  // Wind run today: sum of the per-interval kilometres over the local day.
  const windRunFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: today())
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] == "${WIND_RUN}")
  |> group(columns: ["entity_id"])
  |> sum()
  |> keep(columns: ["entity_id", "_value"])`;

  // Rain week/month: station accumulators, written only when it rains.
  const rainPeriodFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -45d)
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${whitelistRegex([RAIN_WEEK, RAIN_MONTH])}/)
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`;

  // Yesterday's rain total: max of the daily accumulator over yesterday's local day.
  const rainYesterdayFlux = `import "date"\n${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: date.sub(d: 1d, from: today()), stop: today())
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] == "${DAILY_TOTAL.rainToday}")
  |> group(columns: ["entity_id"])
  |> max()
  |> keep(columns: ["entity_id", "_time", "_value"])`;

  // The 3-hour trend reference: the last reading in a ±20-min window around
  // "3 hours ago". Two real readings, subtracted — nothing modelled.
  const trendRefFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -3h20m, stop: -2h40m)
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${whitelistRegex([LATEST.pressureQff, LATEST.temperature])}/)
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`;

  // Station connectivity — writes only on change, so a wide window.
  const connectionFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -30d)
  |> filter(fn: (r) => r["_field"] == "state")
  |> filter(fn: (r) => r["entity_id"] == "${CONNECTION}")
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`;

  const [
    latestRows,
    dailyTotalRows,
    dailyExtremeRows,
    extremeTimeRows,
    todayMinRows,
    todayMaxRows,
    windRunToday,
    rainPeriodRows,
    rainYesterdayRows,
    trendRefRows,
    connectionRows,
  ] = await Promise.all([
    runFluxEntityRows(latestFlux),
    runFluxEntityRows(dailyTotalFlux),
    runFluxEntityRows(dailyExtremeFlux),
    runFluxEntityStateRows(extremeTimeFlux),
    runFluxEntityRows(todayMinFlux),
    runFluxEntityRows(todayMaxFlux),
    runFluxScalar(windRunFlux),
    runFluxEntityRows(rainPeriodFlux),
    runFluxEntityRows(rainYesterdayFlux),
    runFluxEntityRows(trendRefFlux),
    runFluxEntityStateRows(connectionFlux),
  ]);

  const latest = new Map(latestRows.map((r) => [r.entityId, r]));
  const totals = new Map(dailyTotalRows.map((r) => [r.entityId, r]));
  const extremes = new Map(dailyExtremeRows.map((r) => [r.entityId, r]));
  const extremeTimes = new Map(extremeTimeRows.map((r) => [r.entityId, r.s]));
  const todayMin = new Map(todayMinRows.map((r) => [r.entityId, r]));
  const todayMax = new Map(todayMaxRows.map((r) => [r.entityId, r]));
  const rainPeriod = new Map(rainPeriodRows.map((r) => [r.entityId, r]));
  const trendRef = new Map(trendRefRows.map((r) => [r.entityId, r]));

  const live = (key: keyof typeof LATEST): Reading =>
    reading(latest.get(LATEST[key]));
  const total = (key: keyof typeof DAILY_TOTAL): Reading =>
    reading(totals.get(DAILY_TOTAL[key]));

  /** A station-computed day extreme + the time from its `_zeitpunkt` series. */
  function stationExtreme(key: keyof typeof DAILY_EXTREME): DailyExtreme {
    const id = DAILY_EXTREME[key];
    const row = extremes.get(id);
    if (!row) return EMPTY_EXTREME;
    const at = extremeTimes.get(`${id}_zeitpunkt`) ?? null;
    // The state series carries an ISO instant; keep it only if it parses.
    const parsed = at && !Number.isNaN(Date.parse(at)) ? at : null;
    return { value: row.v, at: parsed };
  }

  /** An extreme aggregated here: min()/max() keep the row's own `_time`. */
  function aggExtreme(
    source: Map<string, EntityRow>,
    entityId: string,
  ): DailyExtreme {
    const row = source.get(entityId);
    return row ? { value: row.v, at: row.t } : EMPTY_EXTREME;
  }

  /** Change over 3 h = current − reference, or null if either is missing. */
  function trend(key: "pressureQff" | "temperature"): number | null {
    const current = latest.get(LATEST[key])?.v;
    const before = trendRef.get(LATEST[key])?.v;
    if (current == null || before == null) return null;
    return current - before;
  }

  // The snapshot is only as current as its newest live reading.
  const observedAt =
    latestRows.length > 0
      ? latestRows.reduce(
          (newest, r) => (r.t > newest ? r.t : newest),
          latestRows[0].t,
        )
      : null;

  const connectionState = connectionRows[0]?.s;
  const stationOnline =
    connectionState == null ? null : connectionState === "on";

  return {
    observedAt,
    stationOnline,
    temperature: live("temperature"),
    apparentTemperature: live("apparentTemperature"),
    dewPoint: live("dewPoint"),
    heatIndex: live("heatIndex"),
    humidex: live("humidex"),
    windChill: live("windChill"),
    humidity: live("humidity"),
    windSpeed: live("windSpeed"),
    windGust: live("windGust"),
    windDirection: live("windDirection"),
    // sum() drops `_time`; the value is the whole local day, not an instant.
    windRun: { value: windRunToday, t: null },
    pressureQff: live("pressureQff"),
    pressureQfe: live("pressureQfe"),
    rainToday: total("rainToday"),
    rainRate: live("rainRate"),
    rainLastHour: live("rainLastHour"),
    rainWeek: reading(rainPeriod.get(RAIN_WEEK)),
    rainMonth: reading(rainPeriod.get(RAIN_MONTH)),
    rainYesterday: reading(rainYesterdayRows[0]),
    solarRadiation: live("solarRadiation"),
    solarRadiationMax: live("solarRadiationMax"),
    uvIndex: live("uvIndex"),
    sunshineToday: total("sunshineToday"),
    evapotranspirationToday: total("evapotranspirationToday"),
    cloudBase: live("cloudBase"),
    today: {
      temperatureMin: stationExtreme("temperatureMin"),
      temperatureMax: stationExtreme("temperatureMax"),
      windGustMax: stationExtreme("windGustMax"),
      windSpeedMax: aggExtreme(todayMax, LATEST.windSpeed),
      pressureQffMin: aggExtreme(todayMin, LATEST.pressureQff),
      pressureQffMax: aggExtreme(todayMax, LATEST.pressureQff),
    },
    trend3h: {
      pressureQff: trend("pressureQff"),
      temperature: trend("temperature"),
    },
  };
}

// ── In-process cache ────────────────────────────────────────────────────────

/** How long one resolved snapshot serves every public request. */
export const CACHE_TTL_MS = 60_000;

let cached: { at: number; obs: PublicObservation } | null = null;
let inflight: Promise<PublicObservation> | null = null;

/**
 * The cached snapshot, refreshed at most once per TTL. Concurrent callers during
 * a refresh share the single in-flight query batch (no stampede), and a failed
 * refresh clears the in-flight slot so the next request retries.
 */
export async function getPublicObservation(
  now: () => number = Date.now,
): Promise<PublicObservation> {
  if (cached && now() - cached.at < CACHE_TTL_MS) return cached.obs;
  if (!inflight) {
    inflight = resolvePublicObservation()
      .then((obs) => {
        cached = { at: now(), obs };
        return obs;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** Drop the cached snapshot (tests / manual refresh). */
export function clearPublicObservationCache(): void {
  cached = null;
}
