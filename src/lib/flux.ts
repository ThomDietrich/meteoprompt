import "server-only";

import {
  degreesToCompass,
  getByKey,
  type CatalogEntry,
} from "@/lib/catalog";
import { validateChartDataShape } from "@/lib/chart-catalog";
import {
  influxBucket,
  runFluxEntityRows,
  runFluxEntityStateRows,
  runFluxPoints,
  runFluxScalar,
} from "@/lib/influx";
import { planHistory } from "@/lib/history";
import { KENNWERTE, type KennwertValue } from "@/lib/kennwerte";
import { evaluatePlausibility, stationCell } from "@/lib/plausibility";
import { stationMeta } from "@/lib/station";
import { groupShowers, SHOWER_MIT_HOURS } from "@/lib/shower";
import {
  applyTransform,
  defaultBase,
  isTransform,
} from "@/lib/transforms";
import type {
  Answer,
  ChartSpec,
  ChartType,
  ResolvedAnswer,
  ResolvedSeries,
  Series,
  SeriesPoint,
  TimeRange,
} from "@/lib/query-spec";
import {
  adaptiveWindow,
  compareOp,
  dayKey,
  dayLengthHours,
  durationMs,
  extremeWindow,
  missingEntityIds,
  MS,
  rangeSpanMs,
  sanitizeRangeToken,
  sanitizeWindow,
  TERMINAL_SORT,
  timeSrcClause,
  TZ_PREAMBLE,
} from "@/lib/flux-helpers";

/**
 * Raised when a spec can't be resolved into data: a chart type not satisfiable by
 * the requested series shape, an unknown transform, a missing rain series, or an
 * unknown answer metric.
 */
export class ChartShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChartShapeError";
  }
}

/**
 * ChartSpec → Flux → resolved data series (server-only).
 *
 * Whitelist guarantee: `entityId` comes ONLY from the catalog (never from the
 * LLM). The metric key is validated against the catalog before any Flux is built,
 * so the LLM cannot inject a free entity string or spray across the 30k entities.
 *
 * Accumulator special-case (rainCounter metrics rainfall / evapotranspiration):
 * daily counters are differentiated then summed — never summed raw. See
 * docs/data-quality-influxdb.md.
 */


/** Map a v2 aggregation to its Flux function name. */
function aggregationFn(agg: string): "mean" | "sum" | "min" | "max" {
  switch (agg) {
    case "sum":
      return "sum";
    case "min":
      return "min";
    case "max":
      return "max";
    default:
      return "mean";
  }
}


/** Build the Flux for one metric series against the resolved catalog entry. */
function buildSeriesFlux(
  bucket: string,
  cat: CatalogEntry,
  series: Series,
  timeRange: TimeRange,
): string {
  if (series.source.kind !== "metric") {
    throw new Error(`Unsupported source kind: ${series.source.kind}`);
  }

  const start = sanitizeRangeToken(timeRange.start, "-7d");
  const stop = sanitizeRangeToken(timeRange.stop ?? "now", "now()");

  // TZ preamble first, then the query — windows align to Europe/Berlin.
  const base = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r["entity_id"] == "${cat.entityId}")
  |> filter(fn: (r) => r["_field"] == "value")`;

  // CONVENTION: every time-series query ends with `sort(columns: ["_time"])` as
  // its final pipe before yield — guarantees chronological order. Unsorted Flux
  // results (aggregateWindow over multi-shard ranges) caused a phantom first↔last
  // connecting line/arc on the chart. See TERMINAL_SORT.
  // Daily accumulator (rainfall + evapotranspiration): differentiate the daily
  // counter (nonNegative caps the midnight reset) then sum over the window.
  if (cat.rainCounter) {
    const requested = sanitizeWindow(
      series.source.window ?? cat.defaultWindow,
      cat.defaultWindow,
    );
    const window = adaptiveWindow(timeRange, requested);
    // group(entity_id) BEFORE difference: the bucket is sharded (a storage-shard
    // boundary in the range splits one series into several tables), and both
    // difference() AND sum() run PER TABLE — so a window straddling the boundary
    // would emit a duplicate bucket and a long range would sum to several partial
    // totals. Collapsing to one table per entity bridges the shard boundary so the
    // difference is continuous and the monthly/daily sums are correct. (No-op for
    // single-shard ranges.) See docs/data-quality-influxdb.md.
    return `${base}
  |> group(columns: ["entity_id"])
  |> difference(nonNegative: true)
  |> aggregateWindow(every: ${window}, fn: sum, createEmpty: false${timeSrcClause(window)})
  ${TERMINAL_SORT}
  |> yield(name: "${series.id}")`;
  }

  // Standard metric: optional aggregateWindow. `none` → raw points (short ranges only).
  const agg = series.source.aggregation;
  if (agg === "none") {
    return `${base}
  ${TERMINAL_SORT}
  |> yield(name: "${series.id}")`;
  }

  const requested = sanitizeWindow(
    series.source.window ?? cat.defaultWindow,
    cat.defaultWindow,
  );
  const window = adaptiveWindow(timeRange, requested);
  return `${base}
  |> aggregateWindow(every: ${window}, fn: ${aggregationFn(agg)}, createEmpty: false${timeSrcClause(window)})
  ${TERMINAL_SORT}
  |> yield(name: "${series.id}")`;
}

/**
 * spec-07 — fetch the rain accumulator's WET INCREMENTS at archive resolution
 * for shower sessionization (NO aggregateWindow/sum — the app groups them).
 * `difference(nonNegative:true)` turns the daily accumulator into per-reading
 * increments (and caps the midnight reset + identical HA-oversampled values →
 * diff 0); `filter(_value > 0)` keeps only wet readings; group(entity_id) bridges
 * the storage-shard boundary (see the rainCounter note). TERMINAL_SORT guarantees
 * chronological order for the in-app walk.
 */
function buildRainIncrementsFlux(
  bucket: string,
  cat: CatalogEntry,
  timeRange: TimeRange,
): string {
  const start = sanitizeRangeToken(timeRange.start, "-90d");
  const stop = sanitizeRangeToken(timeRange.stop ?? "now", "now()");
  return `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r["entity_id"] == "${cat.entityId}")
  |> filter(fn: (r) => r["_field"] == "value")
  |> group(columns: ["entity_id"])
  |> difference(nonNegative: true)
  |> filter(fn: (r) => r._value > 0.0)
  ${TERMINAL_SORT}
  |> yield(name: "increments")`;
}

/**
 * Resolve every series of a ChartSpec into data. Each series runs as its own
 * Flux query (simpler + isolates failures than multi-yield parsing). Unknown
 * metric keys throw — callers map that to 4xx/5xx.
 */
export async function resolveChartSeries(
  spec: ChartSpec,
): Promise<ResolvedSeries[]> {
  const bucket = influxBucket();

  // Derived series (degree-days) — resolve each via the transform registry.
  if (spec.series.some((s) => s.source.kind === "derived")) {
    return Promise.all(
      spec.series.map((series) => resolveDerivedSeries(bucket, series, spec)),
    );
  }

  // 1) Validate the chart type is satisfiable by the requested series shape.
  const shapeError = validateChartDataShape(spec.chart, {
    seriesCount: spec.series.length,
    roles: spec.series.map((s) => s.role),
  });
  if (shapeError) throw new ChartShapeError(shapeError);

  // 2) Resolve each metric series → catalog entry (whitelist).
  const resolvedCats = spec.series.map((series) => {
    if (series.source.kind !== "metric") {
      throw new Error(
        `Series "${series.id}" uses unsupported source kind "${series.source.kind}"`,
      );
    }
    const cat = getByKey(series.source.metric);
    if (!cat) {
      throw new Error(
        `Series "${series.id}" references unknown metric "${series.source.metric}"`,
      );
    }
    return { series, cat };
  });

  // 3) Extreme-answer context: instead of a raw mean line, draw a coarse
  // daily-MIN envelope for a "coldest"/min query or daily-MAX for a "hottest"/max
  // query — it actually shows the troughs/peaks the answer marks. A coarse series
  // is always returned (the window widens with the range), never value-only.
  if (
    spec.answer?.kind === "extreme" &&
    spec.chart === "line" &&
    resolvedCats.length === 1
  ) {
    return resolveExtremeContext(bucket, resolvedCats[0], spec, spec.answer.mode);
  }

  // 4) Comparison overlay: a line chart whose series carry their OWN timeRange
  // (e.g. "Juni dieses vs. letztes Jahr"). Resolve each on its own range, then
  // rebase the x-axis to a shared relative axis so the periods overlap.
  if (
    spec.chart === "line" &&
    spec.series.length >= 2 &&
    spec.series.some((s) => s.timeRange)
  ) {
    return resolveComparison(bucket, resolvedCats, spec);
  }

  // 5) Dispatch by chart type to the matching data-shaping resolver.
  return shapeChart(spec, resolvedCats);
}

/**
 * Resolve a chart's series AND its optional computed answer. For an extreme-line
 * spec this runs a SINGLE windowed scan (the envelope) and derives the answer
 * from it — avoiding a second raw min()/max() scan so even multi-year extreme
 * queries stay under the default timeout. Other cases resolve series + answer
 * separately (in parallel). The routes call this instead of the two resolvers.
 */
export async function resolveChart(
  requested: ChartSpec,
): Promise<{ series: ResolvedSeries[]; answer?: ResolvedAnswer; notice?: string }> {
  // spec-16: series that start after the requested range are swapped for their
  // long-history equivalent (or noted) BEFORE any Flux runs. Callers keep returning the
  // requested spec, so persisted cards stay unchanged.
  const { spec, notice } = planHistory(requested);

  // Single-scan path: extreme answer on a single-metric line.
  if (
    spec.answer?.kind === "extreme" &&
    spec.chart === "line" &&
    spec.series.length === 1 &&
    spec.series[0].source.kind === "metric"
  ) {
    const metric = spec.series[0].source.metric;
    const cat = getByKey(metric);
    if (cat) {
      const bucket = influxBucket();
      const { series, answer } = await extremeEnvelope(
        bucket,
        { series: spec.series[0], cat },
        spec,
        spec.answer.mode,
      );
      return {
        series: ensureChronological(spec, [series]),
        answer,
        ...(notice ? { notice } : {}),
      };
    }
  }

  // General path: resolve series and answer independently (in parallel).
  const [series, answer] = await Promise.all([
    resolveChartSeries(spec),
    resolveAnswer(spec),
  ]);
  return {
    series: ensureChronological(spec, series),
    ...(answer ? { answer } : {}),
    ...(notice ? { notice } : {}),
  };
}

/**
 * Defensive guard: for line/area charts, ensure every series' points are sorted
 * by time ascending — so a connected line can never draw a phantom arc from the
 * last point back to the first (which would happen with out-of-order points).
 * Other chart types (candlestick/heatmap/scatter) are left untouched.
 */
function ensureChronological(
  spec: ChartSpec,
  series: ResolvedSeries[],
): ResolvedSeries[] {
  if (spec.chart !== "line") return series;
  return series.map((s) => ({ ...s, points: sortByTime(s.points) }));
}

/**
 * Context series for an EXTREME answer: a coarse min/max envelope matching the
 * answer mode (min→troughs, max→peaks). The window scales with the range so the
 * series stays bounded (~≤800 pts) — short ranges fine, multi-year ranges
 * weekly — but a SERIES is ALWAYS returned (never value-only).
 */
async function resolveExtremeContext(
  bucket: string,
  sc: SeriesCat,
  spec: ChartSpec,
  mode: "min" | "max",
): Promise<ResolvedSeries[]> {
  const points = await extremeEnvelope(bucket, sc, spec, mode);
  return [points.series];
}

/**
 * Pinpoint the exact extreme within the envelope BUCKET starting at `bucketStart`
 * via a narrow raw min()/max(). aggregateWindow now labels every bucket by its
 * START (`_start`, spec-13), so the bucket covers `[bucketStart, bucketStart +
 * windowMs)`. That window is at most a few days (1d–7d), so the scan is cheap
 * regardless of the overall range. The scanned interval is identical to before
 * (only the label moved from `_stop` to `_start`), so the answer's value/time are
 * unchanged. Returns the precise `(_time, _value)`, or null if the window is empty.
 */
async function rawExtremeInBucket(
  bucket: string,
  cat: CatalogEntry,
  mode: "min" | "max",
  bucketStart: string,
  windowMs: number,
): Promise<SeriesPoint | null> {
  const start = new Date(bucketStart);
  // Pad the window by 1ms so the boundary instant at the far edge is included.
  const stop = new Date(start.getTime() + windowMs + 1);
  const flux = `from(bucket: "${bucket}")
  |> range(start: ${start.toISOString()}, stop: ${stop.toISOString()})
  |> filter(fn: (r) => r["entity_id"] == "${cat.entityId}")
  |> filter(fn: (r) => r["_field"] == "value")
  |> ${mode}()
  |> keep(columns: ["_time", "_value"])`;
  const pts = await runFluxPoints(flux);
  return pts[0] ?? null;
}

/**
 * Compute the extreme min/max for an answer with a LAYERED query (cheap, no long
 * timeout): a coarse min/max ENVELOPE finds the extreme bucket (and serves as
 * the context series — daily MIN for "coldest" / MAX for "hottest", so it shows
 * the troughs/peaks). When that bucket is ≥1 day wide, a second NARROW raw
 * min()/max() scoped to just that day pinpoints the exact minute + true value.
 * Both queries are bounded, so even multi-year extremes stay under the default
 * timeout. The series is always returned (never value-only).
 */
async function extremeEnvelope(
  bucket: string,
  sc: SeriesCat,
  spec: ChartSpec,
  mode: "min" | "max",
): Promise<{ series: ResolvedSeries; answer: ResolvedAnswer }> {
  const span = rangeSpanMs(spec.timeRange);
  // Daily-grain series keep a daily envelope (see extremeWindow in flux-helpers).
  const base = extremeWindow(span, (durationMs(sc.cat.defaultWindow) ?? 0) >= MS.d);
  // The actual envelope window after adaptiveWindow may be coarser than `base`.
  const effective = adaptiveWindow(spec.timeRange, sanitizeWindow(base, "1d"));
  const windowMs = durationMs(effective) ?? MS.d;
  // For coarse (≥1d) envelopes over long ranges use cheap UTC bucketing — the TZ-aware
  // aggregate is far slower over multi-year ranges. Up to 90 days keep local time: daily-
  // grain series always get a 1d envelope there (spec-16), and a UTC day would shift
  // readings from just after Berlin midnight into the previous day.
  const coarse = windowMs >= MS.d;
  const localTz = !coarse || (span != null && span <= 90 * MS.d);
  const points = await windowedPoints(
    bucket,
    sc.cat,
    mode,
    base,
    spec.timeRange,
    localTz,
  );

  // The extreme bucket of the envelope (coarse to find the day/week).
  let best: SeriesPoint | null = null;
  for (const p of points) {
    if (best == null) best = p;
    else if (mode === "min" ? p.v < best.v : p.v > best.v) best = p;
  }

  // Layered pinpoint: for a ≥1d bucket, refine to the exact minute + true value
  // with one narrow raw query scoped to that bucket's window. Sub-daily buckets
  // are already precise enough.
  let exact = best;
  if (best && coarse) {
    try {
      const pinned = await rawExtremeInBucket(
        bucket,
        sc.cat,
        mode,
        best.t,
        windowMs,
      );
      if (pinned) exact = pinned;
    } catch {
      // Pinpoint is best-effort — fall back to the bucket time/value.
    }
  }

  const grain = coarse ? "Tages" : "Verlaufs";
  const series: ResolvedSeries = {
    ...baseSeries(sc, points),
    label:
      sc.series.label ||
      `${sc.cat.labelDe} (${grain}-${mode === "min" ? "Min" : "Max"})`,
  };
  const answer: ResolvedAnswer = {
    kind: "extreme",
    label:
      mode === "min"
        ? `Tiefstwert ${sc.cat.labelDe}`
        : `Höchstwert ${sc.cat.labelDe}`,
    unit: sc.cat.unit,
    value: exact ? Math.round(exact.v * 10) / 10 : null,
    t: exact ? exact.t : null,
  };
  return { series, answer };
}

/** Effective time range for a series: its own override, else the chart's. */
function seriesTimeRange(series: Series, spec: ChartSpec): TimeRange {
  return series.timeRange ?? spec.timeRange;
}

/**
 * Resolve a derived (degree-day) series: pull the input metric's daily-mean
 * temperature over the range, then run the named transform server-side. The
 * result is a cumulative line. See transforms.ts + spec-05 §4.
 */
async function resolveDerivedSeries(
  bucket: string,
  series: Series,
  spec: ChartSpec,
): Promise<ResolvedSeries> {
  if (series.source.kind !== "derived") {
    throw new Error("resolveDerivedSeries called on a non-derived series");
  }
  const src = series.source;
  if (src.transform === "waterBalance") {
    return resolveWaterBalance(bucket, series, spec);
  }
  if (!isTransform(src.transform)) {
    throw new ChartShapeError(`Unbekannte Transform: ${src.transform}`);
  }
  const inputMetric = src.inputs[0]?.metric ?? "outdoor_temperature";
  const cat = getByKey(inputMetric);
  if (!cat) {
    throw new Error(`Derived input references unknown metric "${inputMetric}"`);
  }

  const dailyMeans = await windowedPoints(
    bucket,
    cat,
    "mean",
    "1d",
    seriesTimeRange(series, spec),
  );
  const base = src.base ?? defaultBase(src.transform);
  const result = applyTransform(src.transform, dailyMeans, base);

  return {
    id: series.id,
    label: series.label || result.label,
    unit: result.unit,
    role: series.role,
    color: series.color,
    points: result.cumulative,
  };
}

/**
 * spec-12 P1: cumulative climatic water balance = Σ (daily rain − daily ET), in mm.
 * Rain from the daily accumulator `regen_tag` (difference(nonNegative)+sum, robust
 * over the full ~4.6y history). ET from `evapotranspiration_intervall` deduped at the
 * 5-min archive interval then summed — this is the ONLY ET series with real history
 * (~2024+; `evapotranspiration_tag` is forward-only from 2026-07). That interval series
 * was HA-oversampled historically, so dedup(5m last) is required; forward it is 1×/5min
 * so the dedup is a harmless no-op. Days aligned on the Europe/Berlin calendar day;
 * missing ET days count as 0. Rising line = water surplus, falling = drought stress.
 */
const ET_INTERVAL_ENTITY = "garten_ventus_w830_evapotranspiration_intervall";

async function resolveWaterBalance(
  bucket: string,
  series: Series,
  spec: ChartSpec,
): Promise<ResolvedSeries> {
  const rainCat = getByKey("rainfall");
  if (!rainCat) {
    throw new ChartShapeError("Wasserbilanz: Regen-Serie fehlt im Katalog");
  }

  const tr = seriesTimeRange(series, spec);
  const start = sanitizeRangeToken(tr.start, "-90d");
  const stop = sanitizeRangeToken(tr.stop ?? "now", "now()");
  const window = adaptiveWindow(tr, "1d");

  // Daily rain totals from the accumulator (difference+sum; group bridges shards).
  const rainFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r["entity_id"] == "${rainCat.entityId}")
  |> filter(fn: (r) => r["_field"] == "value")
  |> group(columns: ["entity_id"])
  |> difference(nonNegative: true)
  |> aggregateWindow(every: ${window}, fn: sum, createEmpty: false${timeSrcClause(window)})
  ${TERMINAL_SORT}`;

  // Daily ET totals: dedup HA-oversampling at the 5-min archive interval, then sum.
  // group(entity_id) BEFORE the windows bridges the storage-shard boundary (same as
  // rainFlux) so a day straddling a shard isn't split into two partial-sum rows.
  const etFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r["entity_id"] == "${ET_INTERVAL_ENTITY}")
  |> filter(fn: (r) => r["_field"] == "value")
  |> group(columns: ["entity_id"])
  |> aggregateWindow(every: 5m, fn: last, createEmpty: false)
  |> aggregateWindow(every: ${window}, fn: sum, createEmpty: false${timeSrcClause(window)})
  ${TERMINAL_SORT}`;

  const [rainPts, etPts] = await Promise.all([
    runFluxPoints(rainFlux),
    runFluxPoints(etFlux),
  ]);

  const rainByDay = new Map(rainPts.map((p) => [dayKey(p.t), p.v]));
  const etByDay = new Map(etPts.map((p) => [dayKey(p.t), p.v]));
  const tByDay = new Map<string, string>();
  for (const p of rainPts) tByDay.set(dayKey(p.t), p.t);
  for (const p of etPts) if (!tByDay.has(dayKey(p.t))) tByDay.set(dayKey(p.t), p.t);

  const days = [...tByDay.keys()].sort();
  let running = 0;
  const points: SeriesPoint[] = days.map((day) => {
    running += (rainByDay.get(day) ?? 0) - (etByDay.get(day) ?? 0);
    return { t: tByDay.get(day) as string, v: Math.round(running * 10) / 10 };
  });

  return {
    id: series.id,
    label: series.label || "Wasserbilanz (Regen − Verdunstung)",
    unit: "mm",
    role: series.role,
    color: series.color,
    points,
  };
}

/**
 * Comparison overlay: resolve each series on its own timeRange, then rebase the
 * x-axis to a shared relative axis (day-of-period, anchored at a common epoch)
 * so two different years line up. Series labels stay the period descriptors.
 */
async function resolveComparison(
  bucket: string,
  scs: SeriesCat[],
  spec: ChartSpec,
): Promise<ResolvedSeries[]> {
  return Promise.all(
    scs.map(async (sc) => {
      const tr = seriesTimeRange(sc.series, spec);
      const raw = await runFluxPoints(
        buildSeriesFlux(bucket, sc.cat, sc.series, tr),
      );
      // Rebase: offset each point's date to a common reference year (2000) but
      // keep month/day/time, so periods from different years overlap on the axis.
      const rebased = raw.map((p) => {
        const d = new Date(p.t);
        const rebasedDate = new Date(
          Date.UTC(
            2000,
            d.getUTCMonth(),
            d.getUTCDate(),
            d.getUTCHours(),
            d.getUTCMinutes(),
          ),
        );
        return { t: rebasedDate.toISOString(), v: p.v };
      });
      return { ...baseSeries(sc, rebased) };
    }),
  );
}

type SeriesCat = { series: Series; cat: CatalogEntry };

/**
 * Sort points by time ASCENDING (defensive). Some Flux aggregates over long,
 * multi-shard ranges can return rows out of chronological order; an unsorted
 * line/area series would draw a phantom arc from the last point back to the
 * first. Sorting here guarantees a clean chronological line everywhere.
 */
function sortByTime(points: SeriesPoint[]): SeriesPoint[] {
  return [...points].sort((a, b) => a.t.localeCompare(b.t));
}

/** Build a base ResolvedSeries (metadata + colour), points filled by callers. */
function baseSeries(
  sc: SeriesCat,
  points: SeriesPoint[] = [],
): ResolvedSeries {
  return {
    id: sc.series.id,
    label: sc.series.label || sc.cat.labelDe,
    unit: sc.cat.unit,
    role: sc.series.role,
    color: sc.series.color,
    points: sortByTime(points),
  };
}

/** Run the standard time-series query for one metric series. */
async function standardPoints(
  bucket: string,
  sc: SeriesCat,
  timeRange: TimeRange,
): Promise<SeriesPoint[]> {
  return runFluxPoints(buildSeriesFlux(bucket, sc.cat, sc.series, timeRange));
}

/** Run a windowed aggregate query and return points. */
async function windowedPoints(
  bucket: string,
  cat: CatalogEntry,
  fn: "min" | "max" | "mean" | "sum" | "first" | "last",
  window: string,
  timeRange: TimeRange,
  // Local-time bucket boundaries (Europe/Berlin). Correct for daily/hourly
  // charts, but the TZ-aware aggregateWindow is MUCH slower over long ranges
  // (DST-aware bucketing across years). Callers that only need a coarse trend
  // (the extreme envelope) pass false to use cheap UTC bucketing.
  localTz = true,
): Promise<SeriesPoint[]> {
  const start = sanitizeRangeToken(timeRange.start, "-7d");
  const stop = sanitizeRangeToken(timeRange.stop ?? "now", "now()");
  // Coarsen long ranges so heavy aggregates (candlestick/heatmaps/count/…) stay
  // bounded; never finer than requested, so short ranges keep their resolution.
  const w = adaptiveWindow(timeRange, sanitizeWindow(window, "1d"));
  const preamble = localTz ? TZ_PREAMBLE : "";
  const flux = `${preamble}from(bucket: "${bucket}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r["entity_id"] == "${cat.entityId}")
  |> filter(fn: (r) => r["_field"] == "value")
  |> aggregateWindow(every: ${w}, fn: ${fn}, createEmpty: false, timeSrc: "_start")
  ${TERMINAL_SORT}
  |> yield(name: "v")`;
  return runFluxPoints(flux);
}


/**
 * Dispatch a ChartSpec to the data-shaping logic for its type. Returns the
 * ResolvedSeries array (standard `points` for time-series types; `shaped`
 * payload for the others). See spec-04 §7.
 */
async function shapeChart(
  spec: ChartSpec,
  scs: SeriesCat[],
): Promise<ResolvedSeries[]> {
  const bucket = influxBucket();
  const chart: ChartType = spec.chart;

  switch (chart) {
    // ── Range types: one metric → min/max per window ───────────────────────
    case "candlestick": {
      const sc = scs[0];
      const win = sanitizeWindow(sc.series.source.kind === "metric" ? sc.series.source.window : undefined, "1d");
      const [mins, maxs, firsts, lasts] = await Promise.all([
        windowedPoints(bucket, sc.cat, "min", win, spec.timeRange),
        windowedPoints(bucket, sc.cat, "max", win, spec.timeRange),
        windowedPoints(bucket, sc.cat, "first", win, spec.timeRange),
        windowedPoints(bucket, sc.cat, "last", win, spec.timeRange),
      ]);
      const minBy = new Map(mins.map((p) => [p.t, p.v]));
      const maxBy = new Map(maxs.map((p) => [p.t, p.v]));
      const firstBy = new Map(firsts.map((p) => [p.t, p.v]));
      const lastBy = new Map(lasts.map((p) => [p.t, p.v]));
      const ohlc = [...minBy.keys()]
        .filter((t) => maxBy.has(t))
        .sort()
        .map((t) => ({
          t,
          open: firstBy.get(t) ?? minBy.get(t)!,
          close: lastBy.get(t) ?? maxBy.get(t)!,
          low: minBy.get(t)!,
          high: maxBy.get(t)!,
        }));
      return [{ ...baseSeries(sc), shaped: { shape: "ohlc", ohlc } }];
    }

    case "rangeBand":
    case "barRange": {
      const sc = scs[0];
      const win = sanitizeWindow(sc.series.source.kind === "metric" ? sc.series.source.window : undefined, chart === "rangeBand" ? "1h" : "1d");
      const [mins, maxs] = await Promise.all([
        windowedPoints(bucket, sc.cat, "min", win, spec.timeRange),
        windowedPoints(bucket, sc.cat, "max", win, spec.timeRange),
      ]);
      const maxBy = new Map(maxs.map((p) => [p.t, p.v]));
      const band = mins
        .filter((p) => maxBy.has(p.t))
        .map((p) => ({ t: p.t, low: p.v, high: maxBy.get(p.t)! }));
      return [{ ...baseSeries(sc), shaped: { shape: "band", band } }];
    }

    // ── Scatter: two metrics joined on a shared 1h grid ────────────────────
    case "scatter": {
      const xs = scs.find((s) => s.series.role === "x") ?? scs[0];
      const ys = scs.find((s) => s.series.role === "y") ?? scs[1];
      const [xp, yp] = await Promise.all([
        standardPoints(bucket, xs, spec.timeRange),
        standardPoints(bucket, ys, spec.timeRange),
      ]);
      const yBy = new Map(yp.map((p) => [p.t, p.v]));
      const pairs = xp
        .filter((p) => yBy.has(p.t))
        .map((p) => ({ x: p.v, y: yBy.get(p.t)!, t: p.t }));
      // Label both axes via two series so the renderer knows units/labels.
      return [
        { ...baseSeries(xs), shaped: { shape: "xy", pairs } },
        baseSeries(ys),
      ];
    }

    // ── Calendar heatmap: daily aggregate ──────────────────────────────────
    case "heatmapCalendar": {
      const sc = scs[0];
      const pts = await windowedPoints(bucket, sc.cat, sc.cat.rainCounter ? "sum" : "mean", "1d", spec.timeRange);
      const calendar = pts.map((p) => ({ date: dayKey(p.t), value: p.v }));
      return [{ ...baseSeries(sc), shaped: { shape: "calendar", calendar } }];
    }

    // ── Hour×weekday heatmap: 1h means grouped to a 24×7 matrix ────────────
    case "heatmapHourDay": {
      const sc = scs[0];
      const pts = await windowedPoints(bucket, sc.cat, "mean", "1h", spec.timeRange);
      // Accumulate mean per (hour, weekday) bucket. weekday: Mon=0..Sun=6.
      const sum = new Map<string, { s: number; n: number }>();
      for (const p of pts) {
        const d = new Date(p.t);
        // Local getters → Europe/Berlin (container TZ), so the diurnal pattern
        // lands on the correct local hour/weekday, not UTC.
        const hour = d.getHours();
        const weekday = (d.getDay() + 6) % 7; // JS Sun=0 → Mon=0
        const key = `${hour}-${weekday}`;
        const cur = sum.get(key) ?? { s: 0, n: 0 };
        cur.s += p.v;
        cur.n += 1;
        sum.set(key, cur);
      }
      const matrix = [...sum.entries()].map(([key, { s, n }]) => {
        const [hour, weekday] = key.split("-").map(Number);
        return { hour, weekday, value: s / n };
      });
      return [{ ...baseSeries(sc), shaped: { shape: "matrix", matrix } }];
    }

    // ── Gauge: single latest value ─────────────────────────────────────────
    case "gauge": {
      const sc = scs[0];
      const pts = await standardPoints(bucket, sc, spec.timeRange);
      const last = pts.length > 0 ? pts[pts.length - 1].v : null;
      return [{ ...baseSeries(sc), shaped: { shape: "scalar", scalar: last } }];
    }

    // ── Boxplot / violin: distribution grouped by period ───────────────────
    case "boxplot":
    case "violin": {
      const sc = scs[0];
      // Sample at 1h to keep payloads bounded, then group by calendar month.
      const pts = await windowedPoints(bucket, sc.cat, "mean", "1h", spec.timeRange);
      const byPeriod = new Map<string, number[]>();
      for (const p of pts) {
        const key = p.t.slice(0, 7); // YYYY-MM
        const arr = byPeriod.get(key) ?? [];
        arr.push(p.v);
        byPeriod.set(key, arr);
      }
      const groups = [...byPeriod.entries()]
        .sort()
        .map(([label, values]) => ({ label, values }));
      return [
        { ...baseSeries(sc), shaped: { shape: "distribution", groups } },
      ];
    }

    // ── Regen pro Schauer: rain increments → in-app sessionized events ─────
    case "showerBars": {
      const sc = scs[0];
      // Fetch the wet increments (no aggregateWindow/sum) then group in-app.
      const increments = await runFluxPoints(
        buildRainIncrementsFlux(bucket, sc.cat, spec.timeRange),
      );
      const mit =
        typeof spec.mit === "number" && spec.mit > 0
          ? spec.mit
          : SHOWER_MIT_HOURS;
      const showers = groupShowers(increments, mit);
      return [{ ...baseSeries(sc), shaped: { shape: "showers", showers } }];
    }

    // ── Radar / themeRiver: several metrics, time-series points ────────────
    case "radar":
    case "themeRiver": {
      // Resolve each metric as standard points; the renderer reshapes.
      return Promise.all(
        scs.map(async (sc) => baseSeries(sc, await standardPoints(bucket, sc, spec.timeRange))),
      );
    }

    // ── Standard time-series types (line / bars / windrose) ────────────────
    case "line":
    case "bars":
    case "windrose":
    default: {
      return Promise.all(
        scs.map(async (sc) => baseSeries(sc, await standardPoints(bucket, sc, spec.timeRange))),
      );
    }
  }
}

// ── Answer resolvers (spec-05 §4): extreme / scalar / count ─────────────────


/**
 * Resolve a ChartSpec.answer into a prominent computed result (spec-05 §4).
 * Whitelist: the answer's metric must be in the catalog. Returns null if the
 * spec has no answer.
 */
export async function resolveAnswer(
  spec: ChartSpec,
): Promise<ResolvedAnswer | undefined> {
  const answer = spec.answer;
  if (!answer) return undefined;

  const bucket = influxBucket();
  const cat = getByKey(answer.metric);
  if (!cat) {
    throw new ChartShapeError(`Unbekannte Metrik in Answer: ${answer.metric}`);
  }
  const start = sanitizeRangeToken(spec.timeRange.start, "-30d");
  const stop = sanitizeRangeToken(spec.timeRange.stop ?? "now", "now()");

  if (answer.kind === "extreme") {
    // min()/max() in Flux keep the row's timestamp → value + exact time in one.
    const fn = answer.mode === "min" ? "min" : "max";
    const flux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r["entity_id"] == "${cat.entityId}")
  |> filter(fn: (r) => r["_field"] == "value")
  |> ${fn}()
  |> keep(columns: ["_time", "_value"])`;
    const pts = await runFluxPoints(flux);
    const hit = pts[0] ?? null;
    return {
      kind: "extreme",
      label:
        answer.mode === "min"
          ? `Tiefstwert ${cat.labelDe}`
          : `Höchstwert ${cat.labelDe}`,
      unit: cat.unit,
      // Round to 1 decimal for parity with the fast/scalar extreme paths.
      value: hit ? Math.round(hit.v * 10) / 10 : null,
      t: hit ? hit.t : null,
    };
  }

  if (answer.kind === "scalar") {
    // Daily accumulator (rain + ET) → sum the differenced counter; else aggregate raw.
    let flux: string;
    if (cat.rainCounter && answer.agg === "sum") {
      flux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r["entity_id"] == "${cat.entityId}")
  |> filter(fn: (r) => r["_field"] == "value")
  |> group(columns: ["entity_id"])
  |> difference(nonNegative: true)
  |> sum()
  |> keep(columns: ["_value"])`;
    } else {
      flux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r["entity_id"] == "${cat.entityId}")
  |> filter(fn: (r) => r["_field"] == "value")
  |> ${answer.agg}()
  |> keep(columns: ["_value"])`;
    }
    // mean()/sum() drop _time → read just the scalar value.
    const v = await runFluxScalar(flux);
    const aggLabel = { mean: "Durchschnitt", sum: "Summe", min: "Minimum", max: "Maximum" }[answer.agg];
    return {
      kind: "scalar",
      label: `${aggLabel} ${cat.labelDe}`,
      unit: cat.unit,
      value: v == null ? null : Math.round(v * 10) / 10,
    };
  }

  // count: number of days/hours meeting op+threshold. Frost → day-min,
  // heat → day-max; default day-max for ">" and day-min for "<".
  const op = compareOp(answer.op);
  const window = answer.per === "hour" ? "1h" : "1d";
  const dayFn = op === "<" || op === "<=" ? "min" : "max";
  const flux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: ${start}, stop: ${stop})
  |> filter(fn: (r) => r["entity_id"] == "${cat.entityId}")
  |> filter(fn: (r) => r["_field"] == "value")
  |> aggregateWindow(every: ${window}, fn: ${dayFn}, createEmpty: false)
  |> filter(fn: (r) => r["_value"] ${op} ${answer.threshold})
  |> count()
  |> keep(columns: ["_value"])`;
  // count() drops _time → read the scalar; no rows means zero matches.
  const n = (await runFluxScalar(flux)) ?? 0;
  const perLabel = answer.per === "hour" ? "Stunden" : "Tage";
  return {
    kind: "count",
    label: `${perLabel} mit ${cat.labelDe} ${op} ${answer.threshold} ${cat.unit}`,
    unit: perLabel,
    value: n,
    count: n,
  };
}

// ── Kennwerte (live values for the header row, spec-03 §4) ──────────────────

/**
 * DE-format a Kennwert secondary value WITHOUT a unit (the unit is already on the
 * main value). Degrees / W/m² / UV ("–") read as integers; everything else gets
 * one decimal — same precision rule the row's `formatValue` uses (spec-09 A).
 */
function formatSecondaryNumber(v: number, unit: string): string {
  const decimals = unit === "°" || unit === "W/m²" || unit === "–" ? 0 : 1;
  return v.toLocaleString("de-DE", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/** Local HH:MM (Europe/Berlin via the container TZ) for a Kennwert secondary tooltip. */
function hhmm(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
}

/** Local "DD.MM." (Europe/Berlin) for the "Letzter Schauer" date. */
function ddmm(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" });
}

// Reference-station latitude (Riethnordhausen) for the astronomical day length used
// by the "Sonnenstunden % des Möglichen" secondary. Day LENGTH is longitude-independent,
// so latitude alone suffices. (Could become deployment env config later.)
const STATION_LAT_DEG = 51.08183;


// Station-computed "last rain shower" series (NOT in the catalog — event values,
// not chartable). Amount + duration are numeric; begin/end are ISO `_field=="state"`.
const SHOWER_AMOUNT_ENTITY = "garten_ventus_w830_regen_letzter_schauer";
const SHOWER_DURATION_ENTITY = "garten_ventus_w830_regen_schauerdauer";
const SHOWER_BEGIN_ENTITY = "garten_ventus_w830_regen_schauerbeginn";
const SHOWER_END_ENTITY = "garten_ventus_w830_regen_schauerende";

// Station's own week/month rain accumulators (correct local boundaries) and the
// connectivity binary_sensor (on/off state). Bespoke — not in the metric catalog.
const RAIN_WEEK_ENTITY = "garten_ventus_w830_regen_woche";
const RAIN_MONTH_ENTITY = "garten_ventus_w830_regen_monat";
const CONNECTION_ENTITY = "garten_ventus_w830_verbindung";

/**
 * For every KENNWERTE def matching `pred`, map its catalog entityId → def and
 * collect the entityIds. Map insertion order = KENNWERTE filter order (so the
 * derived entityId list is identical to the inline loops it replaces); defs whose
 * key isn't in the catalog are skipped, same as before.
 */
function entityDefsFor(pred: (k: (typeof KENNWERTE)[number]) => unknown): {
  byEntity: Map<string, (typeof KENNWERTE)[number]>;
  entityIds: string[];
} {
  const byEntity = new Map<string, (typeof KENNWERTE)[number]>();
  for (const def of KENNWERTE.filter(pred)) {
    const cat = getByKey(def.key);
    if (cat) byEntity.set(cat.entityId, def);
  }
  return { byEntity, entityIds: [...byEntity.keys()] };
}

/** Anchored OR-regex (`^id$|^id$…`) for an `entity_id =~` whitelist filter. */
function whitelistRegex(ids: string[]): string {
  return ids.map((e) => `^${e}$`).join("|");
}

/**
 * Resolve the 18 Kennwerte: one `last()`-per-entity query for the "latest"
 * metrics (whitelist of catalog entityIds), a daily-max query for "Regen heute"
 * (today's accumulator), plus two today-scoped min()/max() queries that feed the
 * muted "secondary" line (today low/high or peak — spec-09 A). All run in ONE
 * `Promise.all` batch so /api/now stays fast. Returns one value per KENNWERTE.
 */
export async function resolveKennwerte(): Promise<KennwertValue[]> {
  const bucket = influxBucket();

  // Whitelist of entityIds for the "latest" metrics (resolved via catalog).
  const { entityIds } = entityDefsFor((k) => k.aggregation === "latest");

  // ONE Flux query: last() per entity over the whitelist (regex on entity_id).
  const orRegex = whitelistRegex(entityIds);
  const latestFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -6h)
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${orRegex}/)
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`;

  // "Regen heute" = today's daily-max of the rain accumulator (regen_tag).
  // TZ preamble makes today() = Europe/Berlin midnight (not UTC midnight), so
  // "Regen heute" (and the secondary min/max below) cover the correct local day.
  const rainDef = KENNWERTE.find((k) => k.aggregation === "rainToday");
  const rainCat = rainDef ? getByKey(rainDef.key) : undefined;
  const rainFlux = rainCat
    ? `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: today())
  |> filter(fn: (r) => r["entity_id"] == "${rainCat.entityId}")
  |> filter(fn: (r) => r["_field"] == "value")
  |> group(columns: ["entity_id"])
  |> max()
  |> keep(columns: ["_time", "_value"])`
    : null;

  // Secondary set: entityIds of the Kennwerte that carry a `secondary` field.
  // Two today-scoped queries (min, max) over that whitelist. group BEFORE the
  // aggregation (per entity_id) to bridge the storage-shard boundary — same as
  // rainToday; otherwise a metric split across shards yields one row per shard.
  const { entityIds: secEntityIds } = entityDefsFor((k) => k.secondary);
  const secRegex = whitelistRegex(secEntityIds);
  const secBase = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: today())
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${secRegex}/)
  |> group(columns: ["entity_id"])`;
  // min()/max() over a single grouped table keep _time → runFluxEntityRows reads
  // (entity_id, _time, _value) fine; we only use entity_id + _value.
  const secMinFlux = secEntityIds.length
    ? `${secBase}
  |> min()
  |> keep(columns: ["entity_id", "_time", "_value"])`
    : null;
  const secMaxFlux = secEntityIds.length
    ? `${secBase}
  |> max()
  |> keep(columns: ["entity_id", "_time", "_value"])`
    : null;

  // Gauge KPIs (e.g. trockenperiode): slowly/on-change-updating counters whose last
  // write can be >6h old → last() over a WIDE (-3d) window so the value is present.
  const { entityIds: gaugeEntityIds } = entityDefsFor(
    (k) => k.aggregation === "gauge",
  );
  const gaugeFlux = gaugeEntityIds.length
    ? `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -3d)
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${whitelistRegex(gaugeEntityIds)}/)
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`
    : null;

  // todayTotal KPIs (e.g. sonnenscheindauer_tag): today-scoped max() of a daily
  // accumulator = the total so far today (like rainToday). group per entity bridges
  // the shard boundary.
  const { entityIds: ttEntityIds } = entityDefsFor(
    (k) => k.aggregation === "todayTotal",
  );
  const todayTotalFlux = ttEntityIds.length
    ? `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: today())
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${whitelistRegex(ttEntityIds)}/)
  |> group(columns: ["entity_id"])
  |> max()
  |> keep(columns: ["entity_id", "_time", "_value"])`
    : null;

  // "Letzter Schauer" (bespoke): amount + duration (numeric `value`) and begin/end
  // (ISO `state`). Wide -60d window — these only update when a shower ends.
  const hasLastShower = KENNWERTE.some((k) => k.aggregation === "lastShower");
  const showerNumFlux = hasLastShower
    ? `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -60d)
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] == "${SHOWER_AMOUNT_ENTITY}" or r["entity_id"] == "${SHOWER_DURATION_ENTITY}")
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`
    : null;
  const showerStateFlux = hasLastShower
    ? `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -60d)
  |> filter(fn: (r) => r["_field"] == "state")
  |> filter(fn: (r) => r["entity_id"] == "${SHOWER_BEGIN_ENTITY}" or r["entity_id"] == "${SHOWER_END_ENTITY}")
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`
    : null;

  // Regen Woche/Monat: the station's own week/month accumulators (correct local
  // boundaries). Wide -45d window since these only update on rain.
  const hasRainPeriod = KENNWERTE.some(
    (k) => k.aggregation === "rainWeek" || k.aggregation === "rainMonth",
  );
  const rainPeriodFlux = hasRainPeriod
    ? `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -45d)
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] == "${RAIN_WEEK_ENTITY}" or r["entity_id"] == "${RAIN_MONTH_ENTITY}")
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`
    : null;

  // Station connectivity (verbindung, on/off `_field == "state"`).
  const hasConnection = KENNWERTE.some((k) => k.aggregation === "connection");
  // -30d, not -3d: `verbindung` is a state that is written only when it FLIPS.
  // Measured gap over 14 days: 164.6 h (6.9 days) — a -3d window would have left
  // the "Station Online/Offline" pill blank on a station that was happily online
  // the whole time.
  const connectionFlux = hasConnection
    ? `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -30d)
  |> filter(fn: (r) => r["_field"] == "state")
  |> filter(fn: (r) => r["entity_id"] == "${CONNECTION_ENTITY}")
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`
    : null;

  // Plausibility guard (spec-19 ③): QFE and QNH are no Kennwerte of their own, so
  // the guard reads them here. QFF, temperature and dew point it takes from the
  // `latest` set. -30d + group/last for the same reason the second stage uses it:
  // these write only on change, and a 30-day range spans storage shards.
  const qfeCat = getByKey("pressure");
  const qnhCat = getByKey("altimeter");
  const plausibilityFlux =
    hasConnection && qfeCat && qnhCat
      ? `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -30d)
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] == "${qfeCat.entityId}" or r["entity_id"] == "${qnhCat.entityId}")
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`
      : null;

  // Wind-direction steadiness (spec-10): two today-scoped scalars — the mean of
  // cos(θ) and sin(θ) over the raw directions. The resultant length
  // r = √(mc²+ms²) is the directional constancy (0 = constantly shifting,
  // 1 = constant). Over-sampling is harmless — duplicate readings scale mc/ms
  // equally, leaving r unchanged.
  const windDirCat = getByKey("wind_direction");
  const trigFlux = (fn: "cos" | "sin"): string | null =>
    windDirCat
      ? `import "math"\n${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: today())
  |> filter(fn: (r) => r["entity_id"] == "${windDirCat.entityId}" and r["_field"] == "value")
  |> map(fn: (r) => ({ r with _value: math.${fn}(x: r._value * math.pi / 180.0) }))
  |> mean()`
      : null;
  const cosFlux = trigFlux("cos");
  const sinFlux = trigFlux("sin");

  // ONE batch so /api/now is a single round of parallel queries.
  const [
    latestRows,
    rainPoints,
    secMinRows,
    secMaxRows,
    cosMean,
    sinMean,
    gaugeRows,
    todayTotalRows,
    showerNumRows,
    showerStateRows,
    rainPeriodRows,
    connectionRows,
    plausibilityRows,
  ] = await Promise.all([
    runFluxEntityRows(latestFlux),
    rainFlux ? runFluxPoints(rainFlux) : Promise.resolve([]),
    secMinFlux ? runFluxEntityRows(secMinFlux) : Promise.resolve([]),
    secMaxFlux ? runFluxEntityRows(secMaxFlux) : Promise.resolve([]),
    cosFlux ? runFluxScalar(cosFlux) : Promise.resolve(null),
    sinFlux ? runFluxScalar(sinFlux) : Promise.resolve(null),
    gaugeFlux ? runFluxEntityRows(gaugeFlux) : Promise.resolve([]),
    todayTotalFlux ? runFluxEntityRows(todayTotalFlux) : Promise.resolve([]),
    showerNumFlux ? runFluxEntityRows(showerNumFlux) : Promise.resolve([]),
    showerStateFlux
      ? runFluxEntityStateRows(showerStateFlux)
      : Promise.resolve([]),
    rainPeriodFlux ? runFluxEntityRows(rainPeriodFlux) : Promise.resolve([]),
    connectionFlux
      ? runFluxEntityStateRows(connectionFlux)
      : Promise.resolve([]),
    plausibilityFlux ? runFluxEntityRows(plausibilityFlux) : Promise.resolve([]),
  ]);

  const latestByEntity = new Map(latestRows.map((r) => [r.entityId, r]));

  // ── Second stage: recover the readings the -6h window cannot see ──────────
  //
  // Home Assistant records these entities only when the value CHANGES. A value
  // that simply stayed put therefore has no row in the last six hours, and the
  // KPI went blank although the reading is perfectly well known. Measured over
  // 14 days, EVERY station entity had at least one gap longer than six hours:
  // the rain rate 150.8 h (6.3 days), the UV index 57.1 h, humidity 28.5 h,
  // solar radiation 15.8 h — only the outdoor temperature writes continuously,
  // which is why this went unnoticed.
  //
  // Widening the window for everyone would make the common case scan a month of
  // shards to find a row that is three minutes old. So: re-query ONLY the
  // entities that came back empty, and only then. In the normal case this
  // costs nothing because `missing` is empty and no query is sent.
  const missingLatest = missingEntityIds(entityIds, latestByEntity.keys());
  if (missingLatest.length > 0) {
    // group() BEFORE last(): a 30-day range spans storage shards, and without
    // the grouping a split series yields one row per shard instead of one row.
    const latestFallbackFlux = `${TZ_PREAMBLE}from(bucket: "${bucket}")
  |> range(start: -30d)
  |> filter(fn: (r) => r["_field"] == "value")
  |> filter(fn: (r) => r["entity_id"] =~ /${whitelistRegex(missingLatest)}/)
  |> group(columns: ["entity_id"])
  |> last()
  |> keep(columns: ["entity_id", "_time", "_value"])`;
    for (const row of await runFluxEntityRows(latestFallbackFlux)) {
      latestByEntity.set(row.entityId, row);
    }
  }
  const secMinByEntity = new Map(secMinRows.map((r) => [r.entityId, r]));
  const secMaxByEntity = new Map(secMaxRows.map((r) => [r.entityId, r]));
  const gaugeByEntity = new Map(gaugeRows.map((r) => [r.entityId, r]));
  const todayTotalByEntity = new Map(todayTotalRows.map((r) => [r.entityId, r]));
  const showerNumByEntity = new Map(showerNumRows.map((r) => [r.entityId, r]));
  const showerStateByEntity = new Map(
    showerStateRows.map((r) => [r.entityId, r]),
  );
  const rainPeriodByEntity = new Map(
    rainPeriodRows.map((r) => [r.entityId, r]),
  );
  const plausibilityByEntity = new Map(
    plausibilityRows.map((r) => [r.entityId, r]),
  );
  const connectionState = connectionRows[0]?.s;
  const connectionTime = connectionRows[0]?.t ?? null;

  const rainTodayValue = rainPoints.length > 0 ? rainPoints[0].v : null;
  const rainTodayTime = rainPoints.length > 0 ? rainPoints[0].t : null;

  // Resolve the directional steadiness into a pre-formatted secondary + tooltip.
  let steadiness: string | undefined;
  let steadinessTitle: string | undefined;
  if (cosMean != null && sinMean != null) {
    const r = Math.min(1, Math.sqrt(cosMean * cosMean + sinMean * sinMean));
    const pct = Math.round(r * 100);
    const label =
      r >= 0.85
        ? "sehr stetig"
        : r >= 0.65
          ? "überwiegend stetig"
          : r >= 0.4
            ? "wechselhaft"
            : "stark wechselnd";
    steadiness = `${pct} % · ${label}`;
    steadinessTitle =
      "Richtungs-Stetigkeit heute (0 % = ständig drehend, 100 % = konstante Richtung)";
  }

  // Build the muted secondary string for a def (today low/high or peak), or
  // undefined when the needed value(s) are missing — the main value still shows.
  function buildSecondary(
    def: (typeof KENNWERTE)[number],
    entityId: string,
    unit: string,
  ): { text: string; title?: string } | undefined {
    if (!def.secondary) return undefined;
    if (def.secondary === "steadiness") {
      return steadiness ? { text: steadiness, title: steadinessTitle } : undefined;
    }
    // Append the unit — the secondary reads clearer with it (e.g. "↑ 6,1 km/h").
    // "–" (UV) means no unit.
    const u = unit && unit !== "–" ? ` ${unit}` : "";
    const max = secMaxByEntity.get(entityId);
    if (def.secondary === "todayMax") {
      if (max == null) return undefined;
      return {
        text: `↑ ${formatSecondaryNumber(max.v, unit)}${u}`,
        title: `Maximum um ${hhmm(max.t)} Uhr`,
      };
    }
    // todayMinMax
    const min = secMinByEntity.get(entityId);
    if (min == null || max == null) return undefined;
    return {
      text: `↓ ${formatSecondaryNumber(min.v, unit)} ↑ ${formatSecondaryNumber(max.v, unit)}${u}`,
      title: `Tief um ${hhmm(min.t)} Uhr · Hoch um ${hhmm(max.t)} Uhr`,
    };
  }

  // Astronomical day length for today (for the "Sonnenstunden % des Möglichen"
  // secondary). Container TZ is Europe/Berlin, so new Date() is the local day.
  const dayLengthH = dayLengthHours(STATION_LAT_DEG, new Date());

  // Assemble in KENNWERTE order.
  return KENNWERTE.map((def): KennwertValue => {
    const cat = getByKey(def.key);
    const unit = cat?.unit ?? "";

    if (def.aggregation === "rainToday") {
      return {
        key: def.key,
        label: def.label,
        unit,
        value: rainTodayValue,
        t: rainTodayTime,
      };
    }

    if (def.aggregation === "gauge") {
      const g = cat ? gaugeByEntity.get(cat.entityId) : undefined;
      return { key: def.key, label: def.label, unit, value: g?.v ?? null, t: g?.t ?? null };
    }

    if (def.aggregation === "todayTotal") {
      const tt = cat ? todayTotalByEntity.get(cat.entityId) : undefined;
      const value = tt?.v ?? null;
      let secondary: string | undefined;
      let secondaryTitle: string | undefined;
      if (def.secondary === "sunshinePct" && value != null && dayLengthH > 0) {
        const pct = Math.min(100, Math.round((value / dayLengthH) * 100));
        secondary = `${pct} % des Möglichen`;
        secondaryTitle = `Tageslänge heute ≈ ${dayLengthH.toLocaleString("de-DE", {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        })} h`;
      }
      return {
        key: def.key,
        label: def.label,
        unit,
        value,
        t: tt?.t ?? null,
        ...(secondary ? { secondary } : {}),
        ...(secondaryTitle ? { secondaryTitle } : {}),
      };
    }

    if (def.aggregation === "lastShower") {
      const amount = showerNumByEntity.get(SHOWER_AMOUNT_ENTITY);
      const durMin = showerNumByEntity.get(SHOWER_DURATION_ENTITY)?.v;
      const begin = showerStateByEntity.get(SHOWER_BEGIN_ENTITY)?.s;
      const end = showerStateByEntity.get(SHOWER_END_ENTITY)?.s;
      // Secondary: the shower window "05.07. 15:40–21:55"; duration in the tooltip.
      // A momentary shower (begin == end) shows a single time, not "19:15–19:15".
      let secondary: string | undefined;
      if (begin && end) {
        const sameDay = ddmm(begin) === ddmm(end);
        if (sameDay && hhmm(begin) === hhmm(end)) {
          secondary = `${ddmm(begin)} ${hhmm(begin)}`;
        } else if (sameDay) {
          secondary = `${ddmm(begin)} ${hhmm(begin)}–${hhmm(end)}`;
        } else {
          secondary = `${ddmm(begin)} ${hhmm(begin)} – ${ddmm(end)} ${hhmm(end)}`;
        }
      }
      const durationTitle =
        durMin != null
          ? `Dauer ${(Math.round((durMin / 60) * 10) / 10).toLocaleString("de-DE", {
              minimumFractionDigits: 1,
              maximumFractionDigits: 1,
            })} h`
          : undefined;
      return {
        key: def.key,
        label: def.label,
        unit: "mm",
        value: amount?.v ?? null,
        t: amount?.t ?? null,
        ...(secondary ? { secondary } : {}),
        ...(durationTitle ? { secondaryTitle: durationTitle } : {}),
      };
    }

    if (def.aggregation === "rainWeek") {
      const r = rainPeriodByEntity.get(RAIN_WEEK_ENTITY);
      return { key: def.key, label: def.label, unit: "mm", value: r?.v ?? null, t: r?.t ?? null };
    }

    if (def.aggregation === "rainMonth") {
      const r = rainPeriodByEntity.get(RAIN_MONTH_ENTITY);
      return { key: def.key, label: def.label, unit: "mm", value: r?.v ?? null, t: r?.t ?? null };
    }

    if (def.aggregation === "connection") {
      // Two statements about the same thing: is the station reachable, and is
      // what it reports possible. The guard reads its inputs through the
      // catalog, not through a second hardcoded list of entity ids — so a
      // renamed entity breaks in ONE place.
      const liveOf = (key: string) => {
        const c = getByKey(key);
        return c ? (latestByEntity.get(c.entityId) ?? null) : null;
      };
      const cell = stationCell(
        connectionState,
        evaluatePlausibility({
          elevationM: stationMeta().elevationM,
          qfe: qfeCat
            ? (plausibilityByEntity.get(qfeCat.entityId)?.v ?? null)
            : null,
          qnh: qnhCat
            ? (plausibilityByEntity.get(qnhCat.entityId)?.v ?? null)
            : null,
          qff: liveOf("barometer")?.v ?? null,
          temperature: liveOf("outdoor_temperature")?.v ?? null,
        }),
      );
      return {
        key: def.key,
        label: def.label,
        unit: "",
        value: null,
        t: connectionTime,
        ...cell,
      };
    }

    const row = cat ? latestByEntity.get(cat.entityId) : undefined;
    const value = row?.v ?? null;
    const sec = cat ? buildSecondary(def, cat.entityId, unit) : undefined;
    return {
      key: def.key,
      label: def.label,
      unit,
      value,
      t: row?.t ?? null,
      ...(def.compass && value != null
        ? { compass: degreesToCompass(value) }
        : {}),
      ...(sec ? { secondary: sec.text } : {}),
      ...(sec?.title ? { secondaryTitle: sec.title } : {}),
    };
  });
}
