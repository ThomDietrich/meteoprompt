import { getPublicObservation } from "@/lib/public-data";
import { buildCurrentJson, snapshotIdentity } from "@/lib/public-format";
import {
  publicErrorBody,
  publicErrorStatus,
  publicOptions,
  publicResponse,
} from "@/lib/public-http";
import { licenseMeta, stationMeta } from "@/lib/station";

/**
 * spec-18 A — GET /api/v1/current.json
 *
 * The station's current readings for anyone who wants to show them: units,
 * timestamps, station metadata and licence travel inside the payload, so a
 * consumer needs nothing but this URL. Versioned path — field names only ever
 * get added within v1.
 */

// Live values, read per request from the cached snapshot — never prerendered,
// so `next build` needs no database (Gate A).
export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(req: Request): Promise<Response> {
  try {
    const observation = await getPublicObservation();
    const station = stationMeta();
    const payload = buildCurrentJson(
      observation,
      station,
      licenseMeta(station),
      new Date(),
    );
    return publicResponse(
      req,
      JSON.stringify(payload, null, 2) + "\n",
      "application/json; charset=utf-8",
      observation.observedAt,
      // Tag the snapshot, not the clock inside `generated_at`.
      snapshotIdentity(payload),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[api/v1/current.json] query failed:", message);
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
