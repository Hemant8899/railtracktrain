import type { Station } from "@/lib/train-data";

type StoredStop = {
  stop_sequence: number;
  station_code: string | null;
  station_name: string;
  arrival_time: string | null;
  departure_time: string | null;
  day_offset: number | null;
  halt_minutes: number | null;
  latitude: number | null;
  longitude: number | null;
};

function validTime(value: string | undefined): string | null {
  return value && value !== "—" && /^\d{2}:\d{2}(:\d{2})?$/.test(value) ? value : null;
}

function toStoredStop(station: Station, index: number): StoredStop {
  return {
    stop_sequence: index + 1,
    station_code: station.code || null,
    station_name: station.name,
    arrival_time: validTime(station.arrival),
    departure_time: validTime(station.departure),
    day_offset: Math.max(0, (station.arrivalDay ?? station.departureDay ?? 1) - 1),
    halt_minutes: null,
    latitude: null,
    longitude: null,
  };
}

/**
 * Persist only complete, non-empty provider timetable results. This module is
 * imported dynamically by server handlers; the service-role client never ships
 * to the browser.
 */
export async function saveTimetable(
  trainNumber: string,
  trainName: string,
  journeyDate: string,
  stations: Station[],
): Promise<boolean> {
  if (!stations.length || !stations.some((station) => station.name.trim())) return false;
  if (!stations.some((station) => validTime(station.arrival) || validTime(station.departure))) return false;

  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as any;

    const trainResult = await db.from("trains").upsert({
      train_number: trainNumber,
      train_name: trainName,
      source: "RailEngine",
      last_timetable_sync_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }, { onConflict: "train_number" });
    if (trainResult.error) throw trainResult.error;

    const scheduleResult = await db.from("train_schedules").insert({
      train_number: trainNumber,
      source: "RailEngine",
      effective_from: journeyDate,
      effective_to: null,
      is_current: false,
      fetched_at: new Date().toISOString(),
      metadata: { journey_date: journeyDate, station_count: stations.length },
    }).select("id").single();
    if (scheduleResult.error || !scheduleResult.data?.id) throw scheduleResult.error ?? new Error("Schedule row was not created");

    const scheduleId = scheduleResult.data.id;
    const stopResult = await db.from("train_stations").insert(
      stations.map(toStoredStop).map((stop) => ({ ...stop, schedule_id: scheduleId })),
    );
    if (stopResult.error) {
      await db.from("train_schedules").delete().eq("id", scheduleId);
      throw stopResult.error;
    }

    const deactivateResult = await db.from("train_schedules")
      .update({ is_current: false })
      .eq("train_number", trainNumber)
      .eq("is_current", true);
    if (deactivateResult.error) {
      await db.from("train_schedules").delete().eq("id", scheduleId);
      throw deactivateResult.error;
    }

    const activateResult = await db.from("train_schedules")
      .update({ is_current: true })
      .eq("id", scheduleId);
    if (activateResult.error) {
      await db.from("train_schedules").delete().eq("id", scheduleId);
      throw activateResult.error;
    }

    return true;
  } catch (error) {
    console.warn("[TimetableCache] Could not save timetable:", error);
    return false;
  }
}

export async function loadTimetable(trainNumber: string): Promise<Station[]> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as any;
    const result = await db.from("train_schedules")
      .select("id, train_stations(stop_sequence, station_code, station_name, arrival_time, departure_time, day_offset)")
      .eq("train_number", trainNumber)
      .eq("is_current", true)
      .order("fetched_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (result.error || !result.data) return [];
    const rows = Array.isArray(result.data.train_stations) ? result.data.train_stations : [];
    return rows
      .sort((a: any, b: any) => Number(a.stop_sequence) - Number(b.stop_sequence))
      .map((row: any) => {
        const arrivalDay = Number(row.day_offset ?? 0) + 1;
        return {
          name: String(row.station_name ?? ""),
          code: String(row.station_code ?? ""),
          arrival: row.arrival_time ? String(row.arrival_time).slice(0, 5) : "—",
          departure: row.departure_time ? String(row.departure_time).slice(0, 5) : "—",
          distance: 0,
          platform: "—",
          arrivalDay,
          departureDay: arrivalDay,
        } satisfies Station;
      })
      .filter((station: Station) => station.name.length > 0);
  } catch (error) {
    console.warn("[TimetableCache] Could not load stored timetable:", error);
    return [];
  }
}
