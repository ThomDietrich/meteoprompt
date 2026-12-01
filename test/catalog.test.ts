import { describe, expect, it } from "vitest";

import { degreesToCompass, getByKey } from "@/lib/catalog";
import { KENNWERTE } from "@/lib/kennwerte";

describe("degreesToCompass", () => {
  it("maps the cardinal/ordinal degrees to German abbreviations", () => {
    expect(degreesToCompass(0)).toBe("N");
    expect(degreesToCompass(45)).toBe("NO");
    expect(degreesToCompass(90)).toBe("O");
    expect(degreesToCompass(180)).toBe("S");
    expect(degreesToCompass(270)).toBe("W");
  });

  it("normalises out-of-range and wrap-around degrees", () => {
    expect(degreesToCompass(350)).toBe("N"); // 350 rounds up into the N sector
    expect(degreesToCompass(-90)).toBe("W"); // -90 → 270
    expect(degreesToCompass(360)).toBe("N"); // 360 → 0
  });
});

describe("getByKey", () => {
  it("resolves a catalog key to its station entityId", () => {
    expect(getByKey("outdoor_temperature")?.entityId).toBe(
      "garten_ventus_w830_aussentemperatur",
    );
  });

  it("returns undefined for an unknown key", () => {
    expect(getByKey("nope")).toBeUndefined();
  });
});

// ── Pressure: tile reads QFF, not QFE (spec-19 ④) ────────────────────

describe("Luftdruck (QFE / QFF / QNH)", () => {
  it("pins each pressure key to its own reduction", () => {
    expect(getByKey("pressure")?.entityId).toBe(
      "garten_ventus_w830_luftdruck_absolut_qfe",
    );
    expect(getByKey("barometer")?.entityId).toBe(
      "garten_ventus_w830_luftdruck_meereshohe_qff",
    );
    expect(getByKey("altimeter")?.entityId).toBe(
      "garten_ventus_w830_luftdruck_altimeter_qnh",
    );
  });

  it("the Kennwert labelled \"Luftdruck\" is the sea-level value", () => {
    const tile = KENNWERTE.find((k) => k.label === "Luftdruck");
    expect(tile).toBeDefined();
    // QFE sits ~20 hPa lower at 156 m and compares with no other station, so
    // the bare label "Luftdruck" must resolve to QFF — the same series the
    // "Luftdruck (24h)" chart and the public endpoints publish.
    expect(tile?.key).toBe("barometer");
    expect(getByKey(tile!.key)?.entityId).toBe(
      "garten_ventus_w830_luftdruck_meereshohe_qff",
    );
  });
});

// ── Mengen: Intervallwert gegen Tagesakkumulator (spec-19 ②) ───────────

describe("Mengen-Serien", () => {
  it("windweg wird roh summiert — Intervallwert, kein Zähler", () => {
    const run = getByKey("wind_run");
    expect(run?.entityId).toBe("garten_ventus_w830_windweg");
    expect(run?.defaultAggregation).toBe("sum");
    // rainCounter würde difference(nonNegative) davorsetzen — falsch für eine
    // Reihe, die den Weg eines Intervalls schon fertig enthält.
    expect(run?.rainCounter).toBeUndefined();
    // "(Tag)" würde einen Tageswert behaupten; der Zeitraum kommt aus dem Fenster.
    expect(run?.labelDe).toBe("Windweg");
  });

  it("die echten Tagesakkumulatoren behalten ihr Zähler-Flag", () => {
    for (const key of ["rainfall", "sunshine_duration", "evapotranspiration"]) {
      const cat = getByKey(key);
      expect(cat?.defaultAggregation, key).toBe("sum");
      expect(cat?.rainCounter, key).toBe(true);
      expect(cat?.entityId, key).toMatch(/_tag$/);
    }
  });
});
