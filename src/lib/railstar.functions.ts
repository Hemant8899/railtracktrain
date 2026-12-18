import { createServerFn } from "@tanstack/react-start";
import { getRailstarApiKey, getRailstarRateGuard } from "./railstar-runtime-env";
import { z } from "zod";
import type { Train, Station } from "./train-data";
import { trainNumberSchema } from "./train-search";

const API_BASE = "https://railway-engine.apkscope.workers.dev";
const inputSchema = z.object({ number: trainNumberSchema, date: z.iso.date(), liveOnly: z.boolean().optional(), viaCloudflare: z.boolean().optional() });

export type LiveResult = {
  train: Train | null;
  error: string | null;
  status: number;
  code: string | null;
};

type JsonRecord = Record<string, unknown>;
const envelopeSchema = z.object({
  status: z.string(),
  data: z.unknown().optional(),
  error: z.object({ code: z.string().optional(), message: z.string().optional() }).nullable().optional(),
  meta: z.object({ generatedAt: z.string().optional(), source: z.string().optional() }).passthrough().optional(),
}).passthrough();

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}
function text(value: unknown, fallback = ""): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : fallback;
}
function num(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}
function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => text(item)).filter(Boolean) : [];
}
function findRows(value: unknown, depth = 0): unknown[] {
  if (depth > 8 || !value || typeof value !== "object") return [];
  const looksLikeStop = (item: unknown) => {
    const row = record(item);
    const station = record(row.station ?? row.location ?? row.stop);
    return Boolean(
      row.station || row.location || row.stop ||
      row.stationName || row.station_name || row.stationCode || row.station_code ||
      row.stopName || row.stop_name || row.stopCode || row.stop_code ||
      (row.name && (row.code || row.stationCode || row.station_code)) ||
      station.name || station.code || station.stationName || station.stationCode || station.station_name || station.station_code
    );
  };
  if (Array.isArray(value)) {
    if (value.length && value.some(looksLikeStop)) return value;
    for (const item of value) {
      const found = findRows(item, depth + 1);
      if (found.length) return found;
    }
    return [];
  }

  const obj = record(value);
  // Check common provider envelopes first so unrelated nested arrays are not selected.
  const preferredKeys = [
    "stations", "stops", "stationList", "station_list", "stopList", "stop_list",
    "route", "schedule", "timetable", "train", "data", "result", "results",
    "items", "records", "response", "payload",
  ];
  for (const key of preferredKeys) {
    if (obj[key] !== undefined) {
      const found = findRows(obj[key], depth + 1);
      if (found.length) return found;
    }
  }
  // Provider versions may wrap route data under an undocumented envelope key.
  // Search remaining nested values as a safe fallback.
  for (const [key, nested] of Object.entries(obj)) {
    if (preferredKeys.includes(key)) continue;
    const found = findRows(nested, depth + 1);
    if (found.length) return found;
  }
  return [];
}
function firstValue(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined && value !== null && value !== "");
}
function stationRecord(stop: JsonRecord): JsonRecord {
  return record(firstValue(stop.station, stop.location, stop.stop));
}
function haltValue(stop: JsonRecord, station: JsonRecord): boolean | undefined {
  const timetable = record(stop.timetable);
  const candidates: unknown[] = [
    stop.isHalt, stop.is_halt, stop.isStop, stop.is_stop,
    stop.stopsHere, stop.stops_here, stop.halt, stop.haltStatus, stop.halt_status,
    station.isHalt, station.is_halt, station.isStop, station.is_stop,
    station.stopsHere, station.stops_here, station.halt, station.haltStatus, station.halt_status,
    timetable.isHalt, timetable.is_halt, timetable.isStop, timetable.is_stop,
    timetable.halt, timetable.haltStatus, timetable.halt_status,
  ];
  for (const value of candidates) {
    if (typeof value === "boolean") return value;
    if (typeof value === "number" && (value === 0 || value === 1)) return value === 1;
    if (typeof value === "string") {
      const normalized = value.trim().toUpperCase().replace(/[\\s-]+/g, "_");
      if (["TRUE", "YES", "1", "HALT", "STOP", "STOPPING", "SCHEDULED_STOP"].includes(normalized)) return true;
      if (["FALSE", "NO", "0", "PASS", "PASSING", "NON_STOP", "NO_HALT", "SKIP", "SKIPPED"].includes(normalized)) return false;
    }
  }
  return undefined;
}

function mergeScheduleRows(routeRows: unknown[], scheduleRows: unknown[]): unknown[] {
  if (!routeRows.length || !scheduleRows.length) return routeRows;
  return routeRows.map((routeItem) => {
    const routeStop = record(routeItem);
    const routeStation = stationRecord(routeStop);
    const routeCode = text(routeStation.code ?? routeStation.stationCode ?? routeStation.station_code ?? routeStop.stationCode ?? routeStop.station_code ?? routeStop.code).toUpperCase();
    const routeName = text(routeStation.name ?? routeStation.stationName ?? routeStation.station_name ?? routeStop.stationName ?? routeStop.station_name ?? routeStop.name).trim().toLowerCase();
    const routeSequence = firstValue(routeStop.sequence, routeStop.stopSequence, routeStop.stop_sequence);
    const scheduleItem = scheduleRows.find((item) => {
      const stop = record(item);
      const station = stationRecord(stop);
      const code = text(station.code ?? station.stationCode ?? station.station_code ?? stop.stationCode ?? stop.station_code ?? stop.code).toUpperCase();
      const name = text(station.name ?? station.stationName ?? station.station_name ?? stop.stationName ?? stop.station_name ?? stop.name).trim().toLowerCase();
      const sequence = firstValue(stop.sequence, stop.stopSequence, stop.stop_sequence);
      return Boolean((routeCode && code === routeCode) || (routeSequence != null && sequence != null && String(routeSequence) === String(sequence)) || (routeName && name === routeName));
    });
    if (!scheduleItem) return routeItem;
    const scheduled = record(scheduleItem);
    const scheduledStation = stationRecord(scheduled);
    const routeTimetable = record(routeStop.timetable);
    const scheduleTimetable = record(scheduled.timetable);
    return {
      ...scheduled,
      ...routeStop,
      station: { ...scheduledStation, ...routeStation },
      timetable: { ...scheduleTimetable, ...routeTimetable },
      scheduledArrival: firstValue(routeStop.scheduledArrival, routeStop.scheduled_arrival, routeStop.arrivalTime, routeStop.arrival_time, routeStop.arrival, routeTimetable.arrival, routeStation.arrival, scheduled.scheduledArrival, scheduled.scheduled_arrival, scheduled.arrivalTime, scheduled.arrival_time, scheduled.arrival, scheduleTimetable.arrival, scheduledStation.arrival),
      scheduledDeparture: firstValue(routeStop.scheduledDeparture, routeStop.scheduled_departure, routeStop.departureTime, routeStop.departure_time, routeStop.departure, routeTimetable.departure, routeStation.departure, scheduled.scheduledDeparture, scheduled.scheduled_departure, scheduled.departureTime, scheduled.departure_time, scheduled.departure, scheduleTimetable.departure, scheduledStation.departure),
    };
  });
}
function formatTime(value: unknown): string {
  const raw = text(value);
  if (!raw) return "—";
  const iso = raw.match(/T(\d{2}:\d{2})/);
  if (iso?.[1]) return iso[1];
  return /^\d{2}:\d{2}/.test(raw) ? raw.slice(0, 5) : "—";
}
function journeyDay(value: unknown, startDate: string): number | undefined {
  const date = text(value).match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
  if (!date) return undefined;
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const current = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(start) && Number.isFinite(current)
    ? Math.max(1, Math.round((current - start) / 86_400_000) + 1)
    : undefined;
}
function mapError(code: string, message?: string): { message: string; status: number } {
  if (code === "INVALID_REQUEST" && /api.?key|x-api-key/i.test(message ?? "")) {
    return {
      message: "RailEngine API key is missing or invalid. Add RAILENGINE_API_KEY in Lovable Cloud Secrets.",
      status: 401,
    };
  }
  const errors: Record<string, { message: string; status: number }> = {
    INVALID_REQUEST: { message: "Invalid train number or journey date.", status: 400 },
    TRAIN_NOT_FOUND: { message: "Train not found for the selected journey date.", status: 404 },
    NOT_FOUND: { message: "Train not found for the selected journey date.", status: 404 },
    RATE_LIMITED: { message: "RailEngine request limit reached. Try again later.", status: 429 },
    UNAUTHORIZED: { message: "RailEngine API key is invalid. Check RAILENGINE_API_KEY in Lovable Cloud Secrets.", status: 401 },
    FORBIDDEN: { message: "RailEngine API access is not allowed.", status: 403 },
    PROVIDER_UNAVAILABLE: { message: "RailEngine data provider is temporarily unavailable.", status: 503 },
  };
  return errors[code] ?? { message: message || "Unable to fetch train information from RailEngine.", status: 503 };
}
type RailRequestResult = {
  response: { ok: boolean; status: number };
  body: z.infer<typeof envelopeSchema>;
};

// All RailEngine endpoints share one Durable Object cooldown so a provider 429
// stops status, route, and schedule traffic across every Worker isolate.
const routeScheduleCache = new Map<string, { expiresAt: number; result: RailRequestResult }>();
const routeScheduleInFlight = new Map<string, Promise<RailRequestResult>>();
const LIVE_STATUS_CACHE_TTL_MS = 15 * 1000;
const LIVE_STATUS_STALE_RETENTION_MS = 30 * 1000;
const ROUTE_CACHE_TTL_MS = 60 * 60 * 1000;
const SCHEDULE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const EMPTY_CACHE_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 90 * 1000;
const ROUTE_STALE_RETENTION_MS = 24 * 60 * 60 * 1000;
const SCHEDULE_STALE_RETENTION_MS = 48 * 60 * 60 * 1000;

type GuardCacheEntry = { result: RailRequestResult; freshUntil: number; retainUntil: number };
type GuardReply = {
  entry: GuardCacheEntry | null;
  fresh?: boolean;
  allowed?: boolean;
  reason?: "cooldown" | "inflight";
  retryAfterMs?: number;
};

async function callRateGuard(
  guard: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> },
  payload: Record<string, unknown>,
): Promise<GuardReply> {
  const response = await guard.fetch("https://railstar-rate-guard.internal", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`RailEngine shared cache returned HTTP ${response.status}`);
  return await response.json() as GuardReply;
}

function providerLimitedResult(): RailRequestResult {
  return {
    response: { ok: false, status: 429 },
    body: {
      status: "ERROR",
      data: null,
      error: {
        code: "PROVIDER_RATE_LIMITED",
        message: "RailEngine provider cooldown is active. Cached timetable data will be used when available.",
      },
    },
  };
}

async function railRequest(path: string, apiKey: string): Promise<RailRequestResult> {
  const isSchedule = path.includes("/schedule");
  const isRoute = path.includes("/route");
  const isLiveStatus = !isSchedule && !isRoute;
  // Status gets a very short shared cache; timetable endpoints keep their longer TTLs.
  const shouldCache = true;
  const cacheKey = path;
  const now = Date.now();

  if (shouldCache) {
    const cached = routeScheduleCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.result;
    if (cached) routeScheduleCache.delete(cacheKey);
    const pending = routeScheduleInFlight.get(cacheKey);
    if (pending) return pending;
  }

  const request = (async (): Promise<RailRequestResult> => {
    let guard: Awaited<ReturnType<typeof getRailstarRateGuard>> = undefined;
    let staleResult: RailRequestResult | undefined;
    let guardClaimed = false;

    if (shouldCache) {
      try {
        guard = await getRailstarRateGuard();
        if (guard) {
          const cached = await callRateGuard(guard, { action: "get", key: cacheKey });
          if (cached.entry?.result && cached.fresh) return cached.entry.result;
          staleResult = cached.entry?.result;

          const claim = await callRateGuard(guard, { action: "claim", key: cacheKey });
          staleResult = claim.entry?.result ?? staleResult;
          if (!claim.allowed) {
            if (staleResult) return staleResult;
            return claim.reason === "inflight"
              ? {
                  response: { ok: false, status: 503 },
                  body: { status: "ERROR", data: null, error: { code: "PROVIDER_BUSY", message: "RailEngine timetable refresh is already in progress. Please retry shortly." } },
                }
              : providerLimitedResult();
          }
          guardClaimed = true;
        }
      } catch (error) {
        console.warn("RailEngine shared cache unavailable; using per-isolate fallback:", error);
        guard = undefined;
        guardClaimed = false;
      }
    }

    const fallbackCached = shouldCache ? routeScheduleCache.get(cacheKey) : undefined;
    if (!guard && fallbackCached && fallbackCached.expiresAt > Date.now()) return fallbackCached.result;

    try {
      const response = await fetch(`${API_BASE}${path}`, {
        method: "GET",
        headers: { "x-api-key": apiKey, Accept: "application/json" },
        signal: AbortSignal.timeout(20000),
      });
      const raw: unknown = await response.json().catch(() => null);
      const parsed = envelopeSchema.safeParse(raw);
      if (!parsed.success) throw new Error("RailEngine returned an unsupported response format.");
      const result: RailRequestResult = {
        response: { ok: response.ok, status: response.status },
        body: parsed.data,
      };

      const hasStationRows = findRows(parsed.data.data).length > 0;
      const successful = response.ok && (parsed.data.status === "SUCCESS" || parsed.data.status === "STALE_DATA");
      const errorCode = (parsed.data.error?.code ?? "").toUpperCase();
      const providerStatus = parsed.data.status.toUpperCase();
      const isRateLimited = response.status === 429
        || errorCode === "RATE_LIMITED"
        || errorCode === "PROVIDER_RATE_LIMITED"
        || providerStatus === "RATE_LIMITED"
        || providerStatus === "PROVIDER_RATE_LIMITED";

      if (shouldCache && guard && guardClaimed) {
        if (isRateLimited) {
          await callRateGuard(guard, { action: "release", key: cacheKey, rateLimited: true });
          // Preserve and serve an older route/timetable while the provider cools down.
          return staleResult ?? result;
        }
        if (!successful && staleResult) {
          await callRateGuard(guard, { action: "release", key: cacheKey });
          return staleResult;
        }

        const hasCacheableData = isLiveStatus ? parsed.data.data != null : hasStationRows;
        const cacheTtl = successful
          ? isLiveStatus
            ? LIVE_STATUS_CACHE_TTL_MS
            : hasCacheableData
              ? (isSchedule ? SCHEDULE_CACHE_TTL_MS : ROUTE_CACHE_TTL_MS)
              : EMPTY_CACHE_TTL_MS
          : 0;
        const retainTtl = successful && (isLiveStatus || hasCacheableData)
          ? isLiveStatus
            ? LIVE_STATUS_STALE_RETENTION_MS
            : (isSchedule ? SCHEDULE_STALE_RETENTION_MS : ROUTE_STALE_RETENTION_MS)
          : cacheTtl;
        // An empty timetable response must not erase a previously populated route.
        const cacheResult = successful && !isLiveStatus && !hasCacheableData && staleResult ? staleResult : result;
        await callRateGuard(guard, {
          action: "store",
          key: cacheKey,
          result: cacheTtl > 0 ? cacheResult : undefined,
          freshTtlMs: cacheTtl,
          retainTtlMs: staleResult && successful && !isLiveStatus && !hasCacheableData
            ? (isSchedule ? SCHEDULE_STALE_RETENTION_MS : ROUTE_STALE_RETENTION_MS)
            : retainTtl,
        });
        if (successful && !isLiveStatus && !hasCacheableData && staleResult) return staleResult;
      } else if (shouldCache) {
        const cacheTtl = isRateLimited
          ? RATE_LIMIT_COOLDOWN_MS
          : successful
            ? isLiveStatus
              ? LIVE_STATUS_CACHE_TTL_MS
              : !hasStationRows
                ? EMPTY_CACHE_TTL_MS
                : (isSchedule ? SCHEDULE_CACHE_TTL_MS : ROUTE_CACHE_TTL_MS)
            : 0;
        if (cacheTtl > 0) {
          routeScheduleCache.set(cacheKey, { expiresAt: Date.now() + cacheTtl, result });
        }
      }
      return result;
    } catch (error) {
      if (guard && guardClaimed) {
        await callRateGuard(guard, { action: "release", key: cacheKey }).catch(() => undefined);
      }
      throw error;
    }
  })();

  if (!shouldCache) return request;
  routeScheduleInFlight.set(cacheKey, request);
  try {
    return await request;
  } finally {
    routeScheduleInFlight.delete(cacheKey);
  }
}

export const getLiveTrain = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => inputSchema.parse(input))
  .handler(async ({ data }): Promise<LiveResult> => {
    const apiKey = await getRailstarApiKey();
    if (!apiKey) {
      // Lovable-hosted functions do not inherit Cloudflare Worker secrets.
      // Forward the request to the existing Cloudflare Worker, where the
      // RailEngine credential remains server-side. The viaCloudflare flag
      // prevents a missing Worker secret from causing a proxy loop.
      if (!data.viaCloudflare) {
        try {
          const proxyUrl = new URL(`https://hemant8899-railtracktrain.h-gavali64.workers.dev/api/native/train/${encodeURIComponent(data.number)}`);
          proxyUrl.searchParams.set("date", data.date);
          if (data.liveOnly) proxyUrl.searchParams.set("liveOnly", "1");
          proxyUrl.searchParams.set("viaCloudflare", "1");
          const proxyResponse = await fetch(proxyUrl, { cache: "no-store" });
          const proxyResult = await proxyResponse.json() as Partial<LiveResult>;
          if (proxyResult && typeof proxyResult === "object" && "train" in proxyResult) {
            return {
              train: (proxyResult.train as Train | null) ?? null,
              error: typeof proxyResult.error === "string" ? proxyResult.error : null,
              status: typeof proxyResult.status === "number" ? proxyResult.status : proxyResponse.status,
              code: typeof proxyResult.code === "string" ? proxyResult.code : null,
            };
          }
          return { train: null, error: "Cloudflare RailTrack API returned an unexpected response.", status: 502, code: "CLOUDFLARE_PROXY_INVALID" };
        } catch (error) {
          console.error("Cloudflare RailTrack API proxy failed:", error);
          return { train: null, error: "Unable to reach the Cloudflare RailTrack API. Please try again.", status: 503, code: "CLOUDFLARE_PROXY_UNAVAILABLE" };
        }
      }
      return { train: null, error: "RailEngine API key is missing from the Cloudflare Worker.", status: 503, code: "API_KEY_MISSING" };
    }
    try {
      const number = encodeURIComponent(data.number);
      const date = encodeURIComponent(data.date);
      const liveResult = await railRequest(`/v1/train/${number}/status?date=${date}`, apiKey);
      const envelope = liveResult.body;
      const liveData = record(envelope.data);
      if (!liveResult.response.ok || (envelope.status !== "SUCCESS" && envelope.status !== "STALE_DATA")) {
        const code = envelope.error?.code ?? (liveResult.response.status === 401 ? "UNAUTHORIZED" : liveResult.response.status === 429 ? "RATE_LIMITED" : liveResult.response.status === 404 ? "TRAIN_NOT_FOUND" : "PROVIDER_UNAVAILABLE");
        const mapped = mapError(code, envelope.error?.message);
        return { train: null, error: mapped.message, status: liveResult.response.status || mapped.status, code };
      }

      // Initial searches fetch the complete route and timetable. Automatic refreshes
      // request only live status; the browser retains the previously loaded stations.
      let routeData: JsonRecord = {};
      let directRouteRows: unknown[] = [];
      let scheduleData: JsonRecord = {};
      let directScheduleRows: unknown[] = [];
      const scheduleWarnings: string[] = [];
      if (!data.liveOnly) {
        try {
          const routeResult = await railRequest(`/v1/train/${number}/route?date=${date}`, apiKey);
          if (routeResult.response.ok && (routeResult.body.status === "SUCCESS" || routeResult.body.status === "STALE_DATA")) {
            if (Array.isArray(routeResult.body.data)) directRouteRows = routeResult.body.data;
            else routeData = record(routeResult.body.data);
          }
        } catch (routeError) {
          console.warn("RailEngine route request unavailable; live status will be shown without route:", routeError);
        }

        try {
          const scheduleResult = await railRequest(`/v1/train/${number}/schedule?date=${date}`, apiKey);
          if (scheduleResult.response.ok && (scheduleResult.body.status === "SUCCESS" || scheduleResult.body.status === "STALE_DATA")) {
            if (Array.isArray(scheduleResult.body.data)) directScheduleRows = scheduleResult.body.data;
            else scheduleData = record(scheduleResult.body.data);
          } else {
            const code = scheduleResult.body.error?.code ?? `HTTP_${scheduleResult.response.status}`;
            const detail = scheduleResult.body.error?.message;
            scheduleWarnings.push(`Schedule API: ${code}${detail ? ` — ${detail.slice(0, 140)}` : ""}`);
            console.warn("RailEngine schedule API returned an unsuccessful response:", code, detail);
          }
        } catch (scheduleError) {
          const detail = scheduleError instanceof Error ? scheduleError.message : "Unknown request error";
          scheduleWarnings.push("Schedule API request failed; check Vercel function logs for details.");
          console.warn("RailEngine schedule request unavailable; continuing with route data:", scheduleError);
        }
      }

      const route = record(liveData.route);
      const scheduleRoute = record(scheduleData.route);
      const routeRows = directRouteRows.length ? directRouteRows : findRows(routeData);
      const scheduleRows = directScheduleRows.length ? directScheduleRows : findRows(scheduleData);
      if (scheduleRows.length === 0 && routeRows.length === 0) {
        scheduleWarnings.push("RailEngine returned no station rows from either the schedule or route endpoint.");
      } else if (scheduleRows.length === 0) {
        scheduleWarnings.push("RailEngine route data is available, but the schedule endpoint returned no timetable rows.");
      }
      const liveRows = findRows(liveData);
      // Prefer the complete route (including crossing points), but enrich it
      // with timetable fields from the schedule response station-by-station.
      const stopsRaw = routeRows.length
        ? mergeScheduleRows(routeRows, scheduleRows)
        : scheduleRows.length
          ? scheduleRows
          : liveRows;
      const stations: Station[] = stopsRaw.map((item) => {
        const stop = record(item);
        const stationValue = firstValue(stop.station, stop.location, stop.stop);
        const station = stationRecord(stop);
        const timetable = record(stop.timetable);
        const scheduledArrival = firstValue(stop.scheduledArrival, stop.scheduled_arrival, stop.scheduledArrivalTime, stop.scheduled_arrival_time, stop.arrivalTime, stop.arrival_time, stop.arrival, timetable.arrival, timetable.arrivalTime, timetable.arrival_time, timetable.scheduledArrival, timetable.scheduled_arrival, station.scheduledArrival, station.scheduled_arrival, station.scheduledArrivalTime, station.scheduled_arrival_time, station.arrival, station.arrivalTime, station.arrival_time);
        const scheduledDeparture = firstValue(stop.scheduledDeparture, stop.scheduled_departure, stop.scheduledDepartureTime, stop.scheduled_departure_time, stop.departureTime, stop.departure_time, stop.departure, timetable.departure, timetable.departureTime, timetable.departure_time, timetable.scheduledDeparture, timetable.scheduled_departure, station.scheduledDeparture, station.scheduled_departure, station.scheduledDepartureTime, station.scheduled_departure_time, station.departure, station.departureTime, station.departure_time);
        const actualArrival = firstValue(stop.actualArrival, stop.actual_arrival, stop.actualArrivalTime, stop.actual_arrival_time, timetable.actualArrival, timetable.actual_arrival);
        const actualDeparture = firstValue(stop.actualDeparture, stop.actual_departure, stop.actualDepartureTime, stop.actual_departure_time, timetable.actualDeparture, timetable.actual_departure);
        const stopDate = firstValue(stop.date, stop.arrivalDate, stop.arrival_date, scheduledArrival, scheduledDeparture);
        const day = num(stop.journeyDay ?? stop.journey_day ?? stop.day, journeyDay(stopDate, data.date) ?? 1);
        const platform = stop.platform ?? stop.platformNumber ?? stop.platform_number;
        const distance = num(firstValue(stop.distanceKm, stop.distance_km, stop.distanceFromOriginKm, stop.distance_from_origin_km, stop.distance, station.distanceKm, station.distance_km));
        return {
          name: text(station.name ?? station.stationName ?? station.station_name ?? stop.stationName ?? stop.station_name ?? stop.name ?? (typeof stationValue === "string" ? stationValue : undefined), "Unknown station"),
          code: text(station.code ?? station.stationCode ?? station.station_code ?? stop.stationCode ?? stop.station_code ?? stop.code).toUpperCase(),
          isHalt: haltValue(stop, station),
          arrival: formatTime(scheduledArrival),
          departure: formatTime(scheduledDeparture),
          actualArrival: actualArrival ? formatTime(actualArrival) : undefined,
          actualDeparture: actualDeparture ? formatTime(actualDeparture) : undefined,
          distance,
          platform: platform == null || platform === "" ? "—" : text(platform),
          arrivalDay: day,
          departureDay: day,
          provenance: actualArrival || actualDeparture ? "observed" : undefined,
          status: text(stop.status ?? stop.state) || undefined,
        };
      }).filter((station) => station.name !== "Unknown station");

      const scheduleStops = stations;
      const scheduleFirst = scheduleStops[0];
      const scheduleLast = scheduleStops[scheduleStops.length - 1];
      const origin = record(firstValue(liveData.origin, routeData.origin, scheduleData.origin));
      const destination = record(firstValue(liveData.destination, routeData.destination, scheduleData.destination));
      const current = record(firstValue(liveData.currentStation, liveData.current_station, liveData.currentStop, liveData.current_stop, liveData.currentLocation, liveData.current_location));
      const previous = record(firstValue(liveData.previousStation, liveData.previous_station, liveData.lastStation, liveData.last_station, liveData.previousStop, liveData.previous_stop));
      const next = record(firstValue(liveData.nextStation, liveData.next_station, liveData.upcomingStation, liveData.upcoming_station, liveData.nextStop, liveData.next_stop));
      const freshnessRaw = firstValue(liveData.freshness, liveData.freshnessState, liveData.freshness_state, liveData.dataFreshness, liveData.data_freshness);
      const freshness = record(freshnessRaw);
      // RailEngine documents freshness as LIVE/RECENT/STALE (string); tolerate
      // the object form too, but never treat an unknown value as live.
      const freshnessValue = text(typeof freshnessRaw === "string" ? freshnessRaw : firstValue(freshness.state, freshness.status, freshness.value), "").toUpperCase();
      const delay = record(liveData.delay);
      const progress = record(firstValue(liveData.routeProgress, liveData.route_progress, liveData.progress, liveData.journeyProgress, liveData.journey_progress));
      const currentCode = text(firstValue(current.code, current.stationCode, current.station_code, liveData.currentStationCode, liveData.current_station_code)).toUpperCase();
      const currentName = text(firstValue(current.name, current.stationName, current.station_name, liveData.currentStationName, liveData.current_station_name)).trim().toLowerCase();
      const previousCode = text(firstValue(previous.code, previous.stationCode, previous.station_code, liveData.previousStationCode, liveData.previous_station_code)).toUpperCase();
      const previousName = text(firstValue(previous.name, previous.stationName, previous.station_name, liveData.previousStationName, liveData.previous_station_name)).trim().toLowerCase();
      const nextCode = text(firstValue(next.code, next.stationCode, next.station_code, liveData.nextStationCode, liveData.next_station_code)).toUpperCase();
      const nextName = text(firstValue(next.name, next.stationName, next.station_name, liveData.nextStationName, liveData.next_station_name)).trim().toLowerCase();
      const findStationIndex = (code: string, name: string) => stations.findIndex((station) =>
        (code && station.code.toUpperCase() === code) ||
        (name && station.name.trim().toLowerCase() === name)
      );
      const currentIndex = findStationIndex(currentCode, currentName);
      const previousIndex = findStationIndex(previousCode, previousName);
      const nextIndex = findStationIndex(nextCode, nextName);
      const completedStops = num(progress.completedStops ?? progress.completed_stops, 0);
      const fallbackIndex = stations.length > 0 && completedStops > 0
        ? Math.min(completedStops - 1, stations.length - 1)
        : -1;
      // When RailEngine reports the last crossed stop and the next stop (but no
      // explicit current station), keep the train marker at the last confirmed stop.
      const resolvedIndex = currentIndex >= 0
        ? currentIndex
        : previousIndex >= 0
          ? previousIndex
          : nextIndex > 0
            ? nextIndex - 1
            : fallbackIndex;
      const state = text(firstValue(liveData.status, liveData.state, liveData.runningStatus, liveData.running_status, liveData.journeyStatus, liveData.journey_status), "UNKNOWN").toUpperCase();
      const freshnessState = freshnessValue || (envelope.status === "STALE_DATA" ? "STALE" : "UNKNOWN");
      const locationStatus = text(firstValue(current.status, current.state, current.locationStatus, current.location_status, liveData.locationStatus, liveData.location_status), "unknown").toLowerCase();
      const exceptions = [
        ...(Array.isArray(liveData.exceptions)
          ? liveData.exceptions.map((item) => typeof item === "string" ? item : text(record(item).message, JSON.stringify(item)))
          : []),
        ...scheduleWarnings,
      ];
      const lastStation = stations[stations.length - 1];
      const eta = record(liveData.eta);
      const position = record(firstValue(liveData.position, liveData.coordinates, liveData.location));
      const speedRecord = record(firstValue(liveData.speed, liveData.liveSpeed, liveData.live_speed, liveData.currentSpeed, liveData.current_speed, liveData.trainSpeed, liveData.train_speed));
      const speedUnit = text(firstValue(speedRecord.unit, speedRecord.units, liveData.speedUnit, liveData.speed_unit), "km/h").trim().toLowerCase();
      const rawSpeedValue = firstValue(
        liveData.speedKmph, liveData.speed_kmph, liveData.speedKMH, liveData.speed_kmh,
        liveData.currentSpeedKmph, liveData.current_speed_kmph, liveData.currentSpeed,
        liveData.current_speed, liveData.trainSpeedKmph, liveData.train_speed_kmph,
        liveData.trainSpeed, liveData.train_speed, speedRecord.kmph, speedRecord.kmh,
        speedRecord.kmPerHour, speedRecord.km_per_hour, speedRecord.value,
        speedRecord.speed, speedRecord.current
      );
      const parsedSpeed = num(rawSpeedValue, NaN);
      const speedKmph = Number.isFinite(parsedSpeed)
        ? speedUnit === "m/s" || speedUnit === "mps" || speedUnit === "meter/second" || speedUnit === "meters/second"
          ? parsedSpeed * 3.6
          : speedUnit === "mph"
            ? parsedSpeed * 1.609344
            : parsedSpeed
        : NaN;
      const reportedDistance = num(firstValue(liveData.distanceCoveredKm, liveData.distance_covered_km, liveData.distanceCovered, liveData.distance_covered), NaN);
      const confirmedStationDistance = num(stations[previousIndex]?.distance, num(stations[resolvedIndex]?.distance, NaN));
      // A provider zero must not erase a confirmed passed-station distance.
      // If neither source has a positive value, keep it unavailable rather than inventing 0 km.
      const distanceCovered = Number.isFinite(reportedDistance) && reportedDistance > 0
        ? reportedDistance
        : Number.isFinite(confirmedStationDistance) && confirmedStationDistance > 0
          ? confirmedStationDistance
          : NaN;
      const train: Train = {
        number: text(liveData.trainNumber, data.number),
        name: text(liveData.trainName, "Unknown Train"),
        category: "Indian Railways",
        from: text(origin.name ?? origin.code, stations[0]?.name ?? ""),
        to: text(destination.name ?? destination.code, lastStation?.name ?? ""),
        duration: text(firstValue(scheduleData.travelTime, scheduleData.travel_time, scheduleData.duration, routeData.travelTime, routeData.travel_time, routeData.duration), "Unavailable"),
        scheduledDeparture: text(firstValue(scheduleData.departureTime, scheduleData.departure_time, scheduleData.scheduledDeparture, scheduleData.scheduled_departure, routeData.departureTime, routeData.departure_time, scheduleFirst?.departure)),
        scheduledArrival: text(firstValue(scheduleData.arrivalTime, scheduleData.arrival_time, scheduleData.scheduledArrival, scheduleData.scheduled_arrival, routeData.arrivalTime, routeData.arrival_time, scheduleLast?.arrival)),
        travelClasses: stringArray(scheduleData.classes ?? scheduleData.travelClasses ?? scheduleData.travel_classes),
        runningDays: stringArray(scheduleData.runningDays ?? scheduleData.running_days),
        distance: num(lastStation?.distance, num(firstValue(routeData.totalDistanceKm, routeData.total_distance_km, routeData.distanceKm, routeData.distance, scheduleData.totalDistanceKm, scheduleData.total_distance_km, liveData.totalDistanceKm, liveData.total_distance_km))),
        stations,
        current: resolvedIndex,
        delay: num(delay.minutes, num(liveData.delayMinutes)),
        live: {
          locationStatus,
          isLive: state === "RUNNING" && (freshnessState === "LIVE" || freshnessState === "RECENT"),
          updatedAt: text(freshness.updatedAt, text(freshness.observedAt, text(liveData.observedAt, text(envelope.meta?.generatedAt)))),
          startDate: text(liveData.journeyDate, data.date),
          status: state.toLowerCase(),
          statusText: state === "RUNNING" ? "Running" : state === "COMPLETED" ? "Journey completed" : state === "NOT_STARTED" ? "Not started" : state === "CANCELLED" ? "Cancelled" : state,
          trackingMode: "RailEngine",
          distanceCovered,
          exceptions,
          previousStation: text(previous.name ?? previous.code),
          currentStation: text(current.name ?? current.code),
          nextStation: text(next.name ?? next.code),
          nextStationCode: text(next.code),
          eta: text(eta.value),
          speedKmph,
          freshness: freshnessState,
          confidence: text(liveData.confidence),
          latitude: num(firstValue(position.latitude, position.lat), NaN),
          longitude: num(firstValue(position.longitude, position.lng, position.lon), NaN),
          progressPercent: num(firstValue(progress.percent, progress.percentage, progress.progressPercent, progress.progress_percent), NaN),
        },
      };
      return { train, error: null, status: 200, code: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown network or runtime error";
      console.error("RailEngine live request failed:", message);
      // Return a short diagnostic while avoiding provider URLs and credential values.
      const safeMessage = message
        .replace(/https?:\/\/[^\s]+/g, "[provider URL]")
        .replace(/(x-api-key|authorization)[:=]\s*[^\s,;]+/gi, "$1: [redacted]")
        .slice(0, 180);
      return {
        train: null,
        error: message.includes("unsupported response")
          ? safeMessage
          : `RailEngine request failed: ${safeMessage}`,
        status: 503,
        code: "RAILENGINE_REQUEST_FAILED",
      };
    }
  });
