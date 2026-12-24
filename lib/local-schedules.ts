/**
 * Persistent file-backed Eve `ScheduleProvider`, 5-field IANA-timezone cron evaluator, and
 * Ring0 `/run/ring0/next-wake` hint writer for running dynamic `tasks` and adaptive idle
 * hibernation without Vercel Schedules or Vercel Crons.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ScheduleCreate,
  ScheduleExpression,
  ScheduleList,
  SchedulePage,
  SchedulePatch,
  ScheduleProvider,
  ScheduleProviderContext,
  ScheduleRecord,
  ScheduleState,
} from "eve/experimental/schedules";

/** Path to the local dynamic schedules store when running self-hosted outside Vercel. */
export function localSchedulesPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const explicit = env.KILN_SCHEDULES_FILE?.trim();
  if (explicit) return explicit;
  const dataDir = env.KILN_DATA_DIR?.trim();
  if (dataDir) return join(dataDir, "schedules.json");
  return undefined;
}

/** Where Ring0 reads optional wake timestamps before hibernating a microVM. */
export const RING0_NEXT_WAKE_PATH = "/run/ring0/next-wake";

/** Default window for catching up schedules whose exact minute passed during hibernation wake. */
export const DEFAULT_CATCH_UP_MS = 10 * 60_000;

interface CronFieldSpec {
  readonly name: string;
  readonly min: number;
  readonly max: number;
}

const CRON_FIELDS: readonly CronFieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 6 },
];

export interface ParsedCron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
}

function parseField(raw: string, spec: CronFieldSpec, fullCron: string): Set<number> {
  const values = new Set<number>();
  for (const part of raw.split(",")) {
    const match = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/u.exec(part);
    if (!match) {
      throw new Error(`Invalid cron "${fullCron}": ${spec.name} field "${raw}" is malformed`);
    }
    const [, startStr, endStr, stepStr] = match;
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`Invalid cron "${fullCron}": ${spec.name} step must be >= 1`);
    }
    const start = startStr !== undefined ? Number(startStr) : spec.min;
    const end = endStr !== undefined ? Number(endStr) : startStr !== undefined ? start : spec.max;
    if (start < spec.min || end > spec.max || start > end) {
      throw new Error(`Invalid cron "${fullCron}": ${spec.name} "${raw}" is outside ${spec.min}-${spec.max}`);
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

/** Parses and validates a standard 5-field numeric cron expression (matching Eve's cron grammar). */
export function parseCron(expression: string): ParsedCron {
  const normalized = expression.trim().replace(/\s+/gu, " ");
  if (!/^[0-9*,/ -]+$/u.test(normalized)) {
    throw new Error(
      `Cron "${expression}" accepts only numeric fields with *, ,, -, and / (months 1-12, weekdays 0-6)`,
    );
  }
  const parts = normalized.split(" ");
  if (parts.length !== 5) {
    throw new Error(`Cron "${expression}" must have exactly 5 fields`);
  }
  if (parts[2] !== "*" && parts[4] !== "*") {
    throw new Error(`Cron "${expression}" cannot set both day-of-month and day-of-week`);
  }
  return {
    minutes: parseField(parts[0] as string, CRON_FIELDS[0] as CronFieldSpec, normalized),
    hours: parseField(parts[1] as string, CRON_FIELDS[1] as CronFieldSpec, normalized),
    daysOfMonth: parseField(parts[2] as string, CRON_FIELDS[2] as CronFieldSpec, normalized),
    months: parseField(parts[3] as string, CRON_FIELDS[3] as CronFieldSpec, normalized),
    daysOfWeek: parseField(parts[4] as string, CRON_FIELDS[4] as CronFieldSpec, normalized),
  };
}

/** Validates an Eve `ScheduleExpression` (cron fields and IANA timezone). */
export function validateScheduleExpression(expression: ScheduleExpression): void {
  const tz = expression.timezone ?? "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new Error(`Invalid IANA timezone "${tz}"`);
  }
  if (expression.type === "cron") {
    parseCron(expression.cron);
  } else if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::00)?$/u.test(expression.at)) {
    throw new Error(`Invalid one-time schedule datetime "${expression.at}"`);
  }
}

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = FORMATTER_CACHE.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    FORMATTER_CACHE.set(timezone, formatter);
  }
  return formatter;
}

interface WallClockParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly weekday: number;
}

function wallClockAt(ms: number, timezone: string): WallClockParts {
  const parts = formatterFor(timezone).formatToParts(ms);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "weekday") weekday = WEEKDAY_INDEX[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, weekday };
}

/** Converts a `YYYY-MM-DDTHH:mm` local wall-clock time in an IANA timezone to UTC ms. */
export function localDateTimeToUtcMs(at: string, timezone = "UTC"): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(at);
  if (!match) return Number.NaN;
  const [, y, mo, d, h, mi] = match.map(Number) as number[];
  const wall = Date.UTC(y as number, (mo as number) - 1, d, h, mi);
  const offsetAt = (moment: number) => {
    const p = wallClockAt(moment, timezone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - moment;
  };
  const first = wall - offsetAt(wall);
  return wall - offsetAt(first);
}

/** Whether a UTC timestamp (truncated to its minute) matches the parsed cron in `timezone`. */
export function matchesCron(parsed: ParsedCron, ms: number, timezone = "UTC"): boolean {
  const p = wallClockAt(ms, timezone);
  return (
    parsed.months.has(p.month) &&
    parsed.daysOfMonth.has(p.day) &&
    parsed.daysOfWeek.has(p.weekday) &&
    parsed.hours.has(p.hour) &&
    parsed.minutes.has(p.minute)
  );
}

const MINUTE_MS = 60_000;
const MAX_SCAN_MINUTES = 366 * 24 * 60;

/**
 * Returns the earliest minute-aligned UTC timestamp strictly greater than `afterMs` matching `cron`
 * in `timezone`, or `null` if none occurs within 366 days.
 */
export function nextCronInstant(cron: string, afterMs: number, timezone = "UTC"): number | null {
  const parsed = parseCron(cron);
  let cursor = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const limit = cursor + MAX_SCAN_MINUTES * MINUTE_MS;
  while (cursor <= limit) {
    const p = wallClockAt(cursor, timezone);
    if (!parsed.months.has(p.month) || !parsed.daysOfMonth.has(p.day) || !parsed.daysOfWeek.has(p.weekday)) {
      const remainingMinutesToday = (23 - p.hour) * 60 + (60 - p.minute);
      cursor += Math.max(1, remainingMinutesToday) * MINUTE_MS;
      continue;
    }
    if (!parsed.hours.has(p.hour)) {
      cursor += Math.max(1, 60 - p.minute) * MINUTE_MS;
      continue;
    }
    if (parsed.minutes.has(p.minute)) return cursor;
    cursor += MINUTE_MS;
  }
  return null;
}

/** Full persisted schedule entry stored in the local JSON schedules file. */
export interface StoredScheduleEntry<TPayload = unknown> {
  readonly name: string;
  readonly scheduleId: string;
  readonly collection: string;
  readonly namespace: string;
  readonly expression: ScheduleExpression;
  readonly payload: TPayload;
  readonly state: ScheduleState;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Epoch minute (`Math.floor(ms / 60_000)`) of the most recent dispatched firing. */
  readonly lastFiredMinute?: number;
}

interface ScheduleFileData {
  readonly version: 1;
  readonly entries: Record<string, StoredScheduleEntry>;
}

const keyFor = (collection: string, namespace: string, name: string) =>
  `${collection}\0${namespace}\0${name}`;

function readStore(filePath: string): ScheduleFileData {
  if (!existsSync(filePath)) return { version: 1, entries: {} };
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ScheduleFileData>;
  return { version: 1, entries: parsed.entries ? { ...parsed.entries } : {} };
}

function writeStore(filePath: string, data: ScheduleFileData): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, filePath);
}

function normalizeExpression(expression: ScheduleExpression): ScheduleExpression {
  if (expression.type === "cron") {
    return {
      type: "cron",
      cron: expression.cron.trim().replace(/\s+/gu, " "),
      ...(expression.timezone !== undefined ? { timezone: expression.timezone } : {}),
      ...(expression.jitter !== undefined ? { jitter: expression.jitter } : {}),
    };
  }
  return {
    type: "single",
    at: expression.at,
    ...(expression.timezone !== undefined ? { timezone: expression.timezone } : {}),
  };
}

function toRecord(entry: StoredScheduleEntry): ScheduleRecord {
  return {
    name: entry.name,
    scheduleId: entry.scheduleId,
    expression: entry.expression,
    state: entry.state,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

function scheduleIdFor(collection: string, namespace: string, name: string): string {
  return `loc_${createHash("sha256")
    .update(`${collection}\0${namespace}\0${name}:${randomUUID()}`)
    .digest("hex")
    .slice(0, 24)}`;
}

export interface FileScheduleProviderOptions {
  /** Absolute path to the persisted JSON schedule store (e.g. `/var/lib/kiln/schedules.json`). */
  readonly path: string;
  readonly now?: () => number;
  /** Called after any mutation (`create`, `update`, `enable`, `disable`, `delete`) to refresh wake hints. */
  readonly onChange?: () => void;
}

/**
 * Persistent disk-backed Eve `ScheduleProvider` for running `defineDynamicSchedules` outside Vercel.
 * Stores schedule metadata and envelopes atomically in a JSON file so schedules survive restarts and
 * Ring0 hibernation/wake cycles.
 */
export function fileScheduleProvider(options: FileScheduleProviderOptions): ScheduleProvider {
  const now = options.now ?? Date.now;
  const { path: filePath, onChange } = options;

  const notify = () => {
    try {
      onChange?.();
    } catch {}
  };

  return {
    kind: "kiln-file",
    validateExpression(expression) {
      validateScheduleExpression(expression);
    },
    async create<TPayload>(
      context: ScheduleProviderContext,
      schedule: ScheduleCreate<TPayload>,
    ): Promise<ScheduleRecord> {
      const store = readStore(filePath);
      const key = keyFor(context.collection, context.namespace, schedule.name);
      if (store.entries[key]) {
        throw new Error(`Schedule ${JSON.stringify(schedule.name)} already exists.`);
      }
      const expression = normalizeExpression(schedule.expression);
      validateScheduleExpression(expression);
      const ts = now();
      const spent =
        expression.type === "single" && localDateTimeToUtcMs(expression.at, expression.timezone) <= ts;
      const entry: StoredScheduleEntry<TPayload> = {
        name: schedule.name,
        scheduleId: scheduleIdFor(context.collection, context.namespace, schedule.name),
        collection: context.collection,
        namespace: context.namespace,
        expression,
        payload: schedule.payload,
        state: spent ? "completed" : "active",
        createdAt: ts,
        updatedAt: ts,
      };
      store.entries[key] = entry;
      writeStore(filePath, store);
      notify();
      return toRecord(entry);
    },
    async list(context: ScheduleProviderContext, query: ScheduleList): Promise<SchedulePage> {
      const store = readStore(filePath);
      const prefix = `${context.collection}\0${context.namespace}\0`;
      const all = Object.entries(store.entries)
        .filter(([key]) => key.startsWith(prefix))
        .map(([, entry]) => toRecord(entry))
        .sort((a, b) => a.name.localeCompare(b.name));
      const offset = query.cursor ? Number(query.cursor) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid schedule cursor.");
      const limit = query.limit ?? 20;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new Error("Schedule list limit must be an integer from 1 through 100.");
      }
      const data = all.slice(offset, offset + limit);
      const next = offset + data.length;
      return { cursor: next < all.length ? String(next) : null, data };
    },
    async get(context: ScheduleProviderContext, name: string): Promise<ScheduleRecord | null> {
      const store = readStore(filePath);
      const entry = store.entries[keyFor(context.collection, context.namespace, name)];
      return entry ? toRecord(entry) : null;
    },
    async update<TPayload>(
      context: ScheduleProviderContext,
      name: string,
      patch: SchedulePatch<TPayload>,
    ): Promise<ScheduleRecord> {
      const store = readStore(filePath);
      const key = keyFor(context.collection, context.namespace, name);
      const existing = store.entries[key];
      if (!existing) throw new Error(`Schedule ${JSON.stringify(name)} not found.`);
      const expression =
        patch.expression !== undefined ? normalizeExpression(patch.expression) : existing.expression;
      validateScheduleExpression(expression);
      const ts = now();
      const state: ScheduleState =
        patch.expression !== undefined &&
        expression.type === "single" &&
        existing.state === "completed" &&
        localDateTimeToUtcMs(expression.at, expression.timezone) > ts
          ? "active"
          : existing.state;
      const updated: StoredScheduleEntry = {
        ...existing,
        expression,
        payload: patch.payload !== undefined ? patch.payload : existing.payload,
        state,
        updatedAt: ts,
      };
      store.entries[key] = updated;
      writeStore(filePath, store);
      notify();
      return toRecord(updated);
    },
    async enable(context: ScheduleProviderContext, name: string): Promise<ScheduleRecord> {
      const store = readStore(filePath);
      const key = keyFor(context.collection, context.namespace, name);
      const existing = store.entries[key];
      if (!existing) throw new Error(`Schedule ${JSON.stringify(name)} not found.`);
      const updated: StoredScheduleEntry = { ...existing, state: "active", updatedAt: now() };
      store.entries[key] = updated;
      writeStore(filePath, store);
      notify();
      return toRecord(updated);
    },
    async disable(context: ScheduleProviderContext, name: string): Promise<ScheduleRecord> {
      const store = readStore(filePath);
      const key = keyFor(context.collection, context.namespace, name);
      const existing = store.entries[key];
      if (!existing) throw new Error(`Schedule ${JSON.stringify(name)} not found.`);
      const updated: StoredScheduleEntry = { ...existing, state: "inactive", updatedAt: now() };
      store.entries[key] = updated;
      writeStore(filePath, store);
      notify();
      return toRecord(updated);
    },
    async invoke(context: ScheduleProviderContext, name: string): Promise<void> {
      const store = readStore(filePath);
      const key = keyFor(context.collection, context.namespace, name);
      const existing = store.entries[key];
      if (!existing) throw new Error(`Schedule ${JSON.stringify(name)} not found.`);
      if (!context.target.deliver) {
        throw new Error(`Schedule target "${context.target.key}" does not support direct delivery.`);
      }
      const ts = now();
      await context.target.deliver({
        payload: existing.payload,
        occurrence: {
          executionId: `manual:${randomUUID()}`,
          name: existing.name,
          scheduleId: existing.scheduleId,
          scheduledAt: new Date(ts).toISOString(),
        },
      });
    },
    async delete(context: ScheduleProviderContext, name: string): Promise<boolean> {
      const store = readStore(filePath);
      const key = keyFor(context.collection, context.namespace, name);
      if (!(key in store.entries)) return false;
      delete store.entries[key];
      writeStore(filePath, store);
      notify();
      return true;
    },
  };
}

/** Strips Eve's `--<uuid>` management suffix to recover the human-readable schedule label. */
export function displayNameOf(managementName: string): string {
  return managementName.replace(/--[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "");
}

export interface DueSchedule<TPayload = unknown> {
  readonly entry: StoredScheduleEntry<TPayload>;
  readonly displayName: string;
  readonly dueAtMs: number;
  readonly scheduledAt: string;
  readonly executionId: string;
  disable(): void;
}

function mostRecentMatchingMinute(
  cron: string,
  timezone: string,
  windowStartMs: number,
  nowMs: number,
): number | null {
  const parsed = parseCron(cron);
  const endMinute = Math.floor(nowMs / MINUTE_MS);
  const startMinute = Math.floor(windowStartMs / MINUTE_MS);
  for (let minute = endMinute; minute >= startMinute; minute--) {
    const ms = minute * MINUTE_MS;
    if (matchesCron(parsed, ms, timezone)) return ms;
  }
  return null;
}

/**
 * Finds every active schedule in `filePath` that is due at `nowMs` (including within `catchUpMs`
 * after waking from hibernation), records its fired minute atomically so it never double-fires,
 * marks fired one-time schedules `completed`, and returns them for dispatch.
 */
export function collectDueSchedules<TPayload = unknown>(
  filePath: string,
  nowMs: number = Date.now(),
  catchUpMs: number = DEFAULT_CATCH_UP_MS,
): DueSchedule<TPayload>[] {
  const store = readStore(filePath);
  const due: DueSchedule<TPayload>[] = [];
  let changed = false;

  for (const [key, entry] of Object.entries(store.entries)) {
    if (entry.state !== "active") continue;
    let dueAtMs: number | null = null;

    if (entry.expression.type === "single") {
      const target = localDateTimeToUtcMs(entry.expression.at, entry.expression.timezone);
      if (Number.isFinite(target) && target <= nowMs) {
        const minute = Math.floor(target / MINUTE_MS);
        if ((entry.lastFiredMinute ?? -1) < minute) {
          dueAtMs = target;
        }
      }
    } else {
      const windowStart = Math.max(entry.createdAt, nowMs - catchUpMs);
      const matched = mostRecentMatchingMinute(
        entry.expression.cron,
        entry.expression.timezone ?? "UTC",
        windowStart,
        nowMs,
      );
      if (matched !== null) {
        const minute = Math.floor(matched / MINUTE_MS);
        if ((entry.lastFiredMinute ?? -1) < minute) {
          dueAtMs = matched;
        }
      }
    }

    if (dueAtMs === null) continue;
    const firedMinute = Math.floor(dueAtMs / MINUTE_MS);
    const updated: StoredScheduleEntry = {
      ...entry,
      lastFiredMinute: firedMinute,
      ...(entry.expression.type === "single" ? { state: "completed" as const } : {}),
      updatedAt: nowMs,
    };
    store.entries[key] = updated;
    changed = true;

    const scheduledAt = new Date(dueAtMs).toISOString();
    due.push({
      entry: updated as StoredScheduleEntry<TPayload>,
      displayName: displayNameOf(entry.name),
      dueAtMs,
      scheduledAt,
      executionId: `${entry.scheduleId}:${firedMinute}`,
      disable() {
        const latest = readStore(filePath);
        const current = latest.entries[key];
        if (!current) return;
        latest.entries[key] = { ...current, state: "inactive", updatedAt: Date.now() };
        writeStore(filePath, latest);
      },
    });
  }

  if (changed) writeStore(filePath, store);
  return due;
}

/** Returns the earliest upcoming firing timestamp in ms across all active schedules, or `null`. */
export function earliestNextScheduleMs(filePath: string, nowMs: number = Date.now()): number | null {
  const store = readStore(filePath);
  let earliest: number | null = null;
  for (const entry of Object.values(store.entries)) {
    if (entry.state !== "active") continue;
    let nextMs: number | null = null;
    if (entry.expression.type === "single") {
      const target = localDateTimeToUtcMs(entry.expression.at, entry.expression.timezone);
      if (Number.isFinite(target) && target > nowMs) nextMs = target;
    } else {
      try {
        nextMs = nextCronInstant(entry.expression.cron, nowMs, entry.expression.timezone ?? "UTC");
      } catch {
        nextMs = null;
      }
    }
    if (nextMs !== null && (earliest === null || nextMs < earliest)) earliest = nextMs;
  }
  return earliest;
}

export interface NextWakeInputs {
  readonly nowMs: number;
  /** True while open jobs, watched PRs, or pending webhook deliveries need 1-minute ticks. */
  readonly activeWork: boolean;
  /** Earliest upcoming dynamic schedule timestamp in ms, or `null`. */
  readonly nextTaskMs: number | null;
  /** Timestamp when the next hourly sandbox prune is due (defaults to next top of hour). */
  readonly nextSandboxPruneMs?: number;
}

/**
 * Computes the next timestamp Ring0 should wake the hibernated agent microVM for: 60 seconds ahead
 * while jobs/PRs/hooks are active, else the earliest upcoming scheduled task or hourly prune.
 */
export function computeNextWakeMs(input: NextWakeInputs): number {
  if (input.activeWork) return input.nowMs + MINUTE_MS;
  const hourMs = 3_600_000;
  const pruneMs = input.nextSandboxPruneMs ?? (Math.floor(input.nowMs / hourMs) + 1) * hourMs;
  if (input.nextTaskMs === null) return pruneMs;
  return Math.min(Math.max(input.nextTaskMs, input.nowMs + MINUTE_MS), pruneMs);
}

/**
 * Writes the Unix epoch second wake hint to `/run/ring0/next-wake` so Ring0's Automatic Guest
 * Timer Wake-Sync arms a host wake alarm right before hibernation. No-op outside Ring0.
 */
export function writeRing0NextWake(wakeAtMs: number, wakeFilePath: string = RING0_NEXT_WAKE_PATH): boolean {
  const dir = dirname(wakeFilePath);
  if (!existsSync(dir)) return false;
  const epochSecs = Math.ceil(wakeAtMs / 1000);
  const tmp = `${wakeFilePath}.tmp.${process.pid}`;
  writeFileSync(tmp, `${epochSecs}\n`, "utf8");
  renameSync(tmp, wakeFilePath);
  return true;
}
