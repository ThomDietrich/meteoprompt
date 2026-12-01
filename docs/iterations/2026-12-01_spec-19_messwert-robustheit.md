# Iteration spec-19 — Messwert-Robustheit: Schreiblücken, Druckbezug, Windeinheit

> **Status:** ✅ abgeschlossen — 2026-12-01 (⓪ ① ② ③ ④ umgesetzt · ⑤ dokumentiert · ⑥ an der Station offen)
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

## ② `windweg` war im Katalog falsch beschrieben ✅

**Status:** umgesetzt (Commit folgt unten).

`catalog.ts` führte `windweg` als „Windweg (Tag)" mit `max`/`1d`. Die Reihe ist aber kein
Tageszähler, sondern ein **Intervallwert**: der Weg eines ~5-Minuten-Archivintervalls. Das
Diagramm zeigte damit die stärksten fünf Minuten des Tages statt der Tagesstrecke.

**Beleg** (30.11.2026, lokaler Tag, 172 Zeilen):

| Kennzahl | Wert |
|---|---|
| Summe | **20,52 km** |
| Maximum | 0,38 km |
| Mittel je Zeile | 0,119 km |
| Zeilenabstand | 119× 5 min, 41× 4 min, dazu eine Lücke von 6,6 h |

Die Reihe schwankt, sie steigt nicht: die Zwei-Stunden-Maxima des Tages laufen
0,014 → 0,023 → 0,090 → 0,141 → 0,380 → 0,373 → 0,256 → 0,239 → 0,280. Dazu trägt die
Entity weder ein `_tag`-Suffix noch eine `state_class`, anders als `regen_tag`,
`sonnenscheindauer_tag` und `evapotranspiration_tag`.

**Maßnahme.** `max`/`1d` → `sum`/`1d`, und **kein** `rainCounter` — das Flag setzt
`difference(nonNegative)` davor und ist nur für die monotonen Tageszähler richtig. Label
„Windweg (Tag)" → „Windweg": der Zeitraum kommt aus dem Fenster, nicht aus der Größe —
genauso tragen die drei Akkumulatoren kein „Tag" im Label, während die echten Tages-Entities
(`aussentemperatur_tagesmaximum` → „Tageshöchsttemperatur") es führen.

**Nachgeprüft** gegen die laufende InfluxDB über `/api/chart`, Tagesbalken der letzten fünf Tage:

| | 27.11. | 28.11. | 29.11. | 30.11. | 01.12. (laufend) |
|---|---|---|---|---|---|
| `sum` (neu) | 45,91 km | 60,18 km | 9,83 km | **20,52 km** | 2,70 km |
| `max` (alt) | 0,36 km | 0,53 km | 0,27 km | 0,38 km | 0,33 km |

Die `max`-Reihe ist eine fast waagerechte Linie zwischen 0,27 und 0,53 km — sie hat über den
Wind der Tage nichts ausgesagt. Der 30.11.-Wert deckt sich mit der direkten Messung in der
Datenbank, der 29.11.-Wert (9,83 km) mit der Zahl, die im öffentlichen Endpunkt steht.

**Nicht umbenannt:** die Entity `garten_ventus_w830_windweg` und der Katalogschlüssel
`wind_run`. Begründung im Abschnitt ②a direkt darunter.

### ②a Zur Namensfrage

Geprüft, weil der naheliegende Reflex ist, die Entity passend zu benennen:

- **Die Entity ist schon konsistent.** Im Feed tragen Tagesakkumulatoren `_tag`
  (`regen_tag`, `sonnenscheindauer_tag`, `evapotranspiration_tag`) und Tagesextrema
  `_tagesmaximum`/`_tagesminimum` (`aussentemperatur_tagesmaximum`,
  `boengeschwindigkeit_tagesmaximum`). Momentan- und Intervallwerte tragen **kein** Suffix
  (`regenrate`, `windgeschwindigkeit`, `sonnenstrahlung` — und `windweg`). `windweg` sagt
  damit durch das *Fehlen* des Suffixes genau das Richtige. Falsch war nie der Name, sondern
  das Label und die Aggregation im Katalog.
- **Umbenennen wäre teuer.** `entity_id` ist in InfluxDB Teil des Series-Keys — eine
  Umbenennung spaltet die Historie (ab 2022-09-12) in zwei Reihen, genau das Problem, das wir
  beim Wind-`_measurement` bewusst vermieden haben. Jede Abfrage bräuchte danach beide Namen.
- **Der Katalogschlüssel `wind_run` muss bleiben.** Er ist der Feldname im öffentlichen JSON
  (`wind_run`, dokumentiert auf `/daten` und in der Mail an wetter-uesslingen.ch) und der
  übliche Begriff in WeeWX und Cumulus. Eine Umbenennung wäre ein Bruch an einer Schnittstelle,
  die gerade nach außen gegeben wurde.
- **Offene Kleinigkeit an der Station:** `windweg` führt `device_class = distance`, aber keine
  `state_class`. Für einen Intervallwert wäre `measurement` die semantisch richtige Angabe.
  Wir lesen `state_class` nirgends, also rein kosmetisch — notiert, nicht angefasst.

## ③ Plausibilitätsprüfung für den Druck ✅

**Status:** umgesetzt — als Kennwert-Kachel „Plausibilität".

Der QFF-Fehler lief monatelang mit, und der Konsolen-Offset sprang im September zweimal
(12,40 → 11,40 → 10,00), ohne dass irgendetwas angeschlagen hat. Nichts im Stack hat je
einen Messwert gegen einen anderen gehalten.

**Die Idee.** Die drei Druckwerte sind keine drei Messungen, sondern **eine** Messung (QFE,
der Stationsdruck) plus zwei Reduktionen mit bekannten Formeln. Zwei davon lassen sich also
aus der dritten nachrechnen — und beide stammen aus demselben Fünf-Minuten-Archivsatz, ihre
Zeitstempel liegen Millisekunden auseinander.

| Prüfung | Formel | Toleranz | gemessene Übereinstimmung |
|---|---|---|---|
| QFF | `QFE · exp(h / (29,263 · T))` — WeeWX, echte Temperatur | ±1,5 hPa | −0,014 … +0,022 hPa |
| QNH | `QFE / (1 − 0,0065·h / 288,15)^5,2559` — Normatmosphäre | ±0,5 hPa | +0,020 … +0,037 hPa |

Warum die QFF-Toleranz das Hundertfache der gemessenen Abweichung ist: WeeWX reduziert mit
der Temperatur von **vor zwölf Stunden**, wir vergleichen gegen die aktuelle, und
`d(Δ)/dT ≈ Δ/T ≈ 0,073 hPa/K` — ein Tagesgang von 15 K verschiebt die Erwartung damit um gut
1 hPa ganz von allein. Mit der Genauigkeit der Formel hat die Toleranz nichts zu tun.

**Gegenprobe am echten Fehler.** Messsatz vom 29.11.2026, 08:00 UTC, also vor der Korrektur
(QFE 1013,3125 · QFF 1023,3126 · QNH 1032,2879 · T −5,25 °C): QFF-Abweichung **−10,37 hPa**,
fast das Siebenfache der Toleranz — QNH gleichzeitig +0,026 hPa. Der Wächter hätte nicht
knapp, sondern eindeutig angeschlagen, und zwar an der richtigen der beiden Größen. Genau
dieser Messsatz steht als Regressionstest in `test/plausibility.test.ts`.

**Wo sie sitzt.** In der **Station-Zelle** der Kennwert-Zeile, zusammen mit der
Erreichbarkeit — nicht in einer eigenen. Bewusst auch **nicht** als Diagrammkarte: der
QFF-Fehler lief monatelang mit, weil niemand hinsah; ein Befund muss dort auftauchen, wo man
ohnehin hinschaut.

Der erste Anlauf war eine 19. Zelle „Plausibilität“. Das ging aus zwei Gründen nicht auf:
19 ist eine Primzahl, also lässt **jede** Spaltenzahl des Rasters (2 / 3 / 4 / 6) eine
einzelne Kachel allein auf der letzten Reihe stehen — und inhaltlich sind „ist die Station
erreichbar“ und „ist glaubhaft, was sie meldet“ zwei Aussagen über dieselbe Sache. Eine
erreichbare Station, die Unmögliches meldet, ist nicht gesund. Also gefaltet; die Zeile hat
wieder 18 Zellen und geht bei 6, 3 und 2 Spalten glatt auf.

Die Faltung ist eine eigene reine Funktion (`stationCell`), damit die Regeln im Gate liegen:

| Zustand | Text | Farbe | zweite Zeile |
|---|---|---|---|
| online, alles plausibel | `Online` | grün | `QFF +0,00 · QNH +0,02 hPa` |
| online, Befund | `Online · 1 Befund` | rot | `QFF -10,4 hPa (max. ±1,5)` |
| offline | `Offline` | rot | — keine |
| unbekannt | `—` | neutral | — keine |

Zwei Entscheidungen darin: Bei einem Befund trägt der **Text** ihn, nicht allein die Farbe —
ein rotes „Online“ für sich läse sich als Widerspruch. Und offline gibt es **keine** zweite
Zeile: was der Wächter gerechnet hat, stammt dann aus Messwerten unbekannten Alters, und neben
„Offline“ zu stellen würde eine aktuelle Prüfung vorgaukeln, die nicht stattgefunden hat.

Live geprüft am 01.12.2026, 02:06 Uhr — die Werte stimmen mit dem InfluxDB-Rohstand überein:

```
STATION
Online                                     (grün)
QFF +0,00 · QNH +0,02 hPa
  Tooltip: QFF gegen QFE + 156 m + Temperatur: +0,00 hPa (Toleranz ±1,50) — in Ordnung
           QNH gegen QFE + 156 m (Normatmosphäre): +0,02 hPa (Toleranz ±0,50) — in Ordnung
```

Fehlt die Stationshöhe (`STATION_ELEVATION_M`), steht dort „nicht prüfbar“ — geraten wird
nichts, auch keine Höhe, und die Station gilt deshalb nicht als krank. Dasselbe gilt für
jeden einzelnen fehlenden Messwert: er legt nur seine eigene Prüfung still, nie die andere.

Die Rechnung selbst ist eine reine Funktion ohne DB, Uhr und Umgebung
(`src/lib/plausibility.ts`) — deshalb liegt der Wächter **vollständig im Verifikations-Gate**,
obwohl das keine Datenbank haben darf. Nur das Einlesen der Werte braucht die DB.

### ③a Drei weitere Prüfungen — gemessen und wieder verworfen

Der ursprüngliche Vorschlag enthielt mehr. Gegen die Datenbank gehalten, hält davon nichts:

| Vorschlag | Messung | Urteil |
|---|---|---|
| **Windweg ≈ Mittelwind × 24 h** (fängt einen Einheitenfehler um 3,6) | Das Verhältnis lief über zehn Tage 0,30 … 0,97 — Anlaufschwelle des Schalensterns an ruhigen Tagen, dazu der nach oben verzerrte Mittelwert (HA unterdrückt unveränderte Werte). Ein 3,6-Fehler läge bei 0,08 … 0,27. | **Verworfen** — die Bänder berühren sich fast, der Wächter würde an ruhigen Tagen falschen Alarm schlagen. |
| **Böe ≥ Wind** | Über 14 Tage lag die Böe mindestens einmal **1,93 km/h unter** dem Fünf-Minuten-Maximum des Mittelwinds. | **Verworfen** — die beiden Reihen werden unabhängig gemeldet, gepaarte Fenster enthalten keine gleichzeitigen Werte. |
| **Taupunkt ≤ Temperatur** | Physikalisch sauber (engste Annäherung in 14 Tagen: 0,167 K darunter, an Tagen mit 99 % Feuchte) — aber der Taupunkt wird nur bei Änderung geschrieben, der jüngste Taupunkt und die jüngste Temperatur liegen also Stunden auseinander. In einer klaren Nacht fällt die Temperatur in dieser Zeit mehrere K. | **Verworfen** — eine Toleranz, die das überlebt, fängt nichts mehr. |
| **QFF − QFE zwischen 17 und 21 hPa** (feste Spanne) | Die Spanne stimmt für 156 m über −15 … +38 °C (17,5 … 21,2 hPa). | **Ersetzt** — die Erwartung aus der echten Temperatur auszurechnen ist genauso billig und eine Größenordnung schärfer. |

Alle vier Gründe stehen im Kopfkommentar von `src/lib/plausibility.ts`, damit sie beim
nächsten Anlauf nicht noch einmal gemessen werden müssen.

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

## Verifikations-Gate (⓪ ① ② ③ ④)

```
docker compose run --rm web npm run typecheck   → Exit 0
docker compose run --rm web npm run test        → Exit 0  (16 Dateien, 173 Tests)
docker compose run --rm web npm run build       → Exit 0
```

Neue Tests: `missingEntityIds` (4 Fälle: nichts fehlt, Auswahl, Reihenfolge/Duplikate,
unbekannte Rückgaben) in `test/flux-helpers.test.ts`; die Druck-Zuordnung und die
Mengen-Serien in `test/catalog.test.ts`; drei Wind-Regressionstests in
`test/public-format.test.ts`; der ganze Wächter samt Formeln, Toleranzgrenzen,
fehlenden Eingaben, der Faltung in die Station-Zelle und dem echten Fehler vom 29.11. in
`test/plausibility.test.ts`.
