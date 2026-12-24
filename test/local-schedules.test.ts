import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScheduleProviderContext } from "eve/experimental/schedules";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectDueSchedules,
  computeNextWakeMs,
  displayNameOf,
  earliestNextScheduleMs,
  fileScheduleProvider,
  localDateTimeToUtcMs,
  nextCronInstant,
  parseCron,
  writeRing0NextWake,
} from "../lib/local-schedules.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kiln-schedules-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function ctx(overrides: Partial<ScheduleProviderContext> = {}): ScheduleProviderContext {
  return {
    abortSignal: new AbortController().signal,
    collection: "tasks",
    namespace: "eve-shared",
    operationId: "op-1",
    target: {
      key: "eve",
      deliver: async () => {},
    },
    ...overrides,
  };
}

describe("cron parsing and timezone evaluation", () => {
  it("parses valid 5-field crons and rejects invalid ones", () => {
    const spec = parseCron("*/15 9-17 * * 1-5");
    expect([...spec.minutes]).toEqual([0, 15, 30, 45]);
    expect([...spec.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...spec.daysOfWeek]).toEqual([1, 2, 3, 4, 5]);
    expect(() => parseCron("0 9 1 * 1")).toThrow(/both day-of-month and day-of-week/);
    expect(() => parseCron("0 9 * * MON")).toThrow(/numeric fields/);
    expect(() => parseCron("0 25 * * *")).toThrow(/outside/);
  });

  it("computes the next cron instant in an IANA timezone across DST", () => {
    const winterAfter = Date.parse("2026-11-26T13:59:00Z");
    const winterNext = nextCronInstant("0 9 * * *", winterAfter, "America/New_York");
    expect(new Date(winterNext ?? 0).toISOString()).toBe("2026-11-26T14:00:00.000Z");

    const summerAfter = Date.parse("2026-07-01T12:59:00Z");
    const summerNext = nextCronInstant("0 9 * * *", summerAfter, "America/New_York");
    expect(new Date(summerNext ?? 0).toISOString()).toBe("2026-07-01T13:00:00.000Z");
  });

  it("strips Eve UUID management suffixes for display names", () => {
    expect(displayNameOf("daily-check--12345678-1234-1234-1234-1234567890ab")).toBe("daily-check");
    expect(displayNameOf("plain-name")).toBe("plain-name");
  });
});

describe("fileScheduleProvider and due schedule dispatch", () => {
  it("persists CRUD operations across provider instances and fires each due schedule once", async () => {
    const dir = makeTempDir();
    const path = join(dir, "schedules.json");
    let nowMs = Date.parse("2026-12-24T14:00:00Z");
    let changes = 0;

    const provider = fileScheduleProvider({ path, now: () => nowMs, onChange: () => changes++ });
    const created = await provider.create(ctx(), {
      name: "check-deploy--11111111-1111-1111-1111-111111111111",
      expression: { type: "single", at: "2026-12-24T14:05", timezone: "UTC" },
      payload: { envelope: { payload: { task: "check deploy", channelId: "C1" } } },
    });
    expect(created.state).toBe("active");
    expect(changes).toBe(1);

    await provider.create(ctx(), {
      name: "daily-standup--22222222-2222-2222-2222-222222222222",
      expression: { type: "cron", cron: "30 14 * * *", timezone: "UTC" },
      payload: { envelope: { payload: { task: "standup", channelId: "C1" } } },
    });

    const reloaded = fileScheduleProvider({ path, now: () => nowMs });
    const page = await reloaded.list(ctx(), { limit: 10 });
    expect(page.data.map((r) => r.name)).toEqual([
      "check-deploy--11111111-1111-1111-1111-111111111111",
      "daily-standup--22222222-2222-2222-2222-222222222222",
    ]);

    expect(earliestNextScheduleMs(path, nowMs)).toBe(localDateTimeToUtcMs("2026-12-24T14:05", "UTC"));
    expect(collectDueSchedules(path, nowMs)).toEqual([]);

    nowMs = Date.parse("2026-12-24T14:06:12Z");
    const firstDue = collectDueSchedules(path, nowMs);
    expect(firstDue).toHaveLength(1);
    expect(firstDue[0]?.displayName).toBe("check-deploy");

    expect(collectDueSchedules(path, nowMs + 10_000)).toEqual([]);
    const afterSingle = await reloaded.get(ctx(), created.name);
    expect(afterSingle?.state).toBe("completed");

    nowMs = Date.parse("2026-12-24T14:32:00Z");
    const cronDue = collectDueSchedules(path, nowMs);
    expect(cronDue).toHaveLength(1);
    expect(cronDue[0]?.displayName).toBe("daily-standup");
    expect(collectDueSchedules(path, nowMs + 30_000)).toEqual([]);

    cronDue[0]?.disable();
    const disabled = await reloaded.get(ctx(), "daily-standup--22222222-2222-2222-2222-222222222222");
    expect(disabled?.state).toBe("inactive");
  });
});

describe("Ring0 next-wake calculation and file sync", () => {
  it("picks 60s ahead during active work, else earliest task or hourly prune", () => {
    const nowMs = Date.parse("2026-12-24T14:10:00Z");
    expect(computeNextWakeMs({ nowMs, activeWork: true, nextTaskMs: nowMs + 3_600_000 })).toBe(
      nowMs + 60_000,
    );
    expect(computeNextWakeMs({ nowMs, activeWork: false, nextTaskMs: null })).toBe(
      Date.parse("2026-12-24T15:00:00Z"),
    );
    expect(
      computeNextWakeMs({ nowMs, activeWork: false, nextTaskMs: Date.parse("2026-12-24T14:25:00Z") }),
    ).toBe(Date.parse("2026-12-24T14:25:00Z"));
  });

  it("writes epoch seconds when parent dir exists and skips cleanly otherwise", () => {
    const dir = makeTempDir();
    const wakeFile = join(dir, "next-wake");
    expect(writeRing0NextWake(1_798_144_800_123, wakeFile)).toBe(true);
    expect(readFileSync(wakeFile, "utf8")).toBe("1798144801\n");
    expect(writeRing0NextWake(1_798_144_800_123, join(dir, "nonexistent", "next-wake"))).toBe(false);
  });
});
