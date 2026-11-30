# Externe Datenbereitstellung — Vorschlag

**Status:** Vorschlag (noch nicht umgesetzt) · **Stand:** 2026-11-30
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
{
  "station": {
    "id": "riethnordhausen",
    "name": "Wetterstation Riethnordhausen",
    "url": "https://wetter.nurzen.de",
    "latitude": 51.123,            // Genauigkeit siehe §7
    "longitude": 10.987,
    "elevation_m": 180,
    "timezone": "Europe/Berlin",
    "hardware": "Ventus W830 · WeeWX → Home Assistant → InfluxDB"
  },
  "license": {
    "name": "CC BY 4.0",
    "url": "https://creativecommons.org/licenses/by/4.0/deed.de",
    "attribution": "Quelle: wetter.nurzen.de (Riethnordhausen)"
  },
  "observed_at": "2026-11-30T20:10:00+01:00",  // Zeitpunkt der Messung
  "generated_at": "2026-11-30T20:12:03+01:00", // Zeitpunkt der Antwort
  "update_interval_s": 300,
  "suggested_poll_interval_s": 300,
  "online": true,                  // false, wenn die letzte Messung zu alt ist
  "units": {
    "temperature": "°C", "humidity": "%", "wind_speed": "m/s", "wind_direction": "°",
    "pressure": "hPa", "rain": "mm", "rain_rate": "mm/h", "solar_radiation": "W/m²",
    "sunshine": "h", "cloud_base": "m"
  },
  "current": {
    "temperature": 5.4,
    "apparent_temperature": 3.9,
    "dew_point": 4.3,
    "humidity": 93,
    "wind_speed": 1.2,
    "wind_gust": 2.4,
    "wind_direction": 25,
    "wind_direction_compass": "NNE",
    "pressure_qff": 1029.5,        // auf Meereshöhe reduziert — das Vergleichsmaß
    "pressure_qfe": 1007.2,        // Stationsdruck
    "rain_today": 0.0,
    "rain_rate": 0.0,
    "rain_last_hour": 0.0,
    "solar_radiation": 0,
    "uv_index": 0,
    "sunshine_today": 0.4,
    "cloud_base": 138
  },
  "today": {
    "temperature_min": 1.6, "temperature_min_at": "2026-11-30T00:00:00+01:00",
    "temperature_max": 7.2, "temperature_max_at": "2026-11-30T14:50:00+01:00",
    "wind_gust_max": 11.3, "wind_gust_max_at": "2026-11-30T15:52:00+01:00",
    "pressure_qff_min": 1028.1, "pressure_qff_max": 1031.0
  }
}
```

Regeln: fehlende Werte sind `null` (nie `0`), Zeitstempel ISO 8601 mit Offset, Feldnamen stabil,
neue Felder dürfen dazukommen — entfernt oder umbenannt wird nur mit neuer Version `/api/v2/`.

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
| 14–17 | Einheitenkennungen | `km/h` (bzw. `m/s`), `C`, `hPa`, `mm` |
| 18 | Windweg heute | `wind_run` |
| 19 | Druck-Trend 3 h | berechnet aus `barometer` |
| 20 | Regen Monat | vorhandene `rainMonth`-Logik |
| 21 | Regen Jahr | berechnet (gleiche Methode seit 1. Januar) |
| 22 | Regen gestern | berechnet |
| 23–24 | Innentemperatur/-feuchte | `indoor_temperature`, `indoor_humidity` — **Entscheidung §7** |
| 25 | Windchill | `wind_chill` |
| 26 | Temperatur-Trend 3 h | berechnet |
| 27–30 | Tagesmax/-min Temperatur + Zeiten | `outdoor_temp_daily_max/_min` + `_zeitpunkt`-Serien |
| 31–32 | Tagesmax Wind + Zeit | berechnet |
| 33–34 | Tagesmax Böe + Zeit | `wind_gust_daily_max` + `_zeitpunkt` |
| 35–38 | Tagesmax/-min Druck + Zeiten | berechnet aus `barometer` |
| 39–40 | Version / Build | `1.9.4` / `1099` (crt-Konvention) |
| 41 | Böe aktuell | `wind_gust` |
| 42–43 | Hitzeindex, Humidex | `heat_index`, `humidex` |
| 44 | UV-Index | `uv_index` |
| 45 | Evapotranspiration heute | `evapotranspiration` |
| 46 | Solarstrahlung | `solar_radiation` |
| 47 | mittlere Windrichtung ° | `wind_direction` |
| 48 | Regen letzte Stunde | `rain_1h` |
| 49 | Zambretti-Vorhersagenummer | **nicht vorhanden** → `0` |
| 50 | Tageslicht-Flag | aus der vorhandenen Tageslängen-Berechnung |
| 51 | Sensorkontakt verloren | aus `connection` (Stations-Verbindung) |
| 52 | mittlere Windrichtung Kompass | abgeleitet |
| 53–54 | Wolkenuntergrenze + Einheit | `cloud_base`, `m` |
| 55 | gefühlte Temperatur | `apparent_temperature` |
| 56 | Sonnenstunden heute | `sunshine_duration` |
| 57 | theoret. max. Solarstrahlung | `max_solar_radiation` |
| 58 | „Sonne scheint"-Flag | abgeleitet |

**Zwei Fallstricke, die unbedingt in die Umsetzung müssen:**

1. **Wind ist bei uns m/s, nicht km/h.** Die InfluxDB-/HA-Einheitenkennung „km/h" ist veraltet, die
   Werte sind durchgängig m/s (WeeWX `METRICWX`). Seine eigene Datei deklariert `km/h`. Also:
   entweder umrechnen (×3.6) und `km/h` in Feld 14 schreiben, oder m/s lassen und `m/s`
   deklarieren. **Empfehlung: umrechnen auf km/h**, weil das für eine Karte im deutschsprachigen
   Raum die erwartete Einheit ist und sein Parser das Feld ohnehin ausliest. Im JSON bleibt m/s mit
   expliziter `units`-Angabe.
2. **Luftdruck: QFF, nicht QFE.** Unsere Kennwert-Kachel „Luftdruck" zeigt `pressure` = QFE
   (Stationsdruck). Für eine Karte, die mit amtlichen Messnetzen verglichen wird, ist der auf
   Meereshöhe reduzierte Wert (`barometer`, QFF) der richtige — sonst steht unsere Station dort
   systematisch zu tief. Das JSON liefert beide getrennt und benannt.

## 7. Offene Entscheidungen (die brauche ich von dir)

1. **Koordinaten-Genauigkeit.** Für die Karte braucht er Lat/Lon. Die Station steht im Garten —
   auf 5 Nachkommastellen ist das die Hausadresse. Vorschlag: **3 Nachkommastellen** (≈ 100 m)
   oder bewusst die Ortsmitte Riethnordhausen. Werte gehören in `.env`
   (`STATION_LAT`, `STATION_LON`, `STATION_ELEVATION_M`), nicht ins öffentliche Repo.
   *Randnotiz:* in `src/lib/flux.ts:983` steht bereits `STATION_LAT_DEG = 51.08183` fest im
   (öffentlichen) Code — für die Tageslänge. Ein Breitengrad allein ist eine Linie, keine Adresse,
   aber zusammen mit einer veröffentlichten Länge wäre es eine. Der Kommentar dort sieht die
   Auslagerung in Deployment-Config ohnehin vor; das würde ich bei dieser Gelegenheit mitnehmen.
2. **Innenwerte veröffentlichen?** Felder 23/24 (`indoor_temperature`, `indoor_humidity`) sind
   Wohnraumdaten. Vorschlag: **nicht** ausliefern (`0` bzw. `null`). Kein Kartendienst zeigt sie.
3. **Lizenz.** Vorschlag **CC BY 4.0** — deckt genau das ab, was er anbietet (Quellenangabe +
   Link), ist international verständlich und bindet auch alle Nachnutzer nach ihm.
4. **Webcam?** Punkt 3 seiner Mail kann ich nicht beantworten — gibt es eine, und soll sie verlinkt
   werden? (Falls ja: eigene stabile Standbild-URL + Nutzungshinweis, nicht der Live-Stream.)
5. **Umfang jetzt.** Minimal wäre A + D (JSON + Datenseite). B (`realtime.txt`) ist der Teil, der
   *ihm* die Arbeit abnimmt. C (GeoJSON) ist danach fast geschenkt.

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

## 9. Aufwand und nächster Schritt

Grobe Einschätzung als eigene Iteration (`spec-18`):

| Teil | Aufwand |
|---|---|
| A — JSON-Endpunkt inkl. Cache-Layer, ETag, CORS, Stationsmetadaten aus `.env` | der Hauptteil |
| B — `realtime.txt` (die abgeleiteten Felder 19–22, 26, 31–38 sind die eigentliche Arbeit) | mittel |
| C — GeoJSON | gering (Projektion derselben Daten) |
| D — Seite `/daten` + Footer-Link | gering |

Das Verifikations-Gate bleibt unverändert (`typecheck`, `build`, `test`); Feldformatierung und
Einheitenumrechnung sind reine Funktionen und gehören unter `test/`.

**Reihenfolge-Vorschlag:** erst A + D (damit die Freigabe öffentlich dokumentiert ist), dann B,
dann C. Antwortmail kann sofort raus — mit der Zusage und dem Hinweis, dass die URLs in Kürze
folgen.

## 10. Entwurf der Antwortmail

> **Betreff:** Re: Wetterkarte — gerne, hier die Daten von wetter.nurzen.de
>
> Guten Tag Herr Marmillod,
>
> vielen Dank für Ihre Anfrage — und dafür, dass Sie vorher fragen. Sehr gerne: Sie dürfen die
> aktuellen Messwerte der Station Riethnordhausen auf Ihrer Karte zeigen.
>
> **Zu Ihren Fragen:**
>
> **1. Nutzung:** Ja, mit der von Ihnen vorgeschlagenen Quellenangabe „Quelle: wetter.nurzen.de
> (Riethnordhausen)" und Link. Ich stelle die Werte ausdrücklich unter CC BY 4.0 — damit ist die
> Freigabe auch schriftlich dokumentiert und nicht an eine E-Mail gebunden.
>
> **2. Abrufdatei:** Ich richte Ihnen zwei Varianten ein, suchen Sie sich die bequemere aus:
>
> - `https://wetter.nurzen.de/realtime.txt` — exakt das Cumulus-/WeeWX-Format, das Ihre eigene
>   Station unter wetter-uesslingen.ch/realtime.txt ausliefert. Ihr vorhandener Parser sollte die
>   Datei also unverändert lesen können. Wind in km/h, Temperatur °C, Druck hPa (auf Meereshöhe
>   reduziert, QFF), Regen mm.
> - `https://wetter.nurzen.de/api/v1/current.json` — JSON mit Zeitstempel, expliziten Einheiten,
>   Stationskoordinaten und Lizenzangabe in der Antwort; zusätzlich Tagesminimum/-maximum.
>   Auf Wunsch gibt es dieselben Daten auch als GeoJSON-Feature zum direkten Einbinden in die Karte.
>
> **Abrufintervall:** Alle 10 Minuten ist völlig in Ordnung — alle 5 Minuten ebenfalls, denn
> schneller aktualisiert die Station ohnehin nicht. Die Antworten tragen `ETag` und
> `Last-Modified`; wenn Sie mit `If-None-Match` abfragen, bekommen Sie bei unveränderten Daten ein
> schlankes `304`. Ein Limit brauche ich Ihnen nicht zu setzen. Ihr Vorgehen — serverseitig holen,
> zwischenspeichern, Besucher greifen nie direkt zu — ist genau richtig.
>
> Ein Hinweis noch: Sollte die Station einmal ausfallen, bleibt der Zeitstempel ehrlich stehen und
> das JSON meldet `"online": false`. Bitte zeigen Sie Werte, die älter als etwa 30 Minuten sind,
> lieber als „keine Daten" an als als aktuellen Messwert.
>
> **3. Webcam:** [BITTE AUSFÜLLEN — ja, Standbild-URL …/ derzeit keine]
>
> Die URLs sind in den nächsten Tagen erreichbar; ich melde mich kurz, sobald sie live sind. Falls
> Sie ein anderes Format oder zusätzliche Größen brauchen (UV, Sonnenstunden, Taupunkt,
> Evapotranspiration und einiges mehr liegen vor), sagen Sie einfach Bescheid.
>
> Viele Grüße
> [Name]
> Wetterstation Riethnordhausen — https://wetter.nurzen.de

---

### Quellen

- Cumulus-Wiki, `realtime.txt` (Feldliste 1–58, Legacy-Format): https://www.cumuluswiki.org/a/Realtime
- WeeWX-Wiki, Erweiterung `crt`: https://github.com/weewx/weewx/wiki/crt
- Abruf `https://wetter-uesslingen.ch/realtime.txt` und `…/robots.txt` am 2026-11-30
- CWOP (NWS): https://www.weather.gov/bou/CWOPNWSBoulder
- Bright Sky (JSON-API über DWD-Daten, Beispiel für modernes Open-Data-Muster): https://github.com/jdemaeyer/brightsky
