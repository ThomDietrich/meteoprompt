import type { Metadata } from "next";
import Link from "next/link";

import {
  REALTIME_FIELD_COUNT,
  REALTIME_NOT_PROVIDED,
  STALE_AFTER_S,
  UNITS,
  UPDATE_INTERVAL_S,
} from "@/lib/public-format";
import { siteName } from "@/lib/site";
import { licenseMeta, stationMeta } from "@/lib/station";

/**
 * `/daten` — the public "you may use these readings" page (spec-18, Teil D).
 *
 * The reason this page exists: the request that started all of this said
 * "because your site carries no re-use permission". An e-mail answers that for
 * one person; this page answers it for everyone who comes after, and binds the
 * terms to the data rather than to a conversation.
 *
 * Deliberately DB-free. It documents the endpoints, it does not mirror them —
 * so it keeps working (and keeps stating the licence) even while InfluxDB is
 * unreachable. Everything factual is read from the same constants the payloads
 * are built from, so the page cannot drift away from what is actually served.
 */
export const dynamic = "force-dynamic";

export function generateMetadata(): Metadata {
  const name = siteName();
  return {
    title: `Daten & Nutzung – ${name}`,
    description:
      "Die Messwerte dieser Wetterstation stehen unter CC BY 4.0 frei zur " +
      "Verfügung: JSON, GeoJSON und Cumulus-realtime.txt, mit Abrufhinweisen.",
    alternates: {
      types: {
        "application/json": "/api/v1/current.json",
        "application/geo+json": "/api/v1/current.geojson",
      },
    },
  };
}

/**
 * Display-only German labels for the published field names. Purely cosmetic —
 * the authoritative list is `UNITS` below, which is the very map the JSON
 * payload is built from. A field without a label here still renders.
 */
const FIELD_LABELS: Record<string, string> = {
  temperature: "Lufttemperatur",
  apparent_temperature: "Gefühlte Temperatur",
  dew_point: "Taupunkt",
  heat_index: "Hitzeindex",
  humidex: "Humidex",
  wind_chill: "Windchill",
  humidity: "Relative Luftfeuchte",
  wind_speed: "Windgeschwindigkeit",
  wind_gust: "Böe",
  wind_direction: "Windrichtung",
  wind_run: "Windweg (heute)",
  pressure_qff: "Luftdruck auf Meereshöhe (QFF)",
  pressure_qfe: "Luftdruck an der Station (QFE)",
  rain_today: "Niederschlag heute",
  rain_rate: "Regenrate",
  rain_last_hour: "Niederschlag letzte Stunde",
  rain_week: "Niederschlag 7 Tage",
  rain_month: "Niederschlag 30 Tage",
  rain_yesterday: "Niederschlag gestern",
  solar_radiation: "Globalstrahlung",
  solar_radiation_max: "Globalstrahlung Tagesmaximum",
  uv_index: "UV-Index",
  sunshine_today: "Sonnenscheindauer heute",
  evapotranspiration_today: "Evapotranspiration heute",
  cloud_base: "Wolkenuntergrenze",
};

const ENDPOINTS = [
  {
    path: "/api/v1/current.json",
    format: "JSON",
    note: "Primärformat: alle Werte mit Zeitstempel, Einheiten, Tagesextrema und 3-Stunden-Trends.",
  },
  {
    path: "/api/v1/current.geojson",
    format: "GeoJSON",
    note: "Dieselben Werte als Feature mit Punktgeometrie — direkt in Leaflet, MapLibre oder OpenLayers ladbar.",
  },
  {
    path: "/realtime.txt",
    format: "Cumulus",
    note: `Das klassische Austauschformat der Hobby-Wetterszene: eine Zeile, ${REALTIME_FIELD_COUNT} durch Leerzeichen getrennte Felder.`,
  },
] as const;

const card =
  "rounded-2xl border border-black/5 bg-white/80 px-6 py-8 shadow-sm backdrop-blur sm:px-8 dark:border-white/10 dark:bg-slate-900/60";
const h2 = "text-base font-semibold text-brand-ink dark:text-slate-100";
const body = "text-sm leading-relaxed text-slate-700 dark:text-slate-300";
const link =
  "font-medium text-brand-blue underline-offset-2 hover:underline dark:text-sky-300";
const code =
  "rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[13px] text-slate-800 dark:bg-slate-800 dark:text-slate-200";

export default function DatenPage() {
  const station = stationMeta();
  const license = licenseMeta(station);

  /** Absolute for copy-and-paste when the station URL is configured. */
  const shown = (path: string) =>
    station.url ? `${station.url.replace(/\/$/, "")}${path}` : path;

  const updateMinutes = Math.round(UPDATE_INTERVAL_S / 60);
  const staleMinutes = Math.round(STALE_AFTER_S / 60);
  // Pulled out so TypeScript narrows them for the toFixed() below.
  const lat = station.latitude;
  const lon = station.longitude;

  return (
    <main className="mx-auto max-w-4xl px-4 py-8 sm:px-6 sm:py-12">
      <article className={card}>
        <h1 className="text-2xl font-bold tracking-tight text-brand-ink dark:text-slate-100">
          Daten &amp; Nutzung
        </h1>
        <p className={`mt-4 ${body}`}>
          Die Messwerte dieser Station dürfen Sie weiterverwenden — auf einer
          eigenen Karte, in einer Auswertung, in einem Projekt. Sie müssen
          niemanden um Erlaubnis bitten; diese Seite ist die Erlaubnis.
        </p>

        {/* ── Lizenz ─────────────────────────────────────────────────────── */}
        <section className="mt-8">
          <h2 className={h2}>Lizenz</h2>
          <div className="mt-3 rounded-xl border border-brand-blue/20 bg-brand-blue/5 px-5 py-4 dark:border-sky-300/20 dark:bg-sky-300/5">
            <p className={body}>
              Alle hier veröffentlichten Messwerte stehen unter{" "}
              <a
                href={license.url}
                className={link}
                rel="license noopener noreferrer"
                target="_blank"
              >
                {license.name}
              </a>
              . Sie dürfen sie teilen und bearbeiten, auch kommerziell, solange
              Sie die Quelle nennen.
            </p>
            <p className={`mt-3 ${body}`}>
              Als Quellenangabe genügt:
              <br />
              <span className={`mt-1 inline-block ${code}`}>
                {license.attribution}
              </span>
            </p>
          </div>
        </section>

        {/* ── Endpunkte ──────────────────────────────────────────────────── */}
        <section className="mt-8">
          <h2 className={h2}>Die drei Abrufwege</h2>
          <p className={`mt-2 ${body}`}>
            Alle drei liefern denselben Messstand, nur anders verpackt. Nehmen
            Sie den, der zu Ihrem Werkzeug passt.
          </p>
          <ul className="mt-4 space-y-4">
            {ENDPOINTS.map((e) => (
              <li
                key={e.path}
                className="rounded-xl border border-black/5 px-5 py-4 dark:border-white/10"
              >
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <Link href={e.path} className={`${link} font-mono text-sm`}>
                    {shown(e.path)}
                  </Link>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium uppercase tracking-wide text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                    {e.format}
                  </span>
                </div>
                <p className={`mt-2 ${body}`}>{e.note}</p>
              </li>
            ))}
          </ul>
        </section>

        {/* ── Abrufhinweise ──────────────────────────────────────────────── */}
        <section className="mt-8">
          <h2 className={h2}>Abruf und Aktualisierung</h2>
          <dl className={`mt-3 space-y-3 ${body}`}>
            <div>
              <dt className="font-medium text-brand-ink dark:text-slate-100">
                Wie oft sich die Werte ändern
              </dt>
              <dd>
                Die Station meldet alle {updateMinutes} Minuten. Häufiger
                abzufragen bringt nichts Neues.
              </dd>
            </div>
            <div>
              <dt className="font-medium text-brand-ink dark:text-slate-100">
                Empfohlenes Abrufintervall
              </dt>
              <dd>
                Alle 5 bis 10 Minuten, gerne serverseitig mit eigenem
                Zwischenspeicher. Ein Limit gibt es nicht — bitte gehen Sie
                trotzdem sparsam damit um.
              </dd>
            </div>
            <div>
              <dt className="font-medium text-brand-ink dark:text-slate-100">
                Bedingte Abfragen
              </dt>
              <dd>
                Jede Antwort trägt <code className={code}>ETag</code> und{" "}
                <code className={code}>Last-Modified</code>. Fragen Sie mit{" "}
                <code className={code}>If-None-Match</code> und Sie bekommen bei
                unveränderten Daten ein <code className={code}>304</code> ohne
                Rumpf.
              </dd>
            </div>
            <div>
              <dt className="font-medium text-brand-ink dark:text-slate-100">
                Veraltete Werte erkennen
              </dt>
              <dd>
                Fällt die Station aus, bleibt{" "}
                <code className={code}>observed_at</code> ehrlich stehen und{" "}
                <code className={code}>online</code> wird{" "}
                <code className={code}>false</code> — die Antwort bleibt
                trotzdem <code className={code}>200</code>. Bitte zeigen Sie
                Werte, die älter als {staleMinutes} Minuten sind, lieber als
                „keine Daten" an als als aktuellen Messwert.
              </dd>
            </div>
            <div>
              <dt className="font-medium text-brand-ink dark:text-slate-100">
                Einbindung im Browser
              </dt>
              <dd>
                <code className={code}>Access-Control-Allow-Origin: *</code> für
                GET, HEAD und OPTIONS. Ein Schlüssel ist nicht nötig.
              </dd>
            </div>
          </dl>
        </section>

        {/* ── Station ────────────────────────────────────────────────────── */}
        <section className="mt-8">
          <h2 className={h2}>Die Station</h2>
          <dl className={`mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-[auto_1fr] ${body}`}>
            <dt className="font-medium text-brand-ink dark:text-slate-100">
              Name
            </dt>
            <dd>{station.name}</dd>
            {lat != null && lon != null ? (
              <>
                <dt className="font-medium text-brand-ink dark:text-slate-100">
                  Lage
                </dt>
                <dd>
                  {/* Fixed decimals so a round value reads as a coordinate
                      ("11.000"), not as a bare integer ("11"). */}
                  {lat.toFixed(3)}, {lon.toFixed(3)}
                  {station.elevationM != null
                    ? ` · ${station.elevationM} m ü. NHN`
                    : ""}
                  <span className="block text-slate-500 dark:text-slate-400">
                    Bewusst auf die Ortslage gerundet, nicht auf den
                    Sensorstandort.
                  </span>
                </dd>
              </>
            ) : null}
            <dt className="font-medium text-brand-ink dark:text-slate-100">
              Zeitzone
            </dt>
            <dd>
              {station.timeZone} — Tageswerte wie „Niederschlag heute" beziehen
              sich auf diesen Kalendertag.
            </dd>
            {station.hardware ? (
              <>
                <dt className="font-medium text-brand-ink dark:text-slate-100">
                  Technik
                </dt>
                <dd>{station.hardware}</dd>
              </>
            ) : null}
          </dl>
        </section>

        {/* ── Felder ─────────────────────────────────────────────────────── */}
        <section className="mt-8">
          <h2 className={h2}>Gelieferte Größen</h2>
          <p className={`mt-2 ${body}`}>
            Die Einheiten stehen zusätzlich in jeder JSON-Antwort unter{" "}
            <code className={code}>units</code>, damit Sie sie nicht von hier
            abschreiben müssen. Ein Wert, der gerade nicht vorliegt, ist{" "}
            <code className={code}>null</code> — nie <code className={code}>0</code>.
          </p>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-black/10 dark:border-white/10">
                  <th scope="col" className="py-2 pr-4 font-semibold text-brand-ink dark:text-slate-100">
                    Feld
                  </th>
                  <th scope="col" className="py-2 pr-4 font-semibold text-brand-ink dark:text-slate-100">
                    Größe
                  </th>
                  <th scope="col" className="py-2 font-semibold text-brand-ink dark:text-slate-100">
                    Einheit
                  </th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(UNITS).map(([field, unit]) => (
                  <tr
                    key={field}
                    className="border-b border-black/5 last:border-0 dark:border-white/5"
                  >
                    <td className="py-1.5 pr-4 align-top">
                      <code className="font-mono text-[13px] text-slate-700 dark:text-slate-300">
                        {field}
                      </code>
                    </td>
                    <td className="py-1.5 pr-4 align-top text-slate-700 dark:text-slate-300">
                      {FIELD_LABELS[field] ?? "—"}
                    </td>
                    <td className="py-1.5 align-top text-slate-600 dark:text-slate-400">
                      {unit || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className={`mt-3 ${body}`}>
            Dazu kommen in der JSON-Antwort die Tagesextrema samt Uhrzeit
            (<code className={code}>today</code>) und die Veränderung der
            letzten drei Stunden (<code className={code}>trend_3h</code>).
          </p>
        </section>

        {/* ── realtime.txt ───────────────────────────────────────────────── */}
        <section className="mt-8">
          <h2 className={h2}>Hinweise zu realtime.txt</h2>
          <p className={`mt-2 ${body}`}>
            Die Datei folgt dem klassischen Cumulus-Layout mit{" "}
            {REALTIME_FIELD_COUNT} Feldern, wie es auch die WeeWX-Erweiterung{" "}
            <code className={code}>crt</code> schreibt. Wind in km/h, Temperatur
            in °C, Druck in hPa auf Meereshöhe, Niederschlag in mm — die
            Einheiten stehen zur Sicherheit in den Feldern 14 bis 17.
          </p>
          <p className={`mt-3 ${body}`}>
            Das Format kennt kein „fehlt". Diese Felder liefern wir nicht und
            tragen dort die neutrale <code className={code}>0</code> ein:
          </p>
          <ul className={`mt-2 list-disc space-y-1 pl-5 ${body}`}>
            {REALTIME_NOT_PROVIDED.map((f) => (
              <li key={f.field}>
                Feld {f.field} (<code className={code}>{f.name}</code>) — {f.why}
              </li>
            ))}
          </ul>
          <p className={`mt-3 ${body}`}>
            Wer genaue Werte braucht, sollte deshalb die JSON-Variante nehmen:
            dort steht <code className={code}>null</code>, wo nichts vorliegt.
          </p>
        </section>

        {/* ── Kontakt ────────────────────────────────────────────────────── */}
        <section className="mt-8 border-t border-black/5 pt-6 dark:border-white/10">
          <h2 className={h2}>Fragen?</h2>
          <p className={`mt-2 ${body}`}>
            Brauchen Sie ein anderes Format oder eine Größe, die hier fehlt?
            Schreiben Sie gerne — die Kontaktdaten stehen im{" "}
            <Link href="/impressum" className={link}>
              Impressum
            </Link>
            .
          </p>
        </section>
      </article>
    </main>
  );
}
