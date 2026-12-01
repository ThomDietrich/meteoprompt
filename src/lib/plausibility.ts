/**
 * Plausibility guard for the pressure trio (spec-19 ③).
 *
 * Why this exists: the station published a QFF that was ~10 hPa too low for
 * months, and the offset behind it jumped three times in September 2026
 * (12.40 → 11.40 → 10.00) without anything noticing. Nothing in the stack
 * cross-checked one reading against another — every value was simply believed.
 *
 * What it does: the three pressure readings are not three measurements, they are
 * ONE measurement (the station pressure QFE) plus two reductions with known
 * formulas. So two of them can be recomputed from the third and compared. Both
 * come from the same five-minute archive record — their timestamps sit
 * milliseconds apart — so the comparison is always between simultaneous values.
 *
 * WHAT IS DELIBERATELY NOT CHECKED, each dropped after measuring it:
 *
 *  - **Windweg gegen Mittelwind.** The ratio `Windweg / (Mittelwind · 24 h)` ran
 *    0.30–0.97 across ten days (the anemometer's stall threshold on calm days,
 *    plus Home Assistant's suppression of unchanged readings biasing the mean
 *    upwards). A wind unit error by the factor 3.6 would land at 0.08–0.27 —
 *    the two bands nearly touch, so the guard would cry wolf on calm days.
 *  - **Böe ≥ Wind.** Over 14 days the gust came out 1.93 km/h BELOW the
 *    five-minute maximum of the mean wind at least once: the two series are
 *    reported independently, so matched windows do not hold simultaneous values.
 *  - **Taupunkt ≤ Temperatur.** Physically sound (measured closest approach over
 *    14 days: 0.167 K below the air temperature) but not usable here: the dew
 *    point is written only when it CHANGES, so the newest dew point and the
 *    newest temperature can be hours apart. On a clear night the temperature
 *    falls several K in that gap and a frozen dew point would look impossible.
 *    A tolerance wide enough to survive that would catch nothing.
 *
 * Pure and environment-free (no `server-only`, no DB, no clock) so the whole
 * guard is covered by the unit-test gate; only reading the inputs needs the DB.
 *
 * Nothing here is published or stored — the computed expectations exist solely
 * to be compared against the station's own values.
 *
 * The verdict does not get a Kennwert cell of its own: it is folded into the
 * "Station" cell by `stationCell()` below. Reachability and trustworthiness are
 * two statements about the same thing and are read together anyway — and a
 * nineteenth cell left a single tile alone on a fourth row (19 is prime, so no
 * column count in the grid divides it).
 */

/** hPa. Deviation of QFF from its expectation that still counts as fine.
 *
 * WeeWX reduces with the temperature of TWELVE HOURS AGO, we compare against
 * the current one, and `d(Δ)/dT ≈ Δ/T ≈ 0.073 hPa/K` at this altitude — a 15 K
 * diurnal swing therefore moves the expectation by ~1.1 hPa all by itself.
 * Measured at steady temperature (30.11.2026, 21:30–00:00 UTC, six half-hourly
 * samples) the agreement was −0.014 … +0.022 hPa, so this is not about the
 * formula's accuracy; the tolerance only absorbs that 12-hour offset. The error
 * it is meant to catch was −10.4 hPa, nearly seven times this. */
export const QFF_TOLERANCE_HPA = 1.5;

/** hPa. Deviation of QNH from its expectation that still counts as fine.
 *
 * The standard atmosphere carries no temperature term, so there is nothing to
 * absorb: measured agreement was +0.020 … +0.037 hPa across 29.11. and 30.11.
 * 2026 (the small positive bias is WeeWX's own rounding of the altitude). */
export const QNH_TOLERANCE_HPA = 0.5;

/** The live readings the guard compares. Any of them may be missing. */
export interface PlausibilityInput {
  /** Station elevation in metres (STATION_ELEVATION_M). Null → no check can
   *  run; the guard says so instead of assuming a height. */
  elevationM: number | null;
  /** QFE — station pressure, hPa. The one real measurement of the three. */
  qfe: number | null;
  /** QFF — reduced to sea level with the ACTUAL temperature, hPa. */
  qff: number | null;
  /** QNH — reduced via the standard atmosphere, hPa. */
  qnh: number | null;
  /** Air temperature, °C — the term QFF's reduction depends on. */
  temperature: number | null;
}

/** One check's outcome. `ok: null` = not decidable (an input was missing). */
export interface PlausibilityCheck {
  id: "qff" | "qnh";
  /** Short German label for the compact line, e.g. "QFF". */
  label: string;
  ok: boolean | null;
  /** Signed deviation from the expectation, in hPa. Null when not decidable. */
  deviation: number | null;
  tolerance: number;
  /** One German sentence for the tooltip — always set, including when skipped. */
  detail: string;
}

/** What the Kennwert cell renders. */
export interface PlausibilityVerdict {
  /** true = every decidable check passed · false = at least one failed ·
   *  null = nothing was decidable. */
  ok: boolean | null;
  /** Status text shown instead of a number ("Plausibel", "1 Befund", "—"). */
  text: string;
  /** Compact second line. */
  secondary: string;
  /** Tooltip: one line per check. */
  secondaryTitle: string;
  checks: PlausibilityCheck[];
}

/**
 * QFF: reduce the station pressure to sea level with the ACTUAL temperature —
 * `p0 = p · exp(h / (29.263 · T))`, h in metres, T in Kelvin. This is WeeWX's
 * own `sealevel_pressure` formula (US Weather Bureau), which is what the station
 * computes since `barometer = software`.
 */
export function expectedQff(
  qfeHpa: number,
  elevationM: number,
  temperatureC: number,
): number {
  return qfeHpa * Math.exp(elevationM / (29.263 * (temperatureC + 273.15)));
}

/**
 * QNH: reduce via the ICAO standard atmosphere — 15 °C at sea level, 6.5 K/km
 * lapse rate. `p0 = p / (1 − 0.0065·h / 288.15)^5.2559`. No temperature term,
 * which is exactly why QNH stayed correct while QFF was wrong: it depends on
 * nothing but the station pressure and the altitude.
 */
export function expectedQnh(qfeHpa: number, elevationM: number): number {
  return qfeHpa / Math.pow(1 - (0.0065 * elevationM) / 288.15, 5.2559);
}

/** German number with a decimal comma and an explicit sign (0 → "+0,00"). */
function signed(v: number, decimals: number): string {
  return v.toLocaleString("de-DE", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
    signDisplay: "always",
  });
}

/** German number with a decimal comma, no forced sign. */
function plain(v: number, decimals: number): string {
  return v.toLocaleString("de-DE", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/** Build one decided check. */
function decide(
  id: PlausibilityCheck["id"],
  deviation: number,
  tolerance: number,
  what: string,
): PlausibilityCheck {
  const ok = Math.abs(deviation) <= tolerance;
  return {
    id,
    label: id.toUpperCase(),
    ok,
    deviation,
    tolerance,
    detail: `${what}: ${signed(deviation, 2)} hPa (Toleranz ±${plain(
      tolerance,
      2,
    )}) — ${ok ? "in Ordnung" : "auffällig"}`,
  };
}

/** Build one skipped check. */
function skip(
  id: PlausibilityCheck["id"],
  tolerance: number,
  reason: string,
): PlausibilityCheck {
  return {
    id,
    label: id.toUpperCase(),
    ok: null,
    deviation: null,
    tolerance,
    detail: `${id.toUpperCase()}: nicht prüfbar — ${reason}`,
  };
}

/**
 * Run the guard. Never throws and never invents a value: a missing input makes
 * its check `null` (reported as "nicht prüfbar"), not a pass and not a failure.
 */
export function evaluatePlausibility(
  input: PlausibilityInput,
): PlausibilityVerdict {
  const { elevationM, qfe, qff, qnh, temperature } = input;
  const checks: PlausibilityCheck[] = [];

  // ── 1) QFF against QFE + altitude + temperature ──────────────────────────
  if (elevationM == null) {
    checks.push(skip("qff", QFF_TOLERANCE_HPA, "Stationshöhe nicht gesetzt"));
  } else if (qfe == null || qff == null || temperature == null) {
    checks.push(skip("qff", QFF_TOLERANCE_HPA, "Messwert fehlt"));
  } else {
    checks.push(
      decide(
        "qff",
        qff - expectedQff(qfe, elevationM, temperature),
        QFF_TOLERANCE_HPA,
        `QFF gegen QFE + ${plain(elevationM, 0)} m + Temperatur`,
      ),
    );
  }

  // ── 2) QNH against QFE + altitude (standard atmosphere) ──────────────────
  if (elevationM == null) {
    checks.push(skip("qnh", QNH_TOLERANCE_HPA, "Stationshöhe nicht gesetzt"));
  } else if (qfe == null || qnh == null) {
    checks.push(skip("qnh", QNH_TOLERANCE_HPA, "Messwert fehlt"));
  } else {
    checks.push(
      decide(
        "qnh",
        qnh - expectedQnh(qfe, elevationM),
        QNH_TOLERANCE_HPA,
        `QNH gegen QFE + ${plain(elevationM, 0)} m (Normatmosphäre)`,
      ),
    );
  }

  const decided = checks.filter((c) => c.ok != null);
  const failed = checks.filter((c) => c.ok === false);
  const secondaryTitle = checks.map((c) => c.detail).join("\n");

  if (decided.length === 0) {
    return {
      ok: null,
      text: "—",
      secondary: "nicht prüfbar",
      secondaryTitle,
      checks,
    };
  }

  if (failed.length > 0) {
    return {
      ok: false,
      text: failed.length === 1 ? "1 Befund" : `${failed.length} Befunde`,
      secondary: failed
        .map(
          (c) =>
            `${c.label} ${signed(c.deviation as number, 1)} hPa (max. ±${plain(
              c.tolerance,
              1,
            )})`,
        )
        .join(" · "),
      secondaryTitle,
      checks,
    };
  }

  return {
    ok: true,
    text: "Plausibel",
    secondary: decided
      .map((c) => `${c.label} ${signed(c.deviation as number, 2)}`)
      .join(" · ") + " hPa",
    secondaryTitle,
    checks,
  };
}

// ── The "Station" cell: reachability + the verdict, in one place ──────────

/** What the "Station" Kennwert cell shows (a subset of `KennwertValue`). */
export interface StationCell {
  /** Replaces the numeric value, e.g. "Online" or "Online · 1 Befund". */
  text: string;
  /** Health flag — green when true, red when false, neutral when absent. */
  ok?: boolean;
  /** Muted second line; absent when there is nothing to say. */
  secondary?: string;
  /** Tooltip for the second line. */
  secondaryTitle?: string;
}

/**
 * Fold the guard's verdict into the station status.
 *
 * The rules, and why:
 * - **Unknown** (no `verbindung` row at all) → "—", no health colour. We do not
 *   know whether the station is up, so we claim nothing about its readings.
 * - **Offline** → "Offline", red, and NO second line. Whatever the guard computed
 *   came from readings of unknown age; presenting it beside "Offline" would
 *   suggest a current check that did not happen.
 * - **Online, verdict fails** → "Online · 1 Befund", red. The text carries the
 *   finding rather than the colour alone: a red "Online" on its own would read
 *   as a contradiction.
 * - **Online, verdict passes or is undecidable** → "Online", green, with the
 *   deviations (or "nicht prüfbar") underneath. An undecidable guard does not
 *   make the station unhealthy — it makes the guard silent.
 *
 * @param connectionState the raw `verbindung` state ("on"/"off"), or null/undefined
 */
export function stationCell(
  connectionState: string | null | undefined,
  verdict: PlausibilityVerdict,
): StationCell {
  if (connectionState == null) return { text: "—" };
  if (connectionState !== "on") return { text: "Offline", ok: false };

  const failed = verdict.ok === false;
  return {
    text: failed ? `Online · ${verdict.text}` : "Online",
    ok: !failed,
    secondary: verdict.secondary,
    secondaryTitle: verdict.secondaryTitle,
  };
}
