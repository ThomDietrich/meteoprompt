/**
 * spec-18 — PUBLIC data formats: the shapes other sites consume.
 *
 * Pure and DB-free (no `server-only` import) so every field mapping is unit-tested
 * without a database. The readings themselves are resolved in `public-data.ts`.
 *
 * Three representations of ONE snapshot:
 *   - `buildCurrentJson`    → /api/v1/current.json     (primary, self-describing)
 *   - `buildCurrentGeoJson` → /api/v1/current.geojson  (map-native, one Feature)
 *   - `buildRealtimeTxt`    → /realtime.txt            (Cumulus/WeeWX-crt mirror)
 *
 * HONESTY RULE (spec-18): nothing here invents a measurement. A reading we do not
 * have is `null` in JSON/GeoJSON. `realtime.txt` has no null — the format is a
 * fixed-width line of numbers — so a missing value becomes the format's neutral
 * `0`, and every such field is listed in `REALTIME_NOT_PROVIDED` below and in
 * docs/externe-datenbereitstellung.md. No value is estimated, modelled or filled in.
 */

import { isDaylight } from "@/lib/flux-helpers";
import type { LicenseMeta, StationMeta } from "@/lib/station";

// ── The snapshot ────────────────────────────────────────────────────────────

/** A reading plus the time it was taken; `value: null` = not available. */
export interface Reading {
  value: number | null;
  /** ISO timestamp of the reading, or null when there is no reading. */
  t: string | null;
}

/** An extreme of the local calendar day: value + when it occurred. */
export interface DailyExtreme {
  value: number | null;
  /** ISO timestamp, or null. */
  at: string | null;
}

/**
 * One resolved snapshot of the station: wind km/h, pressure hPa, rain mm,
 * temperature °C — the units the feed actually stores.
 *
 * ON THE WIND UNIT. The values are km/h, and the InfluxDB `_measurement` / Home
 * Assistant label that says so is CORRECT. An earlier note in this repo claimed
 * the label was stale and the values were m/s; that was wrong, and it made this
 * file publish wind 3.6× too high until 2026-12-01. Three proofs, so nobody has
 * to take it on faith again:
 *   1. The raw values are exact multiples of 0.1609344 — that is 0.1 mph written
 *      in km/h (1 mph = 1.609344 km/h). The console reports in 0.2 mph steps.
 *      In m/s the same step would be 0.0894, which is not what is stored.
 *   2. A full day's wind run: 9.83 km on 29.11.2026 against a mean of 0.621.
 *      Read as km/h that predicts 0.621 × 24 h = 14.9 km (the shortfall is the
 *      anemometer's stall threshold). Read as m/s it would demand 53.7 km.
 *   3. No unit break in the history — daily means run continuously 1.5–5.4
 *      across May–July 2026, where the quantization (but not the magnitude)
 *      changed. So the whole series is km/h and needs no migration.
 */
export interface PublicObservation {
  /** Newest timestamp among the live readings; null when nothing was readable. */
  observedAt: string | null;
  /** The station's own connectivity flag (`verbindung`); null when unknown. */
  stationOnline: boolean | null;

  temperature: Reading;
  apparentTemperature: Reading;
  dewPoint: Reading;
  heatIndex: Reading;
  humidex: Reading;
  windChill: Reading;
  humidity: Reading;

  /** km/h */
  windSpeed: Reading;
  /** km/h */
  windGust: Reading;
  /** degrees, 0 = N */
  windDirection: Reading;
  /** km, today */
  windRun: Reading;

  /** hPa, reduced to mean sea level — the value comparable across stations. */
  pressureQff: Reading;
  /** hPa, at station level. */
  pressureQfe: Reading;

  rainToday: Reading;
  rainRate: Reading;
  rainLastHour: Reading;
  rainWeek: Reading;
  rainMonth: Reading;
  rainYesterday: Reading;

  solarRadiation: Reading;
  /** W/m², theoretical clear-sky maximum right now. */
  solarRadiationMax: Reading;
  uvIndex: Reading;
  /** hours of sunshine so far today */
  sunshineToday: Reading;
  /** mm, evapotranspiration so far today */
  evapotranspirationToday: Reading;
  /** m */
  cloudBase: Reading;

  today: {
    temperatureMin: DailyExtreme;
    temperatureMax: DailyExtreme;
    windSpeedMax: DailyExtreme;
    windGustMax: DailyExtreme;
    pressureQffMin: DailyExtreme;
    pressureQffMax: DailyExtreme;
  };

  /** Change over the last 3 hours (current − 3 h ago), in the reading's unit. */
  trend3h: {
    pressureQff: number | null;
    temperature: number | null;
  };
}

/** Station archive interval — the station publishes one record per 5 minutes. */
export const UPDATE_INTERVAL_S = 300;

/**
 * A snapshot older than this is not "current" any more. Consumers should show
 * "no data" rather than a stale reading on a live map.
 */
export const STALE_AFTER_S = 1800;

/** Is this snapshot fresh enough to be presented as current? */
export function isOnline(obs: PublicObservation, now: Date): boolean {
  if (obs.stationOnline === false) return false;
  if (!obs.observedAt) return false;
  const age = (now.getTime() - new Date(obs.observedAt).getTime()) / 1000;
  return age >= 0 && age <= STALE_AFTER_S;
}

// ── Unit + representation helpers (pure) ────────────────────────────────────

/**
 * km/h → m/s. Null-safe. Only needed to feed `beaufort()`, whose scale is
 * defined in m/s; nothing we publish is in m/s.
 */
export function kmhToMs(v: number | null): number | null {
  return v == null ? null : v / 3.6;
}

/** English 16-point compass abbreviation — what Cumulus consumers expect. */
const COMPASS_16_EN = [
  "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
] as const;

/** Degrees (0 = N, clockwise) → English 16-point abbreviation. */
export function compass16En(deg: number): string {
  const normalized = ((deg % 360) + 360) % 360;
  return COMPASS_16_EN[Math.floor(((normalized + 11.25) % 360) / 22.5)];
}

/** Upper bounds (m/s, exclusive) of Beaufort force 0…11; above → force 12. */
const BEAUFORT_BOUNDS_MS = [
  0.3, 1.6, 3.4, 5.5, 8.0, 10.8, 13.9, 17.2, 20.8, 24.5, 28.5, 32.7,
] as const;

/** Wind speed in m/s → Beaufort force (0…12). */
export function beaufort(ms: number): number {
  const i = BEAUFORT_BOUNDS_MS.findIndex((bound) => ms < bound);
  return i === -1 ? 12 : i;
}

/**
 * Fixed-decimal number for realtime.txt; a missing value becomes neutral `0`.
 * Non-finite values are treated as missing — `NaN.toFixed()` would put the
 * literal string "NaN" into a numeric field and break a strict parser.
 */
function rt(v: number | null, digits: number): string {
  return (v != null && Number.isFinite(v) ? v : 0).toFixed(digits);
}

/**
 * Normalise a timestamp to one ISO-8601 spelling (UTC `Z`). The station's own
 * `_zeitpunkt` series spell offsets as `+00:00` while InfluxDB returns `Z`;
 * emitting both in one payload is awkward for a strict parser. Unparseable or
 * absent → null.
 */
export function isoOrNull(t: string | null): string | null {
  if (!t || Number.isNaN(Date.parse(t))) return null;
  return new Date(t).toISOString();
}

/** Two-digit zero-padded integer. */
function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** The parts of an instant in a given IANA zone, as numbers. */
function zonedParts(
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  // `hour12: false` can render midnight as 24 in some engines — normalise.
  const hour = get("hour") % 24;
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour,
    minute: get("minute"),
    second: get("second"),
  };
}

/** `dd/mm/yy` in the station's zone — realtime.txt field 1. */
export function realtimeDate(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${pad2(p.day)}/${pad2(p.month)}/${pad2(p.year % 100)}`;
}

/** `hh:mm:ss` in the station's zone — realtime.txt field 2. */
export function realtimeTime(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

/** `hh:mm` of an ISO instant in the station's zone; `00:00` when absent. */
export function realtimeHhMm(iso: string | null, timeZone: string): string {
  if (!iso) return "00:00";
  const p = zonedParts(new Date(iso), timeZone);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

// ── A) /api/v1/current.json ─────────────────────────────────────────────────

/** Units of every numeric field in `current` / `today`, by field name. */
export const UNITS: Record<string, string> = {
  temperature: "°C",
  apparent_temperature: "°C",
  dew_point: "°C",
  heat_index: "°C",
  humidex: "°C",
  wind_chill: "°C",
  humidity: "%",
  wind_speed: "km/h",
  wind_gust: "km/h",
  wind_direction: "°",
  wind_run: "km",
  pressure_qff: "hPa",
  pressure_qfe: "hPa",
  rain_today: "mm",
  rain_rate: "mm/h",
  rain_last_hour: "mm",
  rain_week: "mm",
  rain_month: "mm",
  rain_yesterday: "mm",
  solar_radiation: "W/m²",
  solar_radiation_max: "W/m²",
  uv_index: "",
  sunshine_today: "h",
  evapotranspiration_today: "mm",
  cloud_base: "m",
};

/**
 * Decimal places each field is published with — the resolution the sensor (and
 * the unit conversion behind it) actually supports.
 *
 * Unit conversion inside WeeWX/Home Assistant turns clean readings into values
 * like `1.2222222222222239 °C` or `0.3048 mm` (0.01 in). Publishing all sixteen
 * digits would claim a precision no instrument has, so each value is rounded to
 * its real resolution. This REMOVES false precision; it never adds information.
 */
export const PRECISION: Record<string, number> = {
  temperature: 1,
  apparent_temperature: 1,
  dew_point: 1,
  heat_index: 1,
  humidex: 1,
  wind_chill: 1,
  humidity: 0,
  wind_speed: 1,
  wind_gust: 1,
  wind_direction: 0,
  wind_run: 1,
  pressure_qff: 1,
  pressure_qfe: 1,
  rain_today: 1,
  rain_rate: 1,
  rain_last_hour: 1,
  rain_week: 1,
  rain_month: 1,
  rain_yesterday: 1,
  solar_radiation: 0,
  solar_radiation_max: 0,
  uv_index: 1,
  sunshine_today: 1,
  evapotranspiration_today: 2,
  cloud_base: 0,
};

/** Round to `digits` decimals; null (or a non-finite value) stays null. */
export function round(value: number | null, digits: number): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** A reading rounded to its published precision (2 decimals when unlisted). */
function v(r: Reading, field: string): number | null {
  return round(r.value, PRECISION[field] ?? 2);
}

/**
 * The primary public payload: self-describing (units, licence, station and
 * timestamps travel WITH the data), stable field names, `null` for anything the
 * station did not report.
 */
export function buildCurrentJson(
  obs: PublicObservation,
  station: StationMeta,
  license: LicenseMeta,
  now: Date,
): Record<string, unknown> {
  return {
    station: {
      id: station.id,
      name: station.name,
      ...(station.url ? { url: station.url } : {}),
      ...(station.latitude != null ? { latitude: station.latitude } : {}),
      ...(station.longitude != null ? { longitude: station.longitude } : {}),
      ...(station.elevationM != null ? { elevation_m: station.elevationM } : {}),
      timezone: station.timeZone,
      ...(station.hardware ? { hardware: station.hardware } : {}),
      // Say it out loud: the point is the locality, not the sensor mast.
      ...(station.latitude != null || station.longitude != null
        ? { location_precision: "approximate (privacy)" }
        : {}),
    },
    license,
    observed_at: isoOrNull(obs.observedAt),
    generated_at: now.toISOString(),
    update_interval_s: UPDATE_INTERVAL_S,
    suggested_poll_interval_s: UPDATE_INTERVAL_S,
    stale_after_s: STALE_AFTER_S,
    online: isOnline(obs, now),
    units: UNITS,
    current: {
      temperature: v(obs.temperature, "temperature"),
      apparent_temperature: v(obs.apparentTemperature, "apparent_temperature"),
      dew_point: v(obs.dewPoint, "dew_point"),
      heat_index: v(obs.heatIndex, "heat_index"),
      humidex: v(obs.humidex, "humidex"),
      wind_chill: v(obs.windChill, "wind_chill"),
      humidity: v(obs.humidity, "humidity"),
      wind_speed: v(obs.windSpeed, "wind_speed"),
      wind_gust: v(obs.windGust, "wind_gust"),
      wind_direction: v(obs.windDirection, "wind_direction"),
      wind_direction_compass:
        obs.windDirection.value == null
          ? null
          : compass16En(obs.windDirection.value),
      wind_run: v(obs.windRun, "wind_run"),
      pressure_qff: v(obs.pressureQff, "pressure_qff"),
      pressure_qfe: v(obs.pressureQfe, "pressure_qfe"),
      rain_today: v(obs.rainToday, "rain_today"),
      rain_rate: v(obs.rainRate, "rain_rate"),
      rain_last_hour: v(obs.rainLastHour, "rain_last_hour"),
      rain_week: v(obs.rainWeek, "rain_week"),
      rain_month: v(obs.rainMonth, "rain_month"),
      rain_yesterday: v(obs.rainYesterday, "rain_yesterday"),
      solar_radiation: v(obs.solarRadiation, "solar_radiation"),
      solar_radiation_max: v(obs.solarRadiationMax, "solar_radiation_max"),
      uv_index: v(obs.uvIndex, "uv_index"),
      sunshine_today: v(obs.sunshineToday, "sunshine_today"),
      evapotranspiration_today: v(
        obs.evapotranspirationToday,
        "evapotranspiration_today",
      ),
      cloud_base: v(obs.cloudBase, "cloud_base"),
    },
    // When each reading was last reported. These series are STATES: Home
    // Assistant writes them only when the value changes, so a humidity pegged
    // at 99 % through a damp night is still the current value while its
    // timestamp is hours old. Publishing the per-reading time lets a consumer
    // see that for itself instead of having to trust `observed_at` (which is
    // the NEWEST reading of the snapshot) for all of them.
    measured_at: {
      temperature: isoOrNull(obs.temperature.t),
      apparent_temperature: isoOrNull(obs.apparentTemperature.t),
      dew_point: isoOrNull(obs.dewPoint.t),
      heat_index: isoOrNull(obs.heatIndex.t),
      humidex: isoOrNull(obs.humidex.t),
      wind_chill: isoOrNull(obs.windChill.t),
      humidity: isoOrNull(obs.humidity.t),
      wind_speed: isoOrNull(obs.windSpeed.t),
      wind_gust: isoOrNull(obs.windGust.t),
      wind_direction: isoOrNull(obs.windDirection.t),
      wind_run: isoOrNull(obs.windRun.t),
      pressure_qff: isoOrNull(obs.pressureQff.t),
      pressure_qfe: isoOrNull(obs.pressureQfe.t),
      rain_today: isoOrNull(obs.rainToday.t),
      rain_rate: isoOrNull(obs.rainRate.t),
      rain_last_hour: isoOrNull(obs.rainLastHour.t),
      rain_week: isoOrNull(obs.rainWeek.t),
      rain_month: isoOrNull(obs.rainMonth.t),
      rain_yesterday: isoOrNull(obs.rainYesterday.t),
      solar_radiation: isoOrNull(obs.solarRadiation.t),
      solar_radiation_max: isoOrNull(obs.solarRadiationMax.t),
      uv_index: isoOrNull(obs.uvIndex.t),
      sunshine_today: isoOrNull(obs.sunshineToday.t),
      evapotranspiration_today: isoOrNull(obs.evapotranspirationToday.t),
      cloud_base: isoOrNull(obs.cloudBase.t),
    },
    today: {
      temperature_min: round(obs.today.temperatureMin.value, 1),
      temperature_min_at: isoOrNull(obs.today.temperatureMin.at),
      temperature_max: round(obs.today.temperatureMax.value, 1),
      temperature_max_at: isoOrNull(obs.today.temperatureMax.at),
      wind_speed_max: round(obs.today.windSpeedMax.value, 1),
      wind_speed_max_at: isoOrNull(obs.today.windSpeedMax.at),
      wind_gust_max: round(obs.today.windGustMax.value, 1),
      wind_gust_max_at: isoOrNull(obs.today.windGustMax.at),
      pressure_qff_min: round(obs.today.pressureQffMin.value, 1),
      pressure_qff_min_at: isoOrNull(obs.today.pressureQffMin.at),
      pressure_qff_max: round(obs.today.pressureQffMax.value, 1),
      pressure_qff_max_at: isoOrNull(obs.today.pressureQffMax.at),
    },
    trend_3h: {
      pressure_qff: round(obs.trend3h.pressureQff, 1),
      temperature: round(obs.trend3h.temperature, 1),
    },
  };
}

/**
 * The part of a payload that identifies the SNAPSHOT rather than the request:
 * everything except `generated_at`, which carries the current clock and would
 * otherwise differ on every single request.
 *
 * This is what the ETag is computed over. Hashing the rendered bytes instead
 * would hand every caller a fresh tag each time, and `304 Not Modified` — the
 * whole point of a polling consumer — could never fire.
 */
export function snapshotIdentity(payload: Record<string, unknown>): string {
  const { generated_at: _generatedAt, ...rest } = payload;
  return JSON.stringify(rest);
}

// ── C) /api/v1/current.geojson ──────────────────────────────────────────────

/**
 * The same snapshot as a single GeoJSON `Feature` (RFC 7946) — a Leaflet /
 * MapLibre / OpenLayers layer can load this directly, no parser needed.
 *
 * Returns null when no coordinates are configured: a Feature without geometry
 * would be a fabricated location, and this module does not invent data.
 */
export function buildCurrentGeoJson(
  obs: PublicObservation,
  station: StationMeta,
  license: LicenseMeta,
  now: Date,
): Record<string, unknown> | null {
  if (station.latitude == null || station.longitude == null) return null;
  const payload = buildCurrentJson(obs, station, license, now) as {
    current: Record<string, unknown>;
    today: Record<string, unknown>;
    [k: string]: unknown;
  };
  return {
    type: "Feature",
    // RFC 7946 order: [longitude, latitude, elevation?]
    geometry: {
      type: "Point",
      coordinates:
        station.elevationM != null
          ? [station.longitude, station.latitude, station.elevationM]
          : [station.longitude, station.latitude],
    },
    properties: {
      station: payload.station,
      license: payload.license,
      observed_at: payload.observed_at,
      generated_at: payload.generated_at,
      online: payload.online,
      units: payload.units,
      ...payload.current,
      today: payload.today,
      trend_3h: payload.trend_3h,
    },
  };
}

// ── B) /realtime.txt (Cumulus / WeeWX-crt mirror) ───────────────────────────

/**
 * realtime.txt fields this station DELIBERATELY withholds or cannot produce at
 * all. They are emitted as the format's neutral `0` — never as an estimate.
 *
 * This is not an exhaustive list of every `0` in the file: the format has no
 * null, so ANY reading that happens to be missing also degrades to `0` (a
 * missing bearing reads as due North, a missing Beaufort as calm, a missing
 * 3-hour trend as "steady"). The JSON payload is the place to tell a genuine
 * zero from an absent reading — there, absent is `null`.
 */
export const REALTIME_NOT_PROVIDED = [
  { field: 21, name: "ryear", why: "kein Jahres-Akkumulator an der Station" },
  { field: 23, name: "intemp", why: "Innenraumwerte bewusst nicht veröffentlicht" },
  { field: 24, name: "inhum", why: "Innenraumwerte bewusst nicht veröffentlicht" },
  { field: 49, name: "forecastnumber", why: "keine Zambretti-Vorhersage an der Station" },
  { field: 51, name: "SensorContactLost", why: "gesetzt, wenn die Station offline meldet ODER der Stand veraltet ist" },
  { field: 58, name: "IsSunny", why: "kein Sonnenschein-Flag an der Station" },
] as const;

/**
 * Version/build the file claims. `1.9.4` / `1099` is what the WeeWX `crt`
 * extension emits, i.e. the de-facto marker for "this is the legacy 58-field
 * Cumulus layout" — it tells a parser which field list to use, which is exactly
 * what the field is for here.
 */
const REALTIME_VERSION = "1.9.4";
const REALTIME_BUILD = "1099";

/**
 * Build the Cumulus `realtime.txt` line: 58 space-separated fields, full stop as
 * the decimal separator, wind in km/h (field 14 declares it), temperatures °C,
 * pressure hPa reduced to sea level (QFF — what every other station on a map
 * reports), rain mm.
 */
export function buildRealtimeTxt(
  obs: PublicObservation,
  station: StationMeta,
  now: Date,
): string {
  const tz = station.timeZone;
  // Fields 1/2 date the MEASUREMENT, not the request. Stamping them with the
  // current clock would present a snapshot from a dead station as a reading
  // taken just now — and realtime.txt, unlike the JSON, has no `online` field
  // for a consumer to check. Falling back to `now` only when nothing was read
  // at all, where the sensor-contact flag below carries the warning instead.
  const stamp = obs.observedAt ? new Date(obs.observedAt) : now;
  const dir = obs.windDirection.value;
  const compass = dir == null ? "N" : compass16En(dir);
  const daylight =
    station.latitude != null && station.longitude != null
      ? isDaylight(station.latitude, station.longitude, now)
      : false;

  const fields: string[] = [
    /*  1 */ realtimeDate(stamp, tz),
    /*  2 */ realtimeTime(stamp, tz),
    /*  3 */ rt(obs.temperature.value, 1),
    /*  4 */ rt(obs.humidity.value, 0),
    /*  5 */ rt(obs.dewPoint.value, 1),
    // 6/7: already km/h in the feed — field 14 declares km/h, so no conversion.
    /*  6 */ rt(obs.windSpeed.value, 1),
    // 7: the station archives one wind reading per interval — same value as 6.
    /*  7 */ rt(obs.windSpeed.value, 1),
    /*  8 */ rt(dir, 0),
    /*  9 */ rt(obs.rainRate.value, 1),
    /* 10 */ rt(obs.rainToday.value, 1),
    /* 11 */ rt(obs.pressureQff.value, 1),
    /* 12 */ compass,
    // 13: Beaufort is defined in m/s, our reading is km/h — convert for the lookup.
    /* 13 */ String(
      obs.windSpeed.value == null
        ? 0
        : beaufort(kmhToMs(obs.windSpeed.value) as number),
    ),
    /* 14 */ "km/h",
    /* 15 */ "C",
    /* 16 */ "hPa",
    /* 17 */ "mm",
    /* 18 */ rt(obs.windRun.value, 1),
    /* 19 */ rt(obs.trend3h.pressureQff, 1),
    /* 20 */ rt(obs.rainMonth.value, 1),
    /* 21 */ rt(null, 1), // ryear — not provided
    /* 22 */ rt(obs.rainYesterday.value, 1),
    /* 23 */ rt(null, 1), // intemp — deliberately withheld
    /* 24 */ rt(null, 0), // inhum — deliberately withheld
    /* 25 */ rt(obs.windChill.value, 1),
    /* 26 */ rt(obs.trend3h.temperature, 1),
    /* 27 */ rt(obs.today.temperatureMax.value, 1),
    /* 28 */ realtimeHhMm(obs.today.temperatureMax.at, tz),
    /* 29 */ rt(obs.today.temperatureMin.value, 1),
    /* 30 */ realtimeHhMm(obs.today.temperatureMin.at, tz),
    /* 31 */ rt(obs.today.windSpeedMax.value, 1),
    /* 32 */ realtimeHhMm(obs.today.windSpeedMax.at, tz),
    /* 33 */ rt(obs.today.windGustMax.value, 1),
    /* 34 */ realtimeHhMm(obs.today.windGustMax.at, tz),
    /* 35 */ rt(obs.today.pressureQffMax.value, 1),
    /* 36 */ realtimeHhMm(obs.today.pressureQffMax.at, tz),
    /* 37 */ rt(obs.today.pressureQffMin.value, 1),
    /* 38 */ realtimeHhMm(obs.today.pressureQffMin.at, tz),
    /* 39 */ REALTIME_VERSION,
    /* 40 */ REALTIME_BUILD,
    /* 41 */ rt(obs.windGust.value, 1),
    /* 42 */ rt(obs.heatIndex.value, 1),
    /* 43 */ rt(obs.humidex.value, 1),
    /* 44 */ rt(obs.uvIndex.value, 1),
    /* 45 */ rt(obs.evapotranspirationToday.value, 2),
    /* 46 */ rt(obs.solarRadiation.value, 0),
    /* 47 */ rt(dir, 0),
    /* 48 */ rt(obs.rainLastHour.value, 1),
    /* 49 */ "0", // forecastnumber — no Zambretti forecaster here
    /* 50 */ daylight ? "1" : "0",
    // Not only "the station said it is offline": a snapshot that has gone stale
    // means contact IS lost, whether or not anyone got to record it.
    /* 51 */ isOnline(obs, now) ? "0" : "1",
    /* 52 */ compass,
    /* 53 */ rt(obs.cloudBase.value, 0),
    /* 54 */ "m",
    /* 55 */ rt(obs.apparentTemperature.value, 1),
    /* 56 */ rt(obs.sunshineToday.value, 1),
    /* 57 */ rt(obs.solarRadiationMax.value, 0),
    /* 58 */ "0", // IsSunny — not reported by this station
  ];

  return fields.join(" ") + "\n";
}

/** Field count of the legacy Cumulus layout this file follows. */
export const REALTIME_FIELD_COUNT = 58;
