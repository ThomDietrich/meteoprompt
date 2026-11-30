import { getPublicObservation } from "@/lib/public-data";
import { buildRealtimeTxt } from "@/lib/public-format";
import {
  publicErrorBody,
  publicErrorStatus,
  publicOptions,
  publicResponse,
} from "@/lib/public-http";
import { stationMeta } from "@/lib/station";

/**
 * spec-18 B — GET /realtime.txt
 *
 * The Cumulus `realtime.txt` layout (58 space-separated fields), the format the
 * hobby-weather world has read for twenty years and the one WeeWX emits through
 * its `crt` extension. Serving it means a site that already displays another
 * station needs no new code at all — only our URL.
 *
 * Units are declared in the file itself (fields 14–17): km/h, C, hPa, mm.
 * Pressure is QFF (reduced to mean sea level), the value comparable with other
 * stations on a map. Fields this station cannot fill carry the format's neutral
 * `0` and are listed in `REALTIME_NOT_PROVIDED`.
 */

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(req: Request): Promise<Response> {
  try {
    const observation = await getPublicObservation();
    const body = buildRealtimeTxt(observation, stationMeta(), new Date());
    return publicResponse(
      req,
      body,
      "text/plain; charset=utf-8",
      observation.observedAt,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[realtime.txt] query failed:", message);
    const status = publicErrorStatus(error);
    return new Response(`error: ${publicErrorBody(status).error}\n`, {
      status,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }
}

export async function OPTIONS(): Promise<Response> {
  return publicOptions();
}
