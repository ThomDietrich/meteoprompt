# Iteration spec-18 — Öffentliche Datenendpunkte

> **Status:** aktiv — 2026-11-30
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

**Nicht in dieser Iteration:** die öffentliche Seite `/daten` (Teil D des Vorschlags) — die
Lizenzangabe reist vorerst nur im Payload mit.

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

- **Wind ist m/s**, nicht km/h (WeeWX `METRICWX`; das Label in InfluxDB/HA ist veraltet).
  `realtime.txt` rechnet auf km/h um und deklariert das in Feld 14; JSON bleibt bei m/s mit
  expliziter `units`-Angabe.
- **Luftdruck: QFF** (`luftdruck_meereshohe_qff`), nicht QFE. Nur der auf Meereshöhe reduzierte
  Wert ist zwischen Stationen vergleichbar. JSON liefert beide, getrennt benannt.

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

## Erfolgskriterien

1. Das Verifikations-Gate (`typecheck`, `build`, `test`) endet dreimal mit Exit 0 — ohne DB.
2. `/realtime.txt` liefert **genau 58** leerzeichengetrennte Felder mit den Einheitenkennungen
   `km/h C hPa mm` an den Positionen 14–17.
3. Ein zweiter Abruf mit `If-None-Match` beantwortet die Route mit `304` und leerem Body.
4. Alle drei Endpunkte liefern gegen die laufende InfluxDB plausible, zeitgestempelte Werte;
   fehlende Messungen erscheinen als `null`, nicht als `0`.
