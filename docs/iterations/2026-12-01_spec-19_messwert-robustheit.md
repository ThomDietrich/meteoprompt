# Iteration spec-19 — Messwert-Robustheit: Schreiblücken, Druckbezug, Windeinheit

> **Status:** aktiv — 2026-12-01 (⓪ ① ④ umgesetzt · ② ③ offen · ⑤ ⑥ dokumentiert)
>
> Anlass: die Arbeit an [spec-18](./2026-11-30_spec-18_oeffentliche-datenendpunkte.md).
> Beim Prüfen der öffentlichen Endpunkte fielen sieben Befunde auf, die **nicht** die
> Endpunkte betrafen, sondern das Dashboard und die Station. Jeder ist unten mit dem
> Beleg notiert, der ihn ausgelöst hat.

---

## ⓪ Der Wind ist km/h, nicht m/s — und das Label war immer richtig ✅

**Status:** umgesetzt, Commit `b3b190d`.

Dies war ursprünglich Befund ⑦ („das Einheiten-Label `km/h` ist falsch, die Werte sind
m/s"). Die Prüfung hat ihn **umgedreht**: die Werte *sind* km/h, der Katalog war falsch
(`unit: "m/s"`, gesetzt von spec-12 am 06.07.2026 — ein reines Umbenennen, es hat nie
jemand umgerechnet).

**Drei unabhängige Belege:**

1. **Quantisierung.** Die Rohwerte sind exakte Vielfache von `0.1609344` — das ist
   0,1 mph in km/h. In m/s wäre der Schritt 0,0894; so liegt nichts in der Datenbank.
   Die Temperatur trägt dieselbe US-Signatur (Minimum −9,2777… °C = genau 15,3 °F).
2. **Windweg gegen Mittelwind.** 29.11.2026: Mittelwind 0,621, Windweg 9,83 km/Tag.
   Als km/h erwartet man 0,621 × 24 = 14,9 km (die Differenz ist die Anlaufschwelle des
   Schalensterns an einem fast windstillen Tag). Als m/s wären 53,7 km nötig — Faktor 5,5
   daneben.
3. **Kein Sprung in der Historie.** Die Tagesmittel laufen von Mai bis Juli 2026
   durchgehend bei 1,5–5,4. Die *Quantisierung* änderte sich im Juli 2026 (vorher glatte
   Zehntel, danach das mph-Raster), die *Größenordnung* nicht. Also ist die gesamte
   Historie km/h — **eine InfluxDB-Migration ist nicht nötig**, und das `_measurement`
   bleibt unangetastet.

**Folge:** Katalog, Windrose (`SPEED_BINS` 7/18/29/50 km/h), Gauge-Skala (0–110) und
`realtime.txt` korrigiert. Letzteres hatte den Wind mit 3,6 multipliziert und damit
3,6-fach zu hoch veröffentlicht. Die „60,5 m/s"-Ausreißer-Notiz in
[`docs/data-quality-influxdb.md`](../data-quality-influxdb.md) ist damit gegenstandslos:
60,5 km/h ist eine gewöhnliche Böe.

## ① Das `-6h`-Fenster bei Momentanwerten ✅

**Status:** umgesetzt (dieser Commit).

**Befund.** Home Assistant schreibt diese Entities **nur bei Wertänderung**. Ein Wert,
der einfach stehen bleibt, hat im `-6h`-Fenster der Kennwert-Abfrage (`src/lib/flux.ts`,
`latestFlux`) keine Zeile — die Kachel zeigte „—", obwohl der Wert bekannt ist.

Über 14 Tage gemessen hatte **jede** Stations-Entity mindestens eine Lücke über sechs
Stunden:

| Entity | größte Schreiblücke in 14 Tagen |
|---|---|
| `regenrate` / Regen-Entities | 150,8 h (6,3 Tage) |
| `sonnenscheindauer` | 103,8 h |
| `uv_index` | 57,1 h |
| `luftfeuchte` | 28,5 h |
| `sonnenstrahlung` | 15,8 h |
| Wind (Geschwindigkeit, Böe) | 6,6–6,7 h |
| `aussentemperatur` | **keine** |

Die Temperatur ist die einzige, die lückenlos schreibt — deshalb ist es nie aufgefallen.
`verbindung` (der Online-Status) hatte eine Lücke von 164,6 h und sprengte damit sein
`-3d`-Fenster.

**Maßnahme.** Zweistufiger Abruf statt eines breiteren Fensters: Stufe 1 bleibt `-6h`
(der Normalfall, drei Minuten alte Zeile, ein Shard). Kam eine Entity leer zurück, fragt
Stufe 2 **genau diese** über `-30d` nach — `group(columns: ["entity_id"])` vor `last()`,
sonst liefert eine über Shards verteilte Reihe eine Zeile pro Shard. Im Normalfall ist
die Liste leer und es wird keine zweite Abfrage gesendet. Die Auswahl steckt in der
reinen Funktion `missingEntityIds()` (`src/lib/flux-helpers.ts`), damit sie testbar ist.
`connectionFlux` von `-3d` auf `-30d`.

**Beleg.** Das Fenster lokal temporär auf `-1m` verengt, gegen die laufende InfluxDB:

| Lauf | Kennwerte mit Wert | leer |
|---|---|---|
| `-1m` **ohne** Zweitstufe | 11 von 18 | Temperatur, Taupunkt, Luftfeuchte, Regenrate, Sonnenstrahlung, UV |
| `-1m` **mit** Zweitstufe | 17 von 18 | nur „Sonnenstunden" (andere Abfrage, siehe unten) |
| `-6h` **mit** Zweitstufe (Endstand) | 17 von 18 | dito |

Die wiedergewonnenen Werte tragen den Zeitstempel `2026-11-30T20:31:48Z` — knapp drei
Stunden außerhalb des verengten Fensters. Danach alles zurückgesetzt und nachgeprüft.

**Offene Beobachtung dazu:** „Sonnenstunden" bleibt nachts leer. Das ist eine andere
Abfrage (`todayTotal`, `range(start: today())` über den Tageszähler
`sonnenscheindauer_tag`) und **kein** Fall für dieselbe Lösung: der letzte Wert vor
Mitternacht ist die Summe von *gestern*. Ihn als heutigen zu zeigen wäre falsch, und eine
„0" ohne Messung wäre eine Behauptung. „—" ist hier die ehrliche Anzeige.

## ② `windweg` ist im Katalog falsch beschrieben ⬜

**Status:** offen.

`catalog.ts` führt `windweg` als „Windweg (Tag)" mit `max`/`1d`. Die Reihe ist aber kein
Tageszähler, sondern ein **Intervallwert** — das Diagramm zeigt damit das stärkste
Fünf-Minuten-Intervall statt der Tagesstrecke. Beleg vom 30.11.2026: 19,6 km als Summe
gegen rund 0,4 km als Maximum. Nötig ist `sum`; erst dann stimmt auch das Label.

## ③ Keine Plausibilitätsprüfung für den Druck ⬜

**Status:** offen.

Der QFF-Fehler lief monatelang mit, und der Konsolen-Offset sprang im September zweimal
(12,40 → 11,40 → 10,00), ohne dass irgendetwas angeschlagen hat. Eine billige
Wächterregel hätte **beide** Fehler dieser Session gefangen:

- QFF − QFE muss für 156 m zwischen 17 und 21 hPa liegen (theoretisch 19,96 bei 0,5 °C).
- QFF darf von QNH nicht mehr als 2 hPa abweichen.
- Windweg ≈ Mittelwind × 24 h (fängt einen Einheitenfehler um Faktor 3,6).

Ins Verifikations-Gate passt das **nicht** — das darf keine DB brauchen. Denkbar als
Kachel im Dashboard oder als Template-Alarm in Home Assistant.

## ④ Die Kennwert-Kachel „Luftdruck" zeigte QFE ✅

**Status:** umgesetzt (dieser Commit).

`kennwerte.ts` hing die Kachel „Luftdruck" an den Katalogschlüssel `pressure` —
`luftdruck_absolut_qfe`, den **Stationsdruck**. Der liegt auf 156 m rund 20 hPa unter dem
Meereshöhenwert und ist mit keiner anderen Station und keinem amtlichen Messnetz
vergleichbar. Umgestellt auf `barometer` = `luftdruck_meereshohe_qff` — dieselbe Reihe,
die die öffentlichen Endpunkte als `pressure_qff` ausliefern. Die Karte „Luftdruck (24h)"
in `permanent-dashboard.ts` mitgezogen, sonst zeigen Kachel und Diagramm unter derselben
Überschrift zwei um 20 hPa verschobene Werte; `overview.ts` (Wetterlage-Text) ebenso.

Brauchbar ist QFF überhaupt erst seit dem 30.11.2026 — siehe ⑤.

**Beleg.** Kachel 1034,937 hPa gegen den InfluxDB-Rohwert von
`garten_ventus_w830_luftdruck_meereshohe_qff` 1034,93703831014 (23:28:39Z) — identisch.
Ein Test pinnt die drei Druckschlüssel auf ihre Reduktionen und die Kachel auf QFF.

## ⑤ Der +10-hPa-Sprung bleibt in der Historie 📝

**Status:** dokumentiert, keine Maßnahme.

Vorgeschichte: `barometer = prefer_hardware` ließ WeeWX den Relativdruck der Konsole
durchreichen, der einen festen Offset trug (0,295 inHg ≈ 10 hPa statt der nötigen ~19).
QNH war richtig, weil die Konsole keinen Altimeter-Wert sendet und WeeWX ihn aus den
korrekten 156 m selbst rechnet. Seit `barometer = software` (30.11.2026, 21:35 Ortszeit)
rechnet WeeWX QFF aus QFE + Höhe + Temperatur: QFF − QFE ging von 9,99 auf 19,95 hPa
gegen theoretische 19,96.

Historische Messwerte werden **nicht** umgeschrieben. Der Offset sprang dreimal
(12,40 → 11,40 → 10,00 → 20,0), eine Rückrechnung wäre eine Rekonstruktion, keine
Messung. Falls ein Langzeit-Druckdiagramm irritiert, ist ein Hinweis *im* Diagramm der
ehrlichere Weg.

## ⑥ Die Konsole trägt weiter den falschen Relativdruck-Offset 📝

**Status:** an der Station, offen.

In WeeWX landet er nicht mehr, aber das Display der Konsole zeigt weiter zu wenig — und
alles, was die Konsole direkt ausliest, ebenfalls.

---

## Verifikations-Gate (⓪ ① ④)

```
docker compose run --rm web npm run typecheck   → Exit 0
docker compose run --rm web npm run test        → Exit 0  (15 Dateien, 152 Tests)
docker compose run --rm web npm run build       → Exit 0
```

Neue Tests: `missingEntityIds` (4 Fälle: nichts fehlt, Auswahl, Reihenfolge/Duplikate,
unbekannte Rückgaben) in `test/flux-helpers.test.ts`; die Druck-Zuordnung in
`test/catalog.test.ts`; drei Wind-Regressionstests in `test/public-format.test.ts`.
