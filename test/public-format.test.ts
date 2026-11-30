import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { isDaylight } from "@/lib/flux-helpers";
import {
  beaufort,
  buildCurrentGeoJson,
  buildCurrentJson,
  buildRealtimeTxt,
  compass16En,
  isOnline,
  isoOrNull,
  kmhToMs,
  realtimeDate,
  realtimeHhMm,
  realtimeTime,
  REALTIME_FIELD_COUNT,
  round,
  snapshotIdentity,
  type PublicObservation,
  type Reading,
} from "@/lib/public-format";
import {
  etagFor,
  matchesEtag,
  publicOptions,
  publicResponse,
} from "@/lib/public-http";
import { licenseMeta, stationMeta, type StationMeta } from "@/lib/station";

// ── Fixtures ────────────────────────────────────────────────────────────────

const T = "2026-11-30T19:10:00.000Z"; // 20:10 Europe/Berlin
const NOW = new Date("2026-11-30T19:12:12.000Z"); // 20:12:12 Europe/Berlin

const r = (value: number | null, t: string | null = T): Reading => ({ value, t });

/** An observation where every reading is missing — the "station is silent" case. */
function emptyObservation(): PublicObservation {
  const none = r(null, null);
  return {
    observedAt: null,
    stationOnline: null,
    temperature: none,
    apparentTemperature: none,
    dewPoint: none,
    heatIndex: none,
    humidex: none,
    windChill: none,
    humidity: none,
    windSpeed: none,
    windGust: none,
    windDirection: none,
    windRun: none,
    pressureQff: none,
    pressureQfe: none,
    rainToday: none,
    rainRate: none,
    rainLastHour: none,
    rainWeek: none,
    rainMonth: none,
    rainYesterday: none,
    solarRadiation: none,
    solarRadiationMax: none,
    uvIndex: none,
    sunshineToday: none,
    evapotranspirationToday: none,
    cloudBase: none,
    today: {
      temperatureMin: { value: null, at: null },
      temperatureMax: { value: null, at: null },
      windSpeedMax: { value: null, at: null },
      windGustMax: { value: null, at: null },
      pressureQffMin: { value: null, at: null },
      pressureQffMax: { value: null, at: null },
    },
    trend3h: { pressureQff: null, temperature: null },
  };
}

/** A fully populated observation with recognisable values. */
function fullObservation(): PublicObservation {
  return {
    ...emptyObservation(),
    observedAt: T,
    stationOnline: true,
    temperature: r(5.4),
    apparentTemperature: r(3.9),
    dewPoint: r(4.3),
    heatIndex: r(5.1),
    humidex: r(5.2),
    windChill: r(4.8),
    humidity: r(93),
    windSpeed: r(1), // km/h — published as-is, no conversion
    windGust: r(2), // km/h
    windDirection: r(25),
    windRun: r(102.6),
    pressureQff: r(1024.7),
    pressureQfe: r(1014.7),
    rainToday: r(0),
    rainRate: r(0),
    rainLastHour: r(0),
    rainWeek: r(4.2),
    rainMonth: r(31.8),
    rainYesterday: r(1.4),
    solarRadiation: r(0),
    solarRadiationMax: r(0),
    uvIndex: r(0),
    sunshineToday: r(0.4),
    evapotranspirationToday: r(0.12),
    cloudBase: r(138),
    today: {
      temperatureMin: { value: 1.6, at: "2026-11-29T23:05:00.000Z" }, // 00:05 Berlin
      temperatureMax: { value: 7.2, at: "2026-11-30T13:50:00.000Z" }, // 14:50 Berlin
      windSpeedMax: { value: 3, at: "2026-11-30T14:41:00.000Z" }, // 15:41 Berlin
      windGustMax: { value: 5, at: "2026-11-30T14:52:00.000Z" }, // 15:52 Berlin
      pressureQffMin: { value: 1021.1, at: "2026-11-30T15:18:00.000Z" }, // 16:18
      pressureQffMax: { value: 1026.0, at: "2026-11-30T09:55:00.000Z" }, // 10:55
    },
    trend3h: { pressureQff: -0.7, temperature: -1.3 },
  };
}

const STATION: StationMeta = {
  id: "teststation",
  name: "Teststation",
  url: "https://example.invalid",
  latitude: 51.08,
  longitude: 11.12,
  elevationM: 160,
  timeZone: "Europe/Berlin",
  hardware: "Testgerät",
};

// ── Unit + representation helpers ───────────────────────────────────────────

describe("unit helpers", () => {
  it("converts km/h to m/s and keeps null null", () => {
    // Only used to feed the Beaufort lookup; nothing we publish is in m/s.
    expect(kmhToMs(3.6)).toBeCloseTo(1);
    expect(kmhToMs(0)).toBe(0);
    expect(kmhToMs(null)).toBeNull();
  });

  it("maps degrees to the ENGLISH 16-point compass Cumulus consumers expect", () => {
    expect(compass16En(0)).toBe("N");
    expect(compass16En(25)).toBe("NNE");
    expect(compass16En(90)).toBe("E"); // not the German "O"
    expect(compass16En(135)).toBe("SE");
    expect(compass16En(247.5)).toBe("WSW");
    expect(compass16En(348.75)).toBe("N"); // sector boundary rolls over
    expect(compass16En(348.74)).toBe("NNW");
    expect(compass16En(360)).toBe("N");
    expect(compass16En(-10)).toBe("N"); // negative input normalised
  });

  it("maps m/s to the Beaufort force", () => {
    expect(beaufort(0)).toBe(0);
    expect(beaufort(0.29)).toBe(0);
    expect(beaufort(0.3)).toBe(1);
    expect(beaufort(1.59)).toBe(1);
    expect(beaufort(1.6)).toBe(2);
    expect(beaufort(32.69)).toBe(11);
    expect(beaufort(32.7)).toBe(12);
    expect(beaufort(80)).toBe(12);
  });

  it("formats date/time in the station's zone, not UTC", () => {
    expect(realtimeDate(NOW, "Europe/Berlin")).toBe("30/11/26");
    expect(realtimeTime(NOW, "Europe/Berlin")).toBe("20:12:12");
    // Same instant, other zone → different local clock.
    expect(realtimeTime(NOW, "UTC")).toBe("19:12:12");
    // Midnight must render as 00, never 24.
    expect(realtimeTime(new Date("2026-11-29T23:00:00Z"), "Europe/Berlin")).toBe(
      "00:00:00",
    );
  });

  it("renders extreme times as hh:mm, and 00:00 when absent", () => {
    expect(realtimeHhMm("2026-11-30T13:50:00.000Z", "Europe/Berlin")).toBe("14:50");
    expect(realtimeHhMm(null, "Europe/Berlin")).toBe("00:00");
  });
});

describe("isDaylight", () => {
  it("is true around local noon and false at night", () => {
    expect(isDaylight(51, 11, new Date("2026-06-21T10:00:00Z"))).toBe(true);
    expect(isDaylight(51, 11, new Date("2026-06-21T23:00:00Z"))).toBe(false);
    expect(isDaylight(51, 11, new Date("2026-12-21T11:00:00Z"))).toBe(true);
    expect(isDaylight(51, 11, new Date("2026-12-21T16:00:00Z"))).toBe(false);
  });

  it("handles the midnight sun", () => {
    expect(isDaylight(80, 11, new Date("2026-06-21T23:00:00Z"))).toBe(true);
    expect(isDaylight(80, 11, new Date("2026-12-21T11:00:00Z"))).toBe(false);
  });
});

describe("isOnline", () => {
  it("is false when the reading is stale, missing, or the station says offline", () => {
    const obs = fullObservation();
    expect(isOnline(obs, NOW)).toBe(true);
    expect(isOnline({ ...obs, observedAt: null }, NOW)).toBe(false);
    expect(isOnline({ ...obs, stationOnline: false }, NOW)).toBe(false);
    // 31 minutes later the snapshot is past STALE_AFTER_S (30 min).
    expect(isOnline(obs, new Date(NOW.getTime() + 31 * 60_000))).toBe(false);
  });
});

// ── B) realtime.txt ─────────────────────────────────────────────────────────

describe("buildRealtimeTxt (Cumulus layout)", () => {
  it("emits exactly 58 space-separated fields and a trailing newline", () => {
    const line = buildRealtimeTxt(fullObservation(), STATION, NOW);
    expect(line.endsWith("\n")).toBe(true);
    const fields = line.trimEnd().split(" ");
    expect(fields).toHaveLength(REALTIME_FIELD_COUNT);
    expect(line.trimEnd()).not.toMatch(/ {2}/); // never a double separator
  });

  it("places the documented values in their documented fields", () => {
    const f = buildRealtimeTxt(fullObservation(), STATION, NOW).trimEnd().split(" ");
    const at = (n: number) => f[n - 1]; // the wiki numbers fields from 1

    // Fields 1/2 date the MEASUREMENT (observedAt = 20:10 Berlin), not the
    // moment of the request (NOW = 20:12:12).
    expect(at(1)).toBe("30/11/26");
    expect(at(2)).toBe("20:10:00");
    expect(at(3)).toBe("5.4"); // temperature
    expect(at(4)).toBe("93"); // humidity, no decimals
    expect(at(5)).toBe("4.3"); // dew point
    // REGRESSION (2026-12-01): the feed is already km/h. Multiplying by 3.6
    // here published wind 3.6x too high for a day. The raw reading goes out
    // unchanged, and field 14 declares km/h.
    expect(at(6)).toBe("1.0");
    expect(at(7)).toBe("1.0");
    expect(at(8)).toBe("25"); // bearing
    expect(at(11)).toBe("1024.7"); // QFF, NOT the station-level QFE
    expect(at(12)).toBe("NNE");
    expect(at(13)).toBe("0"); // 1 km/h = 0.28 m/s → force 0
    expect(at(14)).toBe("km/h");
    expect(at(15)).toBe("C");
    expect(at(16)).toBe("hPa");
    expect(at(17)).toBe("mm");
    expect(at(20)).toBe("31.8"); // rain this month
    expect(at(22)).toBe("1.4"); // rain yesterday
    expect(at(27)).toBe("7.2"); // today's high
    expect(at(28)).toBe("14:50");
    expect(at(29)).toBe("1.6"); // today's low
    expect(at(30)).toBe("00:05");
    expect(at(31)).toBe("3.0"); // today's peak wind, km/h as stored
    expect(at(33)).toBe("5.0"); // today's peak gust, km/h as stored
    expect(at(34)).toBe("15:52");
    expect(at(35)).toBe("1026.0");
    expect(at(37)).toBe("1021.1");
    expect(at(39)).toBe("1.9.4"); // layout marker, as WeeWX crt emits
    expect(at(40)).toBe("1099");
    expect(at(41)).toBe("2.0"); // latest gust, km/h as stored
    expect(at(45)).toBe("0.12"); // ET, two decimals
    expect(at(52)).toBe("NNE");
    expect(at(53)).toBe("138"); // cloud base
    expect(at(54)).toBe("m");
    expect(at(55)).toBe("3.9"); // apparent temperature
    expect(at(56)).toBe("0.4"); // sunshine hours today
  });

  it("never invents a value: withheld and absent fields are the neutral 0", () => {
    const f = buildRealtimeTxt(fullObservation(), STATION, NOW).trimEnd().split(" ");
    const at = (n: number) => f[n - 1];
    expect(at(21)).toBe("0.0"); // yearly rain — no such accumulator
    expect(at(23)).toBe("0.0"); // indoor temperature — deliberately withheld
    expect(at(24)).toBe("0"); // indoor humidity — deliberately withheld
    expect(at(49)).toBe("0"); // Zambretti forecast — none
    expect(at(58)).toBe("0"); // IsSunny — not reported
  });

  it("stays a valid 58-field line when the station reports nothing at all", () => {
    const line = buildRealtimeTxt(emptyObservation(), STATION, NOW);
    const f = line.trimEnd().split(" ");
    expect(f).toHaveLength(REALTIME_FIELD_COUNT);
    expect(f[2]).toBe("0.0"); // temperature
    expect(f[11]).toBe("N"); // compass falls back, never empty
    expect(f[27]).toBe("00:00"); // extreme time
    expect(f[13]).toBe("km/h"); // unit labels are always there
  });

  it("flags lost contact when the station says so OR the snapshot went stale", () => {
    const field51 = (obs: PublicObservation, now = NOW) =>
      buildRealtimeTxt(obs, STATION, now).trimEnd().split(" ")[50];

    expect(field51(fullObservation())).toBe("0");
    expect(field51({ ...fullObservation(), stationOnline: false })).toBe("1");
    // Unknown connectivity plus a fresh reading is not a failure claim.
    expect(field51({ ...fullObservation(), stationOnline: null })).toBe("0");
    // The station never got to report its own death — the age says it anyway.
    expect(
      field51(fullObservation(), new Date(NOW.getTime() + 2 * 3600_000)),
    ).toBe("1");
  });

  it("never stamps a stale snapshot with the current clock", () => {
    // Station silent for two hours; the request happens now.
    const stale = fullObservation();
    const muchLater = new Date(NOW.getTime() + 2 * 3600_000); // 22:12 Berlin
    const f = buildRealtimeTxt(stale, STATION, muchLater).trimEnd().split(" ");
    expect(f[1]).toBe("20:10:00"); // the measurement, not 22:12
    expect(f[50]).toBe("1"); // and it says so
  });

  it("falls back to the request clock only when nothing was measured at all", () => {
    const f = buildRealtimeTxt(emptyObservation(), STATION, NOW).trimEnd().split(" ");
    expect(f[0]).toBe("30/11/26");
    expect(f[1]).toBe("20:12:12");
  });

  it("reports daylight from the station's coordinates, 0 without them", () => {
    const noon = new Date("2026-06-21T10:00:00Z");
    expect(buildRealtimeTxt(fullObservation(), STATION, noon).trimEnd().split(" ")[49]).toBe("1");
    const noCoords = { ...STATION, latitude: null, longitude: null };
    expect(
      buildRealtimeTxt(fullObservation(), noCoords, noon).trimEnd().split(" ")[49],
    ).toBe("0");
  });
});

// ── A) current.json ─────────────────────────────────────────────────────────

describe("buildCurrentJson", () => {
  it("carries units, licence and timestamps with the data", () => {
    const payload = buildCurrentJson(
      fullObservation(),
      STATION,
      licenseMeta(STATION),
      NOW,
    ) as Record<string, any>;

    expect(payload.observed_at).toBe(T);
    expect(payload.generated_at).toBe(NOW.toISOString());
    expect(payload.online).toBe(true);
    expect(payload.units.wind_speed).toBe("km/h");
    expect(payload.units.wind_gust).toBe("km/h");
    expect(payload.units.pressure_qff).toBe("hPa");
    expect(payload.license.name).toBe("CC BY 4.0");
    expect(payload.license.attribution).toContain("Teststation");
    expect(payload.station.latitude).toBe(51.08);
    expect(payload.station.location_precision).toMatch(/approximate/);
  });

  it("keeps missing readings as null instead of zero", () => {
    const payload = buildCurrentJson(
      emptyObservation(),
      STATION,
      licenseMeta(STATION),
      NOW,
    ) as Record<string, any>;

    expect(payload.current.temperature).toBeNull();
    expect(payload.current.wind_direction_compass).toBeNull();
    expect(payload.today.temperature_max).toBeNull();
    expect(payload.trend_3h.pressure_qff).toBeNull();
    expect(payload.online).toBe(false);
  });

  it("omits station fields that are not configured rather than guessing", () => {
    const bare: StationMeta = {
      ...STATION,
      url: "",
      latitude: null,
      longitude: null,
      elevationM: null,
      hardware: null,
    };
    const payload = buildCurrentJson(
      fullObservation(),
      bare,
      licenseMeta(bare),
      NOW,
    ) as Record<string, any>;

    expect(payload.station).not.toHaveProperty("latitude");
    expect(payload.station).not.toHaveProperty("longitude");
    expect(payload.station).not.toHaveProperty("elevation_m");
    expect(payload.station).not.toHaveProperty("url");
    expect(payload.station).not.toHaveProperty("location_precision");
  });

  it("rounds away the false precision of unit conversion", () => {
    // What WeeWX/HA actually store after converting °F→°C, in→mm, mph→km/h.
    const noisy: PublicObservation = {
      ...fullObservation(),
      temperature: r(1.2222222222222239),
      humidity: r(98.7),
      windSpeed: r(2.8968192),
      pressureQff: r(1024.61946521312),
      rainToday: r(0.3048),
      cloudBase: r(173.4161394711655),
      evapotranspirationToday: r(0.17217608547186644),
      today: {
        ...fullObservation().today,
        temperatureMax: { value: 3.0784313725490224, at: T },
      },
      trend3h: { pressureQff: 0.30477493429998503, temperature: -0.4999999999999991 },
    };
    const payload = buildCurrentJson(
      noisy,
      STATION,
      licenseMeta(STATION),
      NOW,
    ) as Record<string, any>;

    expect(payload.current.temperature).toBe(1.2);
    expect(payload.current.humidity).toBe(99);
    expect(payload.current.wind_speed).toBe(2.9);
    expect(payload.current.pressure_qff).toBe(1024.6);
    expect(payload.current.rain_today).toBe(0.3);
    expect(payload.current.cloud_base).toBe(173);
    expect(payload.current.evapotranspiration_today).toBe(0.17);
    expect(payload.today.temperature_max).toBe(3.1);
    expect(payload.trend_3h.pressure_qff).toBe(0.3);
    expect(payload.trend_3h.temperature).toBe(-0.5);
  });

  it("rounds nothing into existence: null stays null", () => {
    expect(round(null, 1)).toBeNull();
    expect(round(0, 1)).toBe(0);
    expect(round(-1.25, 1)).toBe(-1.2); // half away from zero is not promised
  });

  it("publishes when each reading was last reported, in one ISO spelling", () => {
    const obs = fullObservation();
    // The station's `_zeitpunkt` series spell offsets as "+00:00".
    expect(obs.today.temperatureMax.at).toContain("Z");
    const payload = buildCurrentJson(
      obs,
      STATION,
      licenseMeta(STATION),
      NOW,
    ) as Record<string, any>;

    expect(payload.measured_at.temperature).toBe(T);
    expect(payload.measured_at.humidity).toBe(T);
    expect(payload.today.temperature_max_at).toMatch(/Z$/);

    // A reading that is missing has no time either.
    const empty = buildCurrentJson(
      emptyObservation(),
      STATION,
      licenseMeta(STATION),
      NOW,
    ) as Record<string, any>;
    expect(empty.measured_at.temperature).toBeNull();
  });

  it("normalises timestamps and rejects junk", () => {
    expect(isoOrNull("2026-11-30T13:50:00+00:00")).toBe("2026-11-30T13:50:00.000Z");
    expect(isoOrNull("2026-11-30T13:50:00Z")).toBe("2026-11-30T13:50:00.000Z");
    expect(isoOrNull("gestern")).toBeNull();
    expect(isoOrNull(null)).toBeNull();
  });

  it("reports both pressure reductions, separately named", () => {
    const payload = buildCurrentJson(
      fullObservation(),
      STATION,
      licenseMeta(STATION),
      NOW,
    ) as Record<string, any>;
    expect(payload.current.pressure_qff).toBe(1024.7);
    expect(payload.current.pressure_qfe).toBe(1014.7);
  });
});

// ── C) current.geojson ──────────────────────────────────────────────────────

describe("buildCurrentGeoJson", () => {
  it("is a Feature with RFC 7946 [lon, lat, elevation] order", () => {
    const feature = buildCurrentGeoJson(
      fullObservation(),
      STATION,
      licenseMeta(STATION),
      NOW,
    ) as Record<string, any>;

    expect(feature.type).toBe("Feature");
    expect(feature.geometry.type).toBe("Point");
    expect(feature.geometry.coordinates).toEqual([11.12, 51.08, 160]);
    // Readings are flat in properties — that is what map libraries bind to.
    expect(feature.properties.temperature).toBe(5.4);
    expect(feature.properties.today.temperature_max).toBe(7.2);
  });

  it("drops the elevation when it is unknown", () => {
    const noElevation = { ...STATION, elevationM: null };
    const feature = buildCurrentGeoJson(
      fullObservation(),
      noElevation,
      licenseMeta(noElevation),
      NOW,
    ) as Record<string, any>;
    expect(feature.geometry.coordinates).toEqual([11.12, 51.08]);
  });

  it("returns null without coordinates rather than placing the station nowhere", () => {
    const noCoords = { ...STATION, latitude: null, longitude: null };
    expect(
      buildCurrentGeoJson(fullObservation(), noCoords, licenseMeta(noCoords), NOW),
    ).toBeNull();
  });
});

// ── Station metadata from the environment ───────────────────────────────────

describe("stationMeta", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    for (const key of [
      "STATION_ID", "STATION_NAME", "STATION_URL", "STATION_LAT",
      "STATION_LON", "STATION_ELEVATION_M", "STATION_HARDWARE", "STATION_TZ",
    ]) {
      delete process.env[key];
    }
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("reads coordinates from the environment, never from the repo", () => {
    process.env.STATION_LAT = "51.08";
    process.env.STATION_LON = "11.12";
    process.env.STATION_ELEVATION_M = "160";
    const meta = stationMeta();
    expect(meta.latitude).toBe(51.08);
    expect(meta.longitude).toBe(11.12);
    expect(meta.elevationM).toBe(160);
  });

  it("leaves coordinates null when unset or unparseable", () => {
    expect(stationMeta().latitude).toBeNull();
    process.env.STATION_LAT = "nicht gesetzt";
    expect(stationMeta().latitude).toBeNull();
    expect(stationMeta().timeZone).toBe("Europe/Berlin");
  });
});

// ── HTTP contract ───────────────────────────────────────────────────────────

describe("conditional requests", () => {
  it("matches strong, weak and wildcard If-None-Match", () => {
    const etag = etagFor("hello");
    const req = (value: string) =>
      new Request("https://example.invalid/", { headers: { "If-None-Match": value } });

    expect(matchesEtag(req(etag), etag)).toBe(true);
    expect(matchesEtag(req(`W/${etag}`), etag)).toBe(true);
    expect(matchesEtag(req(`"other", ${etag}`), etag)).toBe(true);
    expect(matchesEtag(req("*"), etag)).toBe(true);
    expect(matchesEtag(req('"other"'), etag)).toBe(false);
    expect(matchesEtag(new Request("https://example.invalid/"), etag)).toBe(false);
  });

  it("answers 304 with an empty body when the consumer is up to date", () => {
    const body = "payload";
    const etag = etagFor(body);
    const fresh = publicResponse(
      new Request("https://example.invalid/"),
      body,
      "text/plain; charset=utf-8",
      T,
    );
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("ETag")).toBe(etag);
    expect(fresh.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(fresh.headers.get("Last-Modified")).toBe(new Date(T).toUTCString());
    expect(fresh.headers.get("Cache-Control")).toContain("max-age=60");
    expect(fresh.headers.get("X-Robots-Tag")).toBe("noindex");

    const cached = publicResponse(
      new Request("https://example.invalid/", { headers: { "If-None-Match": etag } }),
      body,
      "text/plain; charset=utf-8",
      T,
    );
    expect(cached.status).toBe(304);
    expect(cached.body).toBeNull();
    expect(cached.headers.get("ETag")).toBe(etag);
  });

  it("keeps the ETag stable across requests on the same snapshot", () => {
    // The payload carries `generated_at`, which differs on every request. If the
    // tag were hashed over the rendered bytes, a 304 could never fire and the
    // consumer would re-download the same snapshot on every poll.
    const obs = fullObservation();
    const first = buildCurrentJson(obs, STATION, licenseMeta(STATION), NOW);
    const later = buildCurrentJson(
      obs,
      STATION,
      licenseMeta(STATION),
      new Date(NOW.getTime() + 37_000),
    );

    expect(first.generated_at).not.toBe(later.generated_at);
    expect(snapshotIdentity(first)).toBe(snapshotIdentity(later));
    expect(etagFor(snapshotIdentity(first))).toBe(
      etagFor(snapshotIdentity(later)),
    );

    // …and the route's own wiring: same snapshot 37 s later → 304.
    const etag = etagFor(snapshotIdentity(first));
    const res = publicResponse(
      new Request("https://example.invalid/", {
        headers: { "If-None-Match": etag },
      }),
      JSON.stringify(later),
      "application/json; charset=utf-8",
      obs.observedAt,
      snapshotIdentity(later),
    );
    expect(res.status).toBe(304);
  });

  it("changes the ETag when the snapshot itself changes", () => {
    const a = buildCurrentJson(fullObservation(), STATION, licenseMeta(STATION), NOW);
    const warmer = { ...fullObservation(), temperature: r(6.1) };
    const b = buildCurrentJson(warmer, STATION, licenseMeta(STATION), NOW);
    expect(snapshotIdentity(a)).not.toBe(snapshotIdentity(b));
  });

  it("honours If-Modified-Since, but only without If-None-Match", () => {
    const body = "payload";
    const since = new Date(T).toUTCString();
    const ims = (headers: Record<string, string>) =>
      publicResponse(
        new Request("https://example.invalid/", { headers }),
        body,
        "text/plain; charset=utf-8",
        T,
      );

    expect(ims({ "If-Modified-Since": since }).status).toBe(304);
    // Older than the reading → the consumer's copy is out of date.
    expect(
      ims({ "If-Modified-Since": new Date(Date.parse(T) - 60_000).toUTCString() })
        .status,
    ).toBe(200);
    // RFC 9110: a present If-None-Match wins, even when it does not match.
    expect(
      ims({ "If-None-Match": '"stale"', "If-Modified-Since": since }).status,
    ).toBe(200);
    expect(ims({ "If-Modified-Since": "kein Datum" }).status).toBe(200);
  });

  it("answers the CORS preflight with access-control headers only", () => {
    const res = publicOptions();
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain(
      "If-None-Match",
    );
    expect(res.headers.get("Access-Control-Max-Age")).toBe("86400");
    // An entity tag on a preflight is meaningless — and an empty one is worse.
    expect(res.headers.get("ETag")).toBeNull();
  });

  it("omits Last-Modified when there is no observation time", () => {
    const res = publicResponse(
      new Request("https://example.invalid/"),
      "x",
      "text/plain; charset=utf-8",
      null,
    );
    expect(res.headers.get("Last-Modified")).toBeNull();
  });
});

// ── Wind unit — regression for the 2026-12-01 correction ────────────────────

describe("wind unit: the feed stores km/h, never m/s", () => {
  // 1.8 mph as the feed stores it: 1.8 × 1.609344. Every raw wind value sits on
  // this 0.1-mph-in-km/h grid, which is what proves the stored number is km/h —
  // in m/s the same console step would be 0.0894, not 0.1609344.
  const RAW = 2.8968192;

  const windy = (): PublicObservation => ({
    ...fullObservation(),
    windSpeed: r(RAW),
    windGust: r(RAW),
    today: {
      ...fullObservation().today,
      windSpeedMax: { value: RAW, at: T },
      windGustMax: { value: RAW, at: T },
    },
  });

  it("labels JSON km/h and publishes the reading unchanged", () => {
    const payload = buildCurrentJson(
      windy(),
      STATION,
      licenseMeta(STATION),
      NOW,
    ) as Record<string, any>;
    expect(payload.units.wind_speed).toBe("km/h");
    expect(payload.units.wind_gust).toBe("km/h");
    // 2.9, not 10.4: no 3.6 factor anywhere on the way out.
    expect(payload.current.wind_speed).toBe(2.9);
    expect(payload.current.wind_gust).toBe(2.9);
  });

  it("writes every realtime.txt wind field without the 3.6 factor", () => {
    const f = buildRealtimeTxt(windy(), STATION, NOW).trimEnd().split(" ");
    const at = (n: number) => f[n - 1];
    expect(at(6)).toBe("2.9"); // wind speed
    expect(at(7)).toBe("2.9"); // latest wind
    expect(at(14)).toBe("km/h"); // and the file says so
    expect(at(31)).toBe("2.9"); // today's peak wind
    expect(at(33)).toBe("2.9"); // today's peak gust
    expect(at(41)).toBe("2.9"); // latest gust
  });

  it("converts to m/s for the Beaufort lookup, whose scale is metric", () => {
    // 20 km/h = 5.56 m/s → force 4. Feeding the km/h number straight into the
    // m/s scale would have yielded force 8 — the bug this test pins down.
    const obs: PublicObservation = { ...fullObservation(), windSpeed: r(20) };
    const f = buildRealtimeTxt(obs, STATION, NOW).trimEnd().split(" ");
    expect(f[12]).toBe("4");
    expect(beaufort(20)).toBe(8); // the wrong reading, kept here as contrast
  });
});
