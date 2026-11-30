# Iteration spec-18 — Öffentliche Datenendpunkte

> **Status:** ✅ abgeschlossen — 2026-11-30 (A–D umgesetzt, Endpunkte live und geprüft)
>
> Anlass: Anfrage von wetter-uesslingen.ch, die aktuellen Messwerte auf einer Europakarte zu zeigen.
> Analyse, Formatvergleich und Antwortmail: [`docs/externe-datenbereitstellung.md`](../externe-datenbereitstellung.md).

---

## Ziel

Die aktuellen Messwerte so bereitstellen, dass ein fremdes Wetterportal sie **ohne Rückfrage und
ohne eigenen Parser** einbinden kann — und dass die Freigabe nicht an einer E-Mail hängt, sondern
in der Antwort selbst steht.

## Umfang

| | Endpunkt | Inhalt |
|---|---|---|
| **A** | `GET /api/v1/current.json` | Primärformat: Messwerte + Einheiten + Zeitstempel + Stationsdaten + Lizenz in einer Antwort |
| **B** | `GET /realtime.txt` | Cumulus-Layout (58 Felder), das WeeWX über die `crt`-Erweiterung schreibt — die Gegenseite liest es mit vorhandenem Code |
| **C** | `GET /api/v1/current.geojson` | derselbe Stand als GeoJSON-`Feature` (RFC 7946) für Kartenbibliotheken |

| **D** | `/daten` | öffentliche Seite: Lizenz, die drei URLs, Abruftakt, Feldliste — verlinkt aus dem Footer |

Teil D kam nachgezogen, nachdem A–C live waren. Er ist bewusst **DB-frei**: die Seite dokumentiert
die Endpunkte, statt sie zu spiegeln, und nennt die Lizenz deshalb auch dann noch, wenn InfluxDB
gerade nicht erreichbar ist. Alle harten Angaben (Einheiten, nicht gelieferte `realtime.txt`-Felder,
Takt- und Veraltungsgrenze) liest sie aus denselben Konstanten, aus denen die Payloads gebaut
werden — die Seite kann also nicht auseinanderlaufen mit dem, was tatsächlich ausgeliefert wird.

## Entscheidungen

1. **Koordinaten** kommen aus `.env` (`STATION_LAT`, `STATION_LON`, `STATION_ELEVATION_M`) und sind
   bewusst ungenau (Ortslage, nicht der Sensormast). Ohne sie antwortet C mit `503`, A lässt die
   Felder weg — es wird **keine** Position erfunden.
2. **Innenraumwerte** (`innentemperatur`, `luftfeuchte_innen`) werden nicht veröffentlicht.
3. **Lizenz CC BY 4.0**, Namensnennung + Link, als `license`-Block in jeder Antwort.
4. **Keine Webcam.**
5. **Keine erfundenen Werte** (die harte Regel dieser Iteration): fehlt eine Messung, steht in
   JSON/GeoJSON `null`. `realtime.txt` kennt kein `null` — dort steht die neutrale `0`, und jedes
   solche Feld ist in `REALTIME_NOT_PROVIDED` aufgezählt. Nichts wird geschätzt oder modelliert.

## Zwei Fallstricke, die die Umsetzung auflöst

- **Wind ist km/h** — und das Label in InfluxDB/HA ist richtig. Dieser Fallstrick stand hier
  zunächst umgekehrt (angeblich m/s, Label veraltet), und die Endpunkte haben deshalb vom
  30.11. bis 01.12.2026 Wind mit Faktor 3,6 zu hoch ausgeliefert. Belege: Rohwerte sind exakte
  Vielfache von 0,1609344 (= 0,1 mph in km/h); der Tageswindweg passt zu km/h, nicht zu m/s;
  die Tagesmittel laufen über den Rasterungswechsel im Juli 2026 ohne Sprung durch. Es wird
  nirgends umgerechnet — Feld 14 und die `units`-Angabe deklarieren beide `km/h`. Einzige
  Ausnahme: die Beaufort-Stufe in Feld 13 rechnet intern nach m/s, weil ihre Skala so
  definiert ist. Der Katalog führte `m/s` seit spec-12; auch das ist korrigiert, samt den
  Windrosen-Klassen und der Gauge-Skala, die auf m/s kalibriert waren.
- **Luftdruck: QFF** (`luftdruck_meereshohe_qff`), nicht QFE. Nur der auf Meereshöhe reduzierte
  Wert ist zwischen Stationen vergleichbar. JSON liefert beide, getrennt benannt.
  Die QFF-Quelle selbst war bis 30.11.2026, 21:40 MEZ falsch: `barometer = prefer_hardware`
  ließ weewx den Relativdruck der Konsole durchreichen — ein fester, temperaturunabhängiger
  Offset von zuletzt 10,0 hPa statt der nötigen ~20. Seit der Umstellung auf
  `barometer = software` rechnet weewx QFF aus QFE, 156 m und Temperatur (verifiziert:
  19,96 hPa Reduktion bei 0,5 °C, Soll 19,96). **Ältere Werte in der Datenbank bleiben
  zu klein** — ein Vergleich über diesen Zeitpunkt hinweg zeigt einen Sprung von +10 hPa.

## HTTP-Verhalten

`ETag` + `304` bei `If-None-Match`, `Last-Modified` aus dem Messzeitpunkt,
`Cache-Control: public, max-age=60, stale-while-revalidate=300`, CORS `*` für GET/HEAD/OPTIONS,
`X-Robots-Tag: noindex`, kein API-Key, kein Rate-Limit. Ein 60-s-Cache im Prozess
(`getPublicObservation`, Single-Flight) entkoppelt die Zahl der Abrufer von der Zahl der
InfluxDB-Abfragen.

**Veraltete Daten** werden nicht als aktuell ausgegeben: älter als 30 Minuten (oder die Station
meldet sich offline) → `"online": false` bei ehrlichem `observed_at`.

## Dateien

| Datei | Rolle |
|---|---|
| `src/lib/public-format.ts` | rein: die drei Formate, Einheitenumrechnung, Kompass, Beaufort |
| `src/lib/public-data.ts` | server-only: ein Flux-Batch pro Snapshot + Prozess-Cache |
| `src/lib/public-http.ts` | server-only: ETag/304, Cache-, CORS- und Robots-Header |
| `src/lib/station.ts` | Stationsmetadaten + Lizenz aus `.env` |
| `src/lib/flux-helpers.ts` | `isDaylight()` ergänzt (Feld 50), `solarDeclination()` geteilt |
| `src/app/api/v1/current.json/`, `…/current.geojson/`, `src/app/realtime.txt/` | die Routen |
| `test/public-format.test.ts` | 26 Tests: Feldpositionen, Einheiten, Null-Verhalten, ETag/304 |

## Befunde aus Livelauf und Review

Die Unit-Tests konnten keinen dieser Punkte finden — sie brauchten entweder die echte
Datenbank oder einen zweiten Blick auf den Vertrag.

| Befund | Auswirkung | Behandlung |
|---|---|---|
| **Luftfeuchte fehlte.** HA schreibt diese Reihen nur bei Wertänderung; 99 % stand 28 h konstant und hatte im 6-h-Fenster keine Zeile | Endpunkt hätte `null` geliefert | Lesefenster `-7d`: der letzte Eintrag *ist* der Zustand |
| **`windweg` ist ein Intervallwert**, kein Tagesakkumulator | `max()` ergab 0,4 km statt 13,4 km | Tagessumme |
| **16 Stellen Scheingenauigkeit** aus der Einheitenumrechnung (`1.2222222222222239 °C`) | behauptete Präzision, die kein Sensor hat | `PRECISION` je Feld |
| **realtime.txt stempelte mit der Uhr, nicht mit der Messung** | eine tote Station hätte wochenalte Werte als „soeben gemessen" ausgeliefert — und das Format hat kein `online`-Feld | Felder 1/2 aus `observed_at`; Feld 51 aus `isOnline()` statt nur aus der Offline-Meldung der Station |
| **ETag war pro Request verschieden** (`generated_at` mit Millisekunden im Body) | `304` konnte nie greifen — genau der Vertrag, der in der Mail zugesagt ist | ETag über `snapshotIdentity()` (Payload ohne `generated_at`) |
| **„Regen heute" wäre an trockenen Tagen `null`** | Der Mitternachts-Reset wird **einmal** geschrieben (`regen_tag`: 11,91 → 0 um 00:00); danach schweigt die Reihe. Am 22. und 25.–29.11. gab es keine einzige Zeile → „keine Daten" statt „0,0 mm", ausgerechnet beim Regen | Tagesabfrage mit Zustands-Fallback: steht der letzte bekannte Wert auf 0, ist er heute noch 0; ein veralteter Wert ≠ 0 bleibt `null`. Gleiches gilt für Sonnenscheindauer, Verdunstung und „Regen gestern" |
| **3-h-Trend-Fenster konnte leer sein** (40-Minuten-Scheibe auf einer Reihe, die selten schreibt) | `null` → in realtime.txt `0.0`, und auf einem Trendfeld heißt das „gleichbleibend" | Referenz als Zustand lesen: `range(-7d, -3h) |> last()` |
| **`If-Modified-Since` war dokumentiert, aber nicht implementiert** | Zusage ohne Deckung | implementiert (nur wenn `If-None-Match` fehlt, RFC 9110 §13.1.3) |
| **Rohe Fehlermeldungen im öffentlichen Body** | InfluxDB-Transportfehler nennen internen Host und Port, Flux-Fehler den Bucket | nur noch Fehlercodes nach außen, Details ins Log |
| Preflight trug `ETag: ""` und keine `Access-Control-Max-Age` | jeder bedingte Browser-Abruf zahlt einen Preflight | nur noch Access-Control-Header + `Max-Age` |
| `observed_at` per Stringvergleich gewählt | `…:16Z` vs. `…:16.451585Z` — `'Z' > '.'` wählt den älteren | Vergleich über `Date.parse` |
| `STATION_TZ` war einstellbar, der Flux-Kalendertag aber fest auf Berlin | Zeitstempel und „heute" wären auseinandergelaufen | Knopf entfernt, Zone konstant |
| Per-Messung-Zeitstempel wurden ermittelt und weggeworfen | ein 28 h alter Wert stand neben `online: true`, ohne Unterscheidungsmöglichkeit | `measured_at`-Block je Feld |

**Nicht übernommen, mit Beleg:** die Review hielt die Tagessumme für `windweg` für systematisch zu
niedrig, weil HA unveränderte Werte unterdrückt. Gegenprobe über einen ganzen Tag: Rohsumme
9,8305 km, lückenlos vorwärtsgefüllt 9,8333 km — **0,03 %**, eine Größenordnung unter der
veröffentlichten Auflösung von 0,1 km. Die unterdrückten Intervalle sind die windstillen. Die
Abfrage bleibt, der Beleg steht als Kommentar an der Stelle.

## Erfolgskriterien

1. Das Verifikations-Gate (`typecheck`, `build`, `test`) endet dreimal mit Exit 0 — ohne DB.
2. `/realtime.txt` liefert **genau 58** leerzeichengetrennte Felder mit den Einheitenkennungen
   `km/h C hPa mm` an den Positionen 14–17.
3. Ein zweiter Abruf mit `If-None-Match` beantwortet die Route mit `304` und leerem Body.
4. Alle drei Endpunkte liefern gegen die laufende InfluxDB plausible, zeitgestempelte Werte;
   fehlende Messungen erscheinen als `null`, nicht als `0`.
