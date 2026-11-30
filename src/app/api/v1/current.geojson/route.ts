import { getPublicObservation } from "@/lib/public-data";
import { buildCurrentGeoJson, snapshotIdentity } from "@/lib/public-format";
import {
  publicErrorBody,
  publicErrorStatus,
  publicOptions,
  publicResponse,
} from "@/lib/public-http";
import { licenseMeta, stationMeta } from "@/lib/station";

/**
 * spec-18 C — GET /api/v1/current.geojson
 *
 * The same snapshot as one GeoJSON `Feature` (RFC 7946): a map library can add
 * this URL as a layer without writing a parser.
 *
 * Needs published coordinates (`STATION_LAT` / `STATION_LON`). Without them the
 * route answers 503 instead of inventing a position — a weather station plotted
 * at a made-up point is worse than no station on the map.
 */

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(req: Request): Promise<Response> {
  try {
    const observation = await getPublicObservation();
    const station = stationMeta();
    const feature = buildCurrentGeoJson(
      observation,
      station,
      licenseMeta(station),
      new Date(),
    );

    if (!feature) {
      return Response.json(
        {
          error: "no_coordinates",
          detail:
            "Station coordinates are not configured (STATION_LAT / STATION_LON).",
        },
        {
          status: 503,
          headers: {
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        },
      );
    }

    return publicResponse(
      req,
      JSON.stringify(feature, null, 2) + "\n",
      "application/geo+json; charset=utf-8",
      observation.observedAt,
      // `generated_at` lives in properties — tag the snapshot, not the clock.
      snapshotIdentity(feature.properties as Record<string, unknown>),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[api/v1/current.geojson] query failed:", message);
    const status = publicErrorStatus(error);
    return Response.json(publicErrorBody(status), {
      status,
      headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" },
    });
  }
}

export async function OPTIONS(): Promise<Response> {
  return publicOptions();
}
