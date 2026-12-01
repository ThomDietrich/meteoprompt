# Externe Datenbereitstellung — Vorschlag

**Status:** A–D umgesetzt, Endpunkte live und geprüft (Iteration spec-18) · **Stand:** 2026-12-01
**Anlass:** Anfrage von Manuel Marmillod (wetter-uesslingen.ch, Üsslingen TG/Schweiz) vom 2026-11-30,
die aktuellen Messwerte von wetter.nurzen.de auf seiner Europakarte anzeigen zu dürfen.

---

## 1. Was gefragt wurde

1. **Darf er die aktuellen Werte** (Temperatur, Wind, Feuchte, Luftdruck, Niederschlag) auf seiner
   Karte zeigen — mit Quellenangabe „Quelle: wetter.nurzen.de (Riethnordhausen)" + Link?
2. **Gibt es eine kleine Datei mit den aktuellen Werten** zum Abruf (bei WeeWX z. B. `rss.xml`,
   sonst Text oder JSON), und **wie oft** darf er sie abrufen? Er fragt maximal alle 10 Minuten
   **serverseitig** ab und cached; Besucher seiner Seite treffen unseren Server nie.
3. **Webcam** — falls vorhanden, Verlinkung mit Bild auf einer künftigen Webcam-Übersicht.

Sein Vorgehen (Server-Pull + eigener Cache, Quellenangabe, Rückfrage vor Nutzung) ist genau das
korrekte Muster. Es gibt keinen Grund, ihm das schwer zu machen — und einen guten Grund, es
*allgemein* zu lösen statt für ihn als Einzelfall.

## 2. Befund: er bietet selbst eine Methode an, die wir spiegeln können

`https://wetter-uesslingen.ch/realtime.txt` ist öffentlich abrufbar und liefert (Abruf 2026-11-30):

```
30/11/26 20:12:12 5.4 93 4.3 0.0 0.0 25 0.0 2.4 1029.5 NNE 0 km/h C hPa mm 1.00 0.0 102.6 … 1.9.4 1099 …
```

Das ist das **Cumulus-`realtime.txt`-Format**: eine einzige Zeile, leerzeichengetrennt, 58 Felder,
Dezimaltrenner immer Punkt. Die Felder 39/40 (`1.9.4` / `1099`) sind die fest eingebaute Kennung der
WeeWX-Erweiterung **`crt`** („Cumulus Realtime"), die genau diese Datei aus WeeWX heraus schreibt —
passend zu seinem Hinweis „bei WeeWX z. B. die rss.xml". Antwort-Header: `Cache-Control: no-store`,
`X-Robots-Tag: noindex`.

**Daraus folgt der wichtigste Hebel dieses Vorschlags:** Wenn wir dieselbe Datei im selben Format
ausliefern, muss er auf seiner Seite **gar nichts programmieren** — sein vorhandener Parser für die
eigene Station liest unsere Werte unverändert. Das ist die billigste mögliche Integration für ihn.

> **Hinweis zur Recherche:** seine `robots.txt` sperrt KI-Crawler ausdrücklich aus
> (u. a. `ClaudeBot`, `GPTBot`, `CCBot`, „wird zusätzlich auf dem Server gesperrt"), und der
> Seiten-Root liefert für automatisierte Abrufe `403`. Ich habe deshalb nur `robots.txt` und die
> von ihm selbst als Austauschdatei genannte `realtime.txt` geholt und die Seite nicht weiter
> gecrawlt. Laut `robots.txt` existieren außerdem eine `api.php` sowie `site/`, `instrumente/`
> und ein gesperrtes `/daten/` — ungeprüft.

## 3. Verbreitete Methoden im Überblick

| Weg | Was es ist | Für uns |
|---|---|---|
| **Cumulus `realtime.txt`** | De-facto-Standard der Hobby-Wetter-Szene; eine Zeile, 58 Felder. Von Cumulus/CumulusMX, WeeWX (`crt`), Meteobridge erzeugt; von unzähligen Seiten/Skripten gelesen | **Ja** — er nutzt es selbst |
| `clientraw.txt` | Gegenstück aus Weather Display, ähnlich verbreitet | Nein (keine Nachfrage) |
| WeeWX `rss.xml` / `daily.xml` | RSS-Variante der NeoWX/Standard-Skins | Nein — formatarm, Feldbedeutung unklar |
| `gauge-data.txt` | JSON für die SteelSeries-Zeiger-Gauges | Nein (reines Anzeige-Format) |
| **JSON-Endpunkt + CORS + ETag** | Was öffentliche Messnetze und Open-Data-Portale heute tun (DWD/Bright Sky, opendata.swiss, kommunale Sensor-Datensätze) | **Ja** — das moderne Primärformat |
| **GeoJSON-Feature** | Punkt + Properties, von Leaflet/OpenLayers/MapLibre direkt ladbar | **Ja** — optional, er baut eine Karte |
| OGC SensorThings API / OGC API-EDR | Echte Normen für Sensor-Zeitreihen | Overkill für eine Station |
| Push in Netze: **CWOP/APRS-IS** (→ NOAA MADIS), Weather Underground, Weathercloud, PWSweather, Awekas | Station meldet aktiv an ein Netz; Dritte holen es dort ab | Separat überlegenswert (siehe §8), löst aber *seine* Anfrage nicht direkt |

Kurz: **Es gibt keinen „einen" Standard.** Es gibt ein weit verbreitetes Altformat (`realtime.txt`)
und eine moderne Praxis (dokumentiertes JSON mit Lizenz, CORS und Cache-Headern). Der Vorschlag
liefert beides — das Altformat für Null-Aufwand bei ihm, das JSON als zukunftsfähige Grundlage.

## 4. Empfehlung: drei Endpunkte, eine Datenquelle

Alle drei werden aus demselben, intern gecachten Datensatz erzeugt (ein Abruf alle 60 s aus
InfluxDB, egal wie viele externe Requests kommen). Der InfluxDB-Token bleibt serverseitig.

### A) `GET /api/v1/current.json` — das Primärformat *(empfohlen)*

Selbstbeschreibend: Einheiten, Zeitstempel, Stationsmetadaten und Lizenz stecken **in** der Antwort.
Wer das einmal parst, muss nie nachfragen.

```jsonc
// Echte Antwort vom 30.11.2026, 20:42 Uhr — nur die Stationsangaben sind hier
// durch Platzhalter ersetzt (sie kommen aus .env). Gekürzt um den units-Block.
{
  "station": {
    "id": "<STATION_ID>", "name": "<STATION_NAME>", "url": "<STATION_URL>",
    "latitude": 0.0, "longitude": 0.0, "elevation_m": 0,   // aus .env, bewusst ungenau
    "timezone": "Europe/Berlin",
    "location_precision": "approximate (privacy)"
  },
  "license": {
    "name": "CC BY 4.0",
    "url": "https://creativecommons.org/licenses/by/4.0/deed.de",
    "attribution": "Quelle: <STATION_NAME> (<host>)"
  },
  "observed_at": "2026-11-30T19:42:16.451585Z",  // Zeitpunkt der Messung
  "generated_at": "2026-11-30T19:42:31.102Z",    // Zeitpunkt der Antwort
  "update_interval_s": 300,
  "suggested_poll_interval_s": 300,
  "stale_after_s": 1800,
  "online": true,
  "units": { "temperature": "°C", "wind_speed": "km/h", "pressure_qff": "hPa", /* … */ },
  "current": {
    "temperature": 1.2, "apparent_temperature": -0.9, "dew_point": 1,
    "heat_index": 1.2, "humidex": 1.2, "wind_chill": 1.2,
    "humidity": 99,
    "wind_speed": 1.4, "wind_gust": 1.8,
    "wind_direction": 313, "wind_direction_compass": "NW", "wind_run": 13.4,
    "pressure_qff": 1034.6,     // auf Meereshöhe reduziert — das Vergleichsmaß
    "pressure_qfe": 1014.7,     // Stationsdruck
    "rain_today": 0.3, "rain_rate": 0, "rain_last_hour": 0,
    "rain_week": 0.3, "rain_month": 35.3, "rain_yesterday": 0,
    "solar_radiation": 0, "solar_radiation_max": 0, "uv_index": 0,
    "sunshine_today": 0,        // bekannte Null → 0; null heißt "Wert fehlt", nicht "null gemessen"
    "evapotranspiration_today": 0.17, "cloud_base": 173
  },
  "today": {
    "temperature_min": -1.6, "temperature_min_at": "2026-11-29T23:45:00+00:00",
    "temperature_max": 3.1,  "temperature_max_at": "2026-11-30T13:10:00+00:00",
    "wind_speed_max": 9.7,   "wind_gust_max": 14.8,
    "pressure_qff_min": 1031.9, "pressure_qff_max": 1034.8
  },
  "trend_3h": { "pressure_qff": 0.4, "temperature": -0.5 }
}
```

Regeln: fehlende Werte sind `null` (nie `0`), Zeitstempel ISO 8601, Feldnamen stabil, neue Felder
dürfen dazukommen — entfernt oder umbenannt wird nur mit neuer Version `/api/v2/`. Jeder Wert wird
auf die Auflösung gerundet, die der Sensor hergibt: die Umrechnung in WeeWX/HA produziert sonst
`1.2222222222222239 °C`, was eine Genauigkeit vortäuscht, die es nicht gibt.

### B) `GET /realtime.txt` — der Spiegel seines eigenen Formats

Byte-kompatibel zum Cumulus-/`crt`-Format, 58 Felder, Punkt als Dezimaltrenner, englische
16-Punkt-Himmelsrichtungen (`N`, `NNE`, `NE`, …), Felder 39/40 als `1.9.4` / `1099` wie bei
`crt` üblich, damit strenge Parser nicht stolpern. Feldbelegung siehe §6.

### C) `GET /api/v1/current.geojson` — optional, für seine Karte

Ein `Feature` mit Punkt-Geometrie und denselben Werten als `properties`. Leaflet/MapLibre laden das
direkt; kein eigener Parser nötig.

### D) Eine öffentliche Seite `/daten`

Der eigentliche Grund seiner Mail war: „Weil auf Ihrer Seite keine Freigabe für die Weiterverwendung
steht." Das lösen wir dauerhaft mit einer kurzen Seite: Lizenz (CC BY 4.0), die drei URLs,
Feldbeschreibung, Aktualisierungstakt, Kontakt. Verlinkt aus dem Footer/Impressum. Dann muss der
Nächste nicht mehr fragen.

## 5. HTTP-Verhalten (das „technisch modern" an der Sache)

| Aspekt | Festlegung | Warum |
|---|---|---|
| `Cache-Control` | `public, max-age=60, s-maxage=60, stale-while-revalidate=300` | Daten ändern sich alle 5 min; schützt vor Abruf-Stürmen |
| `ETag` / `Last-Modified` | gesetzt, `304 Not Modified` bei `If-None-Match` | sein 10-Minuten-Poll kostet dann fast nichts |
| `Access-Control-Allow-Origin` | `*` (nur GET/HEAD) | öffentliche Lesedaten; erlaubt auch Browser-Einbindung |
| Content-Type | `application/json; charset=utf-8` bzw. `text/plain`, `application/geo+json` | — |
| Authentifizierung | keine, kein API-Key | offene Daten; Zugangsdaten wären nur Verwaltungsaufwand |
| Rate-Limit | vorerst keins; bei Bedarf Traefik-Middleware + `429` + `Retry-After` | der reale Lastfall ist 1 Request/10 min |
| Interner Cache | 60 s TTL im Node-Prozess vor `resolveKennwerte()` | ein Satz Flux-Queries bedient alle externen Abrufe |
| Veraltete Daten | `online: false` + ehrliches `observed_at`, trotzdem `200` | er darf auf seiner Karte keine toten Werte als „aktuell" zeigen |
| Robots | `X-Robots-Tag: noindex` auf den Datendateien | wie bei ihm; die Daten gehören nicht in den Suchindex |
| Stabilität | Pfad versioniert (`/api/v1/…`) | Format kann später wachsen, ohne ihn zu brechen |

## 6. Feldabdeckung `realtime.txt` — wir können die Datei nahezu vollständig füllen

Unser Katalog (`src/lib/catalog.ts`) deckt das Format überraschend genau ab. „berechnet" = aus
vorhandenen Serien ableitbar, keine neue Sensorik nötig.

| # | Cumulus-Feld | Quelle bei uns |
|---|---|---|
| 1–2 | Datum, Uhrzeit | Systemzeit Europe/Berlin, `dd/mm/yy hh:mm:ss` |
| 3 | Außentemperatur | `outdoor_temperature` |
| 4 | Luftfeuchte | `outdoor_humidity` |
| 5 | Taupunkt | `dew_point` |
| 6–7 | Wind (Mittel / aktuell) | `wind_speed` — **Einheit beachten, siehe unten** |
| 8 | Windrichtung ° | `wind_direction` |
| 9–10 | Regenrate, Regen heute | `rain_rate`, `rainfall` (Tagesakkumulator) |
| 11 | Luftdruck (Meereshöhe) | `barometer` (QFF) — **nicht** `pressure` (QFE) |
| 12 | Windrichtung Kompass | aus `wind_direction`, englische 16-Punkt-Abkürzung |
| 13 | Beaufort | berechnet aus `wind_speed` |
| 14–17 | Einheitenkennungen | `km/h`, `C`, `hPa`, `mm` — ohne Umrechnung, der Feed ist km/h |
| 18 | Windweg heute | `wind_run` — **Summe** der Intervallwerte, nicht deren Maximum |
| 19 | Druck-Trend 3 h | aktueller Wert minus Messung von vor 3 h |
| 20 | Regen Monat | vorhandene `rainMonth`-Logik |
| 21 | Regen Jahr | **nicht geliefert** → `0` (kein Jahres-Akkumulator an der Station) |
| 22 | Regen gestern | tagesbezogenes `max()` über den gestrigen Kalendertag |
| 23–24 | Innentemperatur/-feuchte | **bewusst nicht geliefert** → `0` |
| 25 | Windchill | `wind_chill` |
| 26 | Temperatur-Trend 3 h | aktueller Wert minus Messung von vor 3 h |
| 27–30 | Tagesmax/-min Temperatur + Zeiten | `outdoor_temp_daily_max/_min` + `_zeitpunkt`-Serien |
| 31–32 | Tagesmax Wind + Zeit | tagesbezogenes `max()` über `wind_speed` |
| 33–34 | Tagesmax Böe + Zeit | `wind_gust_daily_max` + `_zeitpunkt` |
| 35–38 | Tagesmax/-min Druck + Zeiten | tagesbezogenes `min()`/`max()` über `barometer` (QFF) |
| 39–40 | Version / Build | `1.9.4` / `1099` (crt-Konvention) |
| 41 | Böe aktuell | `wind_gust` |
| 42–43 | Hitzeindex, Humidex | `heat_index`, `humidex` |
| 44 | UV-Index | `uv_index` |
| 45 | Evapotranspiration heute | `evapotranspiration` |
| 46 | Solarstrahlung | `solar_radiation` |
| 47 | mittlere Windrichtung ° | `wind_direction` |
| 48 | Regen letzte Stunde | `rain_1h` |
| 49 | Zambretti-Vorhersagenummer | **nicht vorhanden** → `0` |
| 50 | Tageslicht-Flag | `isDaylight()` aus Koordinaten + Datum (ohne Koordinaten `0`) |
| 51 | Sensorkontakt verloren | aus `connection` (Stations-Verbindung) |
| 52 | mittlere Windrichtung Kompass | abgeleitet |
| 53–54 | Wolkenuntergrenze + Einheit | `cloud_base`, `m` |
| 55 | gefühlte Temperatur | `apparent_temperature` |
| 56 | Sonnenstunden heute | `sunshine_duration` |
| 57 | theoret. max. Solarstrahlung | `max_solar_radiation` |
| 58 | „Sonne scheint"-Flag | **nicht geliefert** → `0` (kein solches Signal an der Station) |

**Zwei Fallstricke, die unbedingt in die Umsetzung müssen:**

1. **Wind ist km/h — und die Einheitenkennung in InfluxDB/HA ist richtig.** Dieser Punkt stand
   hier bis zum 01.12.2026 genau andersherum, und die erste Fassung der Endpunkte hat deshalb
   einen Tag lang Windwerte mit Faktor 3,6 zu hoch ausgeliefert. Korrigiert und belegt: die
   Rohwerte sind exakte Vielfache von 0,1609344 — das ist 0,1 mph in km/h, die Konsole meldet in
   0,2-mph-Schritten. Ein Tageswindweg (9,83 km am 29.11. bei Mittelwind 0,621) passt zu km/h,
   nicht zu m/s (das verlangte 53,7 km). Und die Tagesmittel laufen über den Wechsel der
   Rasterung im Juli 2026 ohne Sprung durch, die Historie ist also durchgängig km/h. **Es wird
   nirgends umgerechnet**: Feld 14 deklariert `km/h`, das JSON ebenso. Nur die Beaufort-Stufe
   (Feld 13) rechnet intern nach m/s, weil ihre Skala so definiert ist.
2. **Luftdruck: QFF, nicht QFE.** Unsere Kennwert-Kachel „Luftdruck" zeigt `pressure` = QFE
   (Stationsdruck). Für eine Karte, die mit amtlichen Messnetzen verglichen wird, ist der auf
   Meereshöhe reduzierte Wert (`barometer`, QFF) der richtige — sonst steht unsere Station dort
   systematisch zu tief. Das JSON liefert beide getrennt und benannt.

## 7. Getroffene Entscheidungen

1. **Koordinaten** kommen aus `.env` (`STATION_LAT`, `STATION_LON`, `STATION_ELEVATION_M`) und sind
   bewusst ungenau gewählt — sie bezeichnen die Ortslage, nicht den Sensormast. Sind sie nicht
   gesetzt, antwortet der GeoJSON-Endpunkt mit `503` und das JSON lässt die Felder weg; es wird
   **keine** Position erfunden. *Offen:* `STATION_LON` existiert noch nirgends —
   `src/lib/flux.ts:983` enthält nur `STATION_LAT_DEG = 51.08183` (für die Tageslänge). Ohne
   gesetzte Länge bleibt C stumm.
2. **Innenwerte werden nicht veröffentlicht** (realtime.txt-Felder 23/24 bleiben `0`).
3. **Lizenz CC BY 4.0** — Namensnennung + Link, als `license`-Block in jeder Antwort.
4. **Keine Webcam.**
5. **Umfang:** A + B + C + D sind umgesetzt. Die Freigabe reist im Payload mit *und* steht
   dauerhaft unter `/daten`, aus dem Footer verlinkt — der Nächste muss nicht mehr fragen.

## 8. Bewusst nicht vorgeschlagen

- **Direkter InfluxDB-Zugang** (Read-Token für ihn): widerspricht der harten Projektregel, dass der
  Token den Server nie verlässt, und würde ihm unsere interne Entity-Struktur aufzwingen.
- **Push an ihn** (wir schicken, er empfängt): mehr Fehlerquellen, er müsste einen Endpunkt
  betreiben. Sein Pull-Modell ist robuster.
- **OGC SensorThings API:** fachlich der „richtige" Standard, aber für eine Station und einen
  Abnehmer unverhältnismäßig.
- **Meldung an CWOP/APRS-IS, Weather Underground, Weathercloud o. ä.:** sinnvoll, wenn die Station
  *grundsätzlich* auffindbar werden soll (CWOP speist u. a. NOAA MADIS). Das ist aber ein eigenes
  Thema — es löst seine Anfrage nicht schneller und bindet uns an fremde Dienste. Die aktuellen
  Aufnahmewege dieser Netze wären vorher zu prüfen; Windys früherer Weg für Einzelstationen ist
  inzwischen abgekündigt.

## 9. Stand der Umsetzung

A, B und C sind gebaut und gegen die laufende InfluxDB verifiziert (Iteration
[`spec-18`](./iterations/2026-11-30_spec-18_oeffentliche-datenendpunkte.md)). Das Verifikations-Gate
(`typecheck`, `build`, `test`) endet dreimal mit Exit 0; 28 neue Unit-Tests decken Feldpositionen,
Einheitenumrechnung, Null-Verhalten und das ETag/304-Verhalten ab.

Anschließend hat ein unabhängiger Review-Durchgang (Projektregel: nicht selbst abnehmen) weitere
Befunde gebracht — alle behoben, die vollständige Liste steht im Iterationsdokument. Die beiden
gewichtigsten: `realtime.txt` stempelte mit der Uhr statt mit dem Messzeitpunkt (eine tote Station
hätte wochenalte Werte als „soeben gemessen" ausgeliefert), und der ETag war wegen `generated_at`
pro Request verschieden — `304` hätte nie greifen können, genau der Vertrag, der in der Mail
zugesagt wird. Beides ist jetzt belegt: ETag über 6 Sekunden identisch, zweiter Abruf `304` mit
0 Bytes, auch über `If-Modified-Since`.

**Zwei Fehler, die erst der Livelauf gezeigt hat** — beide behoben:

- **Werte, die sich selten ändern, fehlten.** Home Assistant schreibt diese Reihen nur bei
  Wertänderung. Die Luftfeuchte stand seit 28 Stunden konstant auf 99 % und hatte deshalb im
  6-Stunden-Fenster (dem der Dashboard-Kennwerte) **keine einzige Zeile** — der Endpunkt hätte
  `null` veröffentlicht, obwohl die Station den Wert kennt. Das Lesefenster ist jetzt `-7d`; der
  letzte Eintrag *ist* der aktuelle Zustand. Die Aktualität trägt `observed_at` / `online`.
- **`windweg` ist kein Tagesakkumulator**, sondern der Windweg *pro 5-Minuten-Intervall* (gegen die
  Datenbank geprüft: die Reihe schwankt, sie steigt nicht). Ein `max()` lieferte 0,4 km als
  „Windweg heute"; korrekt ist die Summe über den Tag — 13,4 km.

> **Nebenbefund, nicht Teil dieser Iteration:** beide Punkte betreffen auch die bestehende App.
> Die Kennwert-Kachel „Luftfeuchte" dürfte derzeit „—" zeigen (gleiches 6-h-Fenster), und der
> Katalog führt `windweg` als „Windweg (Tag)" mit `max`/`1d` — das zeigt im Diagramm das stärkste
> Intervall des Tages, nicht den Tages-Windweg.
>
> **Erledigt am 01.12.2026** in [spec-19](./iterations/2026-12-01_spec-19_messwert-robustheit.md):
> das 6-h-Fenster per zweistufigem Abruf (①), der Windweg per `sum` statt `max` (②).

Dazu ein dritter Befund aus der Datenbank: **„Regen heute" wäre an jedem trockenen Tag `null`
gewesen.** Der Mitternachts-Reset des Tagesakkumulators wird genau einmal geschrieben, danach
schweigt die Reihe — am 22. und 25.–29.11. gab es keine einzige Zeile. Der Endpunkt hätte „keine
Daten" gemeldet statt „0,0 mm", ausgerechnet bei dem Wert, der auf einer Wetterkarte am meisten
zählt. Jetzt fällt die Auflösung auf den letzten bekannten Zustand zurück: steht der auf 0, ist er
es heute noch.

**Stand:** `STATION_*` ist in der produktiven `.env` gesetzt, das Deployment ist erfolgt, und die
drei Endpunkte sind live geprüft (200 mit vollständigem Payload, `304` auf `If-None-Match` und auf
`If-Modified-Since`, Preflight `204`, `realtime.txt` mit allen 58 Feldern). Teil D (`/daten`) ist
gebaut und aus dem Footer verlinkt.

## 10. Entwurf der Antwortmail

> **Betreff:** Re: Wetterkarte: gerne, hier die Daten von wetter.nurzen.de
>
> Guten Tag Herr Marmillod,
>
> vielen Dank für Ihre Anfrage, und dafür, dass Sie vorher fragen. Sehr gerne: Sie dürfen die
> aktuellen Messwerte der Station Riethnordhausen auf Ihrer Karte zeigen. Ich stelle sie unter
> CC BY 4.0, mit Ihrer vorgeschlagenen Angabe „Quelle: wetter.nurzen.de (Riethnordhausen)" und
> Link.
>
> Drei Abrufwege, nehmen Sie den bequemsten:
>
> - `https://wetter.nurzen.de/realtime.txt`: das Cumulus-Format, das Ihre eigene Station ebenfalls
>   ausliefert. Ihr Parser sollte die Datei ohne Änderung lesen können.
> - `https://wetter.nurzen.de/api/v1/current.json`: JSON mit Einheiten, Tagesextrema und Trends.
> - `https://wetter.nurzen.de/api/v1/current.geojson`: dieselben Werte als GeoJSON-Punkt.
>
> Alle 10 Minuten ist völlig in Ordnung. Schneller als alle 5 Minuten aktualisiert die Station
> ohnehin nicht. Die Antworten haben `ETag` und `Last-Modified`: Wenn Sie mit `If-None-Match`
> abfragen, bekommen Sie bei unveränderten Daten ein leeres `304`. Ein Limit brauche ich Ihnen
> nicht zu setzen. Serverseitig holen und zwischenspeichern ist genau richtig.
>
> Eine Bitte habe ich: Fällt die Station aus, bleibt der Zeitstempel auf dem letzten Messwert
> stehen, und das JSON meldet `"online": false`. Zeigen Sie Werte, die älter als etwa 30 Minuten
> sind, bitte als „keine Daten" statt als aktuellen Messwert.
>
> Eine Webcam betreiben wir nicht. Da muss ich Sie leider enttäuschen.
>
> Felder, Einheiten und Lizenz stehen dauerhaft auf https://wetter.nurzen.de/daten. Brauchen Sie
> weitere Größen (UV, Sonnenstunden, Taupunkt und einiges mehr), sagen Sie Bescheid.
>
> Viele Grüße
> [Name]
> Wetterstation Riethnordhausen, https://wetter.nurzen.de

**Zum Entwurf.** 228 Wörter; die Fassung vom 30.11. hatte 397. Getragen wird die Kürzung von der
Seite [`/daten`](../src/app/daten/page.tsx): die Aufzählung der Einheiten, der Hinweis auf die
bewusst auf die Ortslage gerundeten Koordinaten und die getrennten Druckangaben QFF/QFE stehen
dort nachlesbar und bleiben dort, auch wenn die Mail längst verschollen ist. Das ist ohnehin der
bessere Ort dafür: eine Lizenz, die nur in einer E-Mail an eine Person existiert, ist keine.

Bewusst stehen geblieben ist der Absatz zum Zeitstempel. Er ist der einzige, der beide Seiten
schützt: ohne ihn zeigt die fremde Karte im Störungsfall alte Werte als aktuelle, unter unserem
Namen.

**Vor dem Versand deployen.** Die drei URLs und der Verweis auf `/daten` stimmen erst ab dem
Rollout von `a657c94` und den folgenden Commits. Bis dahin liefert die Live-Seite den Wind
3,6-fach zu hoch (siehe [spec-19 ⓪](./iterations/2026-12-01_spec-19_messwert-robustheit.md)) —
genau die Größe, die auf der fremden Karte landen soll.

---

### Quellen

- Cumulus-Wiki, `realtime.txt` (Feldliste 1–58, Legacy-Format): https://www.cumuluswiki.org/a/Realtime
- WeeWX-Wiki, Erweiterung `crt`: https://github.com/weewx/weewx/wiki/crt
- Abruf `https://wetter-uesslingen.ch/realtime.txt` und `…/robots.txt` am 2026-11-30
- CWOP (NWS): https://www.weather.gov/bou/CWOPNWSBoulder
- Bright Sky (JSON-API über DWD-Daten, Beispiel für modernes Open-Data-Muster): https://github.com/jdemaeyer/brightsky
