import { inArray } from "drizzle-orm";
import {
  CAIRO_TIMEZONE,
  MANUAL_STORE_OVERRIDES,
  type ManualStoreOverride,
} from "../config/constants.ts";
import { type DbOrTx } from "../db/index.ts";
import { storeWorkingHours } from "../db/schema/index.ts";

export interface WorkingHourSlot {
  dayOfWeek: number; // 0 = Sunday .. 6 = Saturday
  openTime: string;  // "HH:MM"
  closeTime: string; // "HH:MM"
  isClosedDay: boolean;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(":");
  const h = Number(hStr);
  const m = Number(mStr);
  if (Number.isNaN(h) || Number.isNaN(m)) {
    return 0;
  }
  return h * 60 + m;
}

/**
 * Extracts the current day-of-week (0-6) and minutes since midnight in Africa/Cairo.
 */
export function getCairoClock(now: Date = new Date()): { dayOfWeek: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CAIRO_TIMEZONE,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);

  const weekdayStr = parts.find((p) => p.type === "weekday")?.value ?? "Sun";
  const hourStr = parts.find((p) => p.type === "hour")?.value ?? "00";
  const minuteStr = parts.find((p) => p.type === "minute")?.value ?? "00";

  const dayOfWeek = WEEKDAY_MAP[weekdayStr] ?? 0;
  const minutes = Number(hourStr) * 60 + Number(minuteStr);
  return { dayOfWeek, minutes };
}

export interface StoreHoursSummary {
  isOpen: boolean;
  /** "HH:MM" in Africa/Cairo when the current open shift closes, or null if closed / unscheduled / manually forced. */
  closesAt: string | null;
  /** "HH:MM" in Africa/Cairo when the store next opens (only when closed and scheduled within the next 7 days). */
  opensAt: string | null;
  /** 0 = today, 1 = tomorrow, 2..6 = later this week; null when open or unscheduled. */
  opensInDays: number | null;
}

/**
 * Computes whether a store is currently open plus its current closing time or next opening time
 * in Africa/Cairo timezone, handling manual overrides and cross-midnight shifts.
 */
export function getStoreHoursSummary(
  manualOverride: ManualStoreOverride,
  schedule: WorkingHourSlot[],
  now: Date = new Date(),
): StoreHoursSummary {
  if (manualOverride === MANUAL_STORE_OVERRIDES.FORCE_CLOSED) {
    return { isOpen: false, closesAt: null, opensAt: null, opensInDays: null };
  }
  if (manualOverride === MANUAL_STORE_OVERRIDES.FORCE_OPEN) {
    return { isOpen: true, closesAt: null, opensAt: null, opensInDays: null };
  }
  if (schedule.length === 0) {
    // If no working-hour schedule is configured yet, treat auto store as open.
    return { isOpen: true, closesAt: null, opensAt: null, opensInDays: null };
  }

  const { dayOfWeek, minutes } = getCairoClock(now);
  const prevDay = (dayOfWeek + 6) % 7;

  const todaySlot = schedule.find((s) => s.dayOfWeek === dayOfWeek);
  if (todaySlot && !todaySlot.isClosedDay) {
    const openMin = parseMinutes(todaySlot.openTime);
    const closeMin = parseMinutes(todaySlot.closeTime);
    if (closeMin >= openMin) {
      if (minutes >= openMin && minutes < closeMin) {
        return { isOpen: true, closesAt: todaySlot.closeTime, opensAt: null, opensInDays: null };
      }
    } else if (minutes >= openMin) {
      // Cross-midnight shift starting today (e.g., 09:00 -> 02:00 next day)
      return { isOpen: true, closesAt: todaySlot.closeTime, opensAt: null, opensInDays: null };
    }
  }

  const yesterdaySlot = schedule.find((s) => s.dayOfWeek === prevDay);
  if (yesterdaySlot && !yesterdaySlot.isClosedDay) {
    const openMin = parseMinutes(yesterdaySlot.openTime);
    const closeMin = parseMinutes(yesterdaySlot.closeTime);
    if (closeMin < openMin && minutes < closeMin) {
      return { isOpen: true, closesAt: yesterdaySlot.closeTime, opensAt: null, opensInDays: null };
    }
  }

  // Store is currently closed: find the next scheduled opening slot starting from later today.
  if (todaySlot && !todaySlot.isClosedDay) {
    const openMin = parseMinutes(todaySlot.openTime);
    const closeMin = parseMinutes(todaySlot.closeTime);
    if (openMin !== closeMin && openMin > minutes) {
      return { isOpen: false, closesAt: null, opensAt: todaySlot.openTime, opensInDays: 0 };
    }
  }

  for (let offset = 1; offset <= 6; offset++) {
    const targetDay = (dayOfWeek + offset) % 7;
    const slot = schedule.find((s) => s.dayOfWeek === targetDay);
    if (slot && !slot.isClosedDay && slot.openTime !== slot.closeTime) {
      return { isOpen: false, closesAt: null, opensAt: slot.openTime, opensInDays: offset };
    }
  }

  return { isOpen: false, closesAt: null, opensAt: null, opensInDays: null };
}

/**
 * Determines whether a store is currently open considering manualOverride,
 * daily schedules in Africa/Cairo timezone, and cross-midnight shifts.
 */
export function isStoreCurrentlyOpen(
  manualOverride: ManualStoreOverride,
  schedule: WorkingHourSlot[],
  now: Date = new Date(),
): boolean {
  return getStoreHoursSummary(manualOverride, schedule, now).isOpen;
}

/**
 * Batch-fetches store working hours and computes open state + closing/opening times per store ID.
 */
export async function computeStoreHoursSummaryMap(
  executor: DbOrTx,
  storeRows: Array<{ id: number; manualOverride: string; isApproved?: boolean }>,
  now: Date = new Date(),
): Promise<Map<number, StoreHoursSummary>> {
  const result = new Map<number, StoreHoursSummary>();
  if (storeRows.length === 0) {
    return result;
  }

  const storeIds = [...new Set(storeRows.map((s) => s.id))];
  const hoursRows = await executor
    .select()
    .from(storeWorkingHours)
    .where(inArray(storeWorkingHours.storeId, storeIds));

  const hoursMap = new Map<number, WorkingHourSlot[]>();
  for (const h of hoursRows) {
    const list = hoursMap.get(h.storeId) ?? [];
    list.push(h);
    hoursMap.set(h.storeId, list);
  }

  for (const s of storeRows) {
    if (s.isApproved === false) {
      result.set(s.id, { isOpen: false, closesAt: null, opensAt: null, opensInDays: null });
      continue;
    }
    result.set(
      s.id,
      getStoreHoursSummary(s.manualOverride as ManualStoreOverride, hoursMap.get(s.id) ?? [], now),
    );
  }
  return result;
}

/**
 * Batch-fetches store working hours and computes current open status per store ID.
 */
export async function computeStoreOpenMap(
  executor: DbOrTx,
  storeRows: Array<{ id: number; manualOverride: string; isApproved?: boolean }>,
  now: Date = new Date(),
): Promise<Map<number, boolean>> {
  const summaryMap = await computeStoreHoursSummaryMap(executor, storeRows, now);
  const result = new Map<number, boolean>();
  for (const [id, summary] of summaryMap) {
    result.set(id, summary.isOpen);
  }
  return result;
}
