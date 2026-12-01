import { describe, expect, it } from "vitest";

import {
  evaluatePlausibility,
  stationCell,
  expectedQff,
  expectedQnh,
  QFF_TOLERANCE_HPA,
  QNH_TOLERANCE_HPA,
} from "@/lib/plausibility";

/**
 * spec-19 ③ — der Querprüfungs-Wächter.
 *
 * Beide Fixtures sind echte Messsätze aus der InfluxDB der Station, mit ihrer
 * tatsächlichen Höhe von 156 m:
 *
 *   NACH der Korrektur (30.11.2026, 23:00 UTC)
 *     QFE 1014,9005 · QFF 1034,8803 · QNH 1033,9001 · T +0,22 °C
 *   VOR der Korrektur (29.11.2026, 08:00 UTC) — `barometer = prefer_hardware`,
 *   WeeWX reichte den falschen Relativdruck der Konsole durch
 *     QFE 1013,3125 · QFF 1023,3126 · QNH 1032,2879 · T −5,25 °C
 *
 * Der zweite Satz ist der Fehler, der monatelang unbemerkt mitlief: QFF liegt
 * 10,4 hPa unter seiner Erwartung, während QNH auf 0,03 hPa stimmt.
 */

const H = 156;

const GUT = {
  elevationM: H,
  qfe: 1014.9005311973144,
  qff: 1034.8802934476241,
  qnh: 1033.9001102451814,
  temperature: 0.2222222222222221,
};

const QFF_KAPUTT = {
  elevationM: H,
  qfe: 1013.3124726572534,
  qff: 1023.3125556434522,
  qnh: 1032.287948263045,
  temperature: -5.25,
};

describe("expectedQff / expectedQnh", () => {
  it("reproduces what the station itself computes, to 0.03 hPa", () => {
    // Beide Formeln sind die, die WeeWX verwendet — diese Übereinstimmung ist
    // der Beleg dafür, dass hier nichts geschätzt wird.
    expect(expectedQff(GUT.qfe, H, GUT.temperature)).toBeCloseTo(1034.8861, 3);
    expect(expectedQnh(GUT.qfe, H)).toBeCloseTo(1033.88, 3);
    expect(GUT.qff - expectedQff(GUT.qfe, H, GUT.temperature)).toBeCloseTo(
      -0.0058,
      3,
    );
    expect(GUT.qnh - expectedQnh(GUT.qfe, H)).toBeCloseTo(0.0201, 3);
  });

  it("QFF depends on the temperature, QNH does not", () => {
    // Genau deshalb blieb QNH richtig, während QFF falsch war.
    const kalt = expectedQff(1000, H, -15);
    const warm = expectedQff(1000, H, 30);
    expect(kalt).toBeGreaterThan(warm); // kalte Luft ist schwerer → mehr Reduktion
    expect(kalt - warm).toBeGreaterThan(3);
    expect(kalt - warm).toBeLessThan(3.3);
  });

  it("at sea level nothing is reduced", () => {
    expect(expectedQff(1013.25, 0, 15)).toBeCloseTo(1013.25, 10);
    expect(expectedQnh(1013.25, 0)).toBeCloseTo(1013.25, 10);
  });
});

describe("evaluatePlausibility — der gute Fall", () => {
  const v = evaluatePlausibility(GUT);

  it("passes both checks", () => {
    expect(v.ok).toBe(true);
    expect(v.text).toBe("Plausibel");
    expect(v.checks.map((c) => c.ok)).toEqual([true, true]);
  });

  it("names both deviations in the second line", () => {
    expect(v.secondary).toContain("QFF");
    expect(v.secondary).toContain("QNH");
    expect(v.secondary).toContain("hPa");
    // Deutsches Dezimalkomma, Vorzeichen immer sichtbar.
    expect(v.secondary).toMatch(/\+0,02/);
  });

  it("gives one tooltip line per check", () => {
    expect(v.secondaryTitle.split("\n")).toHaveLength(2);
    expect(v.secondaryTitle).toContain("156 m");
    expect(v.secondaryTitle).toContain("Normatmosphäre");
    expect(v.secondaryTitle).toContain("in Ordnung");
    expect(v.secondaryTitle).not.toContain("auffällig");
  });
});

describe("evaluatePlausibility — der Fehler, der monatelang mitlief", () => {
  const v = evaluatePlausibility(QFF_KAPUTT);

  it("catches the ~10 hPa QFF offset", () => {
    expect(v.ok).toBe(false);
    expect(v.text).toBe("1 Befund");
    const qff = v.checks.find((c) => c.id === "qff");
    expect(qff?.ok).toBe(false);
    expect(qff?.deviation).toBeCloseTo(-10.3659, 3);
    // Fast das Siebenfache der Toleranz — der Wächter hätte nicht knapp,
    // sondern eindeutig angeschlagen.
    expect(Math.abs(qff!.deviation!)).toBeGreaterThan(6 * QFF_TOLERANCE_HPA);
  });

  it("leaves QNH alone — it was never wrong", () => {
    const qnh = v.checks.find((c) => c.id === "qnh");
    expect(qnh?.ok).toBe(true);
    expect(qnh?.deviation).toBeCloseTo(0.0257, 3);
  });

  it("puts the offending value and its limit on the second line", () => {
    expect(v.secondary).toContain("QFF");
    expect(v.secondary).toMatch(/10,4 hPa/);
    expect(v.secondary).toContain("1,5");
    expect(v.secondary).not.toContain("QNH");
  });
});

describe("evaluatePlausibility — Grenzfälle", () => {
  it("does not fire just inside the tolerance, and does just outside", () => {
    const basis = expectedQff(GUT.qfe, H, GUT.temperature);
    const innen = evaluatePlausibility({
      ...GUT,
      qff: basis + QFF_TOLERANCE_HPA - 0.001,
    });
    const aussen = evaluatePlausibility({
      ...GUT,
      qff: basis + QFF_TOLERANCE_HPA + 0.001,
    });
    expect(innen.checks.find((c) => c.id === "qff")?.ok).toBe(true);
    expect(aussen.checks.find((c) => c.id === "qff")?.ok).toBe(false);
  });

  it("counts both findings", () => {
    const v = evaluatePlausibility({
      ...QFF_KAPUTT,
      qnh: QFF_KAPUTT.qnh + 5 * QNH_TOLERANCE_HPA,
    });
    expect(v.ok).toBe(false);
    expect(v.text).toBe("2 Befunde");
    expect(v.secondary).toContain("QFF");
    expect(v.secondary).toContain("QNH");
  });

  it("decides nothing when the station height is unset", () => {
    // Ohne Höhe wird nichts angenommen — die Prüfung entfällt, sie schlägt
    // weder an noch gilt sie als bestanden.
    const v = evaluatePlausibility({ ...GUT, elevationM: null });
    expect(v.ok).toBeNull();
    expect(v.text).toBe("—");
    expect(v.secondary).toBe("nicht prüfbar");
    expect(v.secondaryTitle).toContain("Stationshöhe nicht gesetzt");
    expect(v.checks.every((c) => c.ok === null)).toBe(true);
  });

  it("a missing single reading only disables its own check", () => {
    const ohneQnh = evaluatePlausibility({ ...GUT, qnh: null });
    expect(ohneQnh.checks.find((c) => c.id === "qnh")?.ok).toBeNull();
    expect(ohneQnh.checks.find((c) => c.id === "qff")?.ok).toBe(true);
    expect(ohneQnh.ok).toBe(true);
    expect(ohneQnh.secondary).not.toContain("QNH");

    // Ohne Temperatur fällt nur die QFF-Prüfung weg; QNH braucht sie nicht.
    const ohneTemp = evaluatePlausibility({ ...GUT, temperature: null });
    expect(ohneTemp.checks.find((c) => c.id === "qff")?.ok).toBeNull();
    expect(ohneTemp.checks.find((c) => c.id === "qnh")?.ok).toBe(true);
    expect(ohneTemp.ok).toBe(true);
  });

  it("a wrong station height shows up in the QFF check", () => {
    // 100 m zu hoch angesetzt → die Erwartung liegt rund 12 hPa daneben.
    const v = evaluatePlausibility({ ...GUT, elevationM: H + 100 });
    expect(v.ok).toBe(false);
    expect(v.checks.find((c) => c.id === "qff")?.ok).toBe(false);
    expect(v.checks.find((c) => c.id === "qnh")?.ok).toBe(false);
  });
});

// ── Die Faltung in die Station-Zelle ───────────────────────────────

describe("stationCell", () => {
  const gut = evaluatePlausibility(GUT);
  const kaputt = evaluatePlausibility(QFF_KAPUTT);

  it("online und plausibel: grün, beide Abweichungen darunter", () => {
    const c = stationCell("on", gut);
    expect(c.text).toBe("Online");
    expect(c.ok).toBe(true);
    expect(c.secondary).toContain("QFF");
    expect(c.secondary).toContain("QNH");
    expect(c.secondaryTitle?.split("\n")).toHaveLength(2);
  });

  it("online mit Befund: der TEXT trägt ihn, nicht nur die Farbe", () => {
    // Ein rotes „Online“ allein läse sich als Widerspruch.
    const c = stationCell("on", kaputt);
    expect(c.text).toBe("Online · 1 Befund");
    expect(c.ok).toBe(false);
    expect(c.secondary).toMatch(/10,4 hPa/);
  });

  it("offline: keine zweite Zeile — geprüft wurde nichts Aktuelles", () => {
    const c = stationCell("off", gut);
    expect(c.text).toBe("Offline");
    expect(c.ok).toBe(false);
    expect(c.secondary).toBeUndefined();
    expect(c.secondaryTitle).toBeUndefined();
  });

  it("unbekannt: gar keine Aussage, auch keine Farbe", () => {
    for (const state of [null, undefined]) {
      const c = stationCell(state, gut);
      expect(c.text).toBe("—");
      expect(c.ok).toBeUndefined();
      expect(c.secondary).toBeUndefined();
    }
  });

  it("ein unentscheidbarer Wächter macht die Station nicht krank", () => {
    const c = stationCell(
      "on",
      evaluatePlausibility({ ...GUT, elevationM: null }),
    );
    expect(c.text).toBe("Online");
    expect(c.ok).toBe(true);
    expect(c.secondary).toBe("nicht prüfbar");
  });
});
