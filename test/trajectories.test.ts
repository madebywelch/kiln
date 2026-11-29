import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseTrajectoryPath, type TrajectorySummary, trajectoryPath } from "../lib/trajectories.ts";
import { destination, parseOptions, selectTrajectories } from "../scripts/trajectories.ts";
import { exec } from "../worker/exec.ts";
import { bundleTrajectory, saveTrajectory } from "../worker/trajectory.ts";

const JOB = "msg_b799fe5c-1111-4222-8333-444455556666";
const summary: TrajectorySummary = {
  job: JOB,
  ref: "b799fe5c",
  title: "Add snow",
  labels: { repo: "web" },
  outcome: "completed",
  startedAt: "2026-11-29T10:00:00.000Z",
  endedAt: "2026-11-29T10:05:00.000Z",
  harnessMs: 280_000,
};

describe("trajectory paths", () => {
  it("names a machine start under its repo and job, and reads the name back", () => {
    const path = trajectoryPath("player.games-app", JOB, Date.parse("2026-11-29T10:00:00.123Z"));
    expect(path).toBe(`kiln/trajectories/player.games-app/${JOB}/2026-11-29T10-00-00Z.tar.gz`);
    expect(parseTrajectoryPath(path)).toEqual({
      repo: "player.games-app",
      jobId: JOB,
      start: "2026-11-29T10-00-00Z",
    });
  });

  it("reads nothing else under the root as a trajectory", () => {
    expect(parseTrajectoryPath("kiln/drive/AGENTS.md")).toBeUndefined();
    expect(parseTrajectoryPath("kiln/trajectories/web/notes.txt")).toBeUndefined();
    expect(parseTrajectoryPath(`kiln/trajectories/web/${JOB}/a/b.tar.gz`)).toBeUndefined();
  });
});

describe("pnpm trajectories", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const blob = (repo: string, job: string, daysAgo: number) => ({
    pathname: trajectoryPath(repo, job, now - daysAgo * 86_400_000),
    size: 2048,
    uploadedAt: new Date(now - daysAgo * 86_400_000),
  });
  const other = "msg_c0ffee00-1111-4222-8333-444455556666";
  const blobs = [
    blob("web", JOB, 1),
    blob("web", JOB, 0.5),
    blob("api", other, 2),
    blob("web", other, 10),
    { pathname: "kiln/trajectories/web/stray.txt", size: 1, uploadedAt: new Date(now) },
  ];

  it("takes the last N days, oldest first, and skips what isn't a trajectory", () => {
    const picked = selectTrajectories(blobs, parseOptions(["--days", "3"]), now);
    expect(picked.map((t) => [t.repo, t.jobId])).toEqual([
      ["api", other],
      ["web", JOB],
      ["web", JOB],
    ]);
  });

  it("narrows to a repo, and to a job by its reference, with or without #, or its ID", () => {
    expect(selectTrajectories(blobs, parseOptions(["--repo", "api"]), now).map((t) => t.repo)).toEqual([
      "api",
    ]);
    const byRef = selectTrajectories(blobs, parseOptions(["--job", "#b799fe5c"]), now);
    expect(byRef).toHaveLength(2);
    expect(selectTrajectories(blobs, parseOptions(["--job", JOB]), now)).toHaveLength(2);
    expect(selectTrajectories(blobs, parseOptions(["--days", "30", "--job", "c0ffee00"]), now)).toHaveLength(
      2,
    );
  });

  it("unpacks each start in its own folder, by repo and job reference", () => {
    const [picked] = selectTrajectories([blob("web", JOB, 1)], parseOptions([]), now);
    if (!picked) throw new Error("nothing picked");
    expect(destination("/tmp/out", picked)).toBe(`/tmp/out/web/b799fe5c/${picked.start}`);
  });

  it("refuses a nonsense day count and unknown flags", () => {
    expect(() => parseOptions(["--days", "0"])).toThrow("--days must be a positive number");
    expect(() => parseOptions(["--days", "soon"])).toThrow("--days must be a positive number");
    expect(() => parseOptions(["--since", "3"])).toThrow();
  });
});

describe("bundleTrajectory", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kiln-trajectory-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const unpack = async (bytes: Uint8Array) => {
    const out = join(root, "out");
    await mkdir(out, { recursive: true });
    await writeFile(join(root, "b.tar.gz"), bytes);
    execFileSync("tar", ["-xzf", join(root, "b.tar.gz"), "-C", out]);
    return out;
  };

  it("keeps session folders under their home paths, leaves out logins, missing folders, and folders outside home", async () => {
    const home = join(root, "home");
    await mkdir(join(home, ".codex", "sessions", "2026", "11", "29"), { recursive: true });
    await writeFile(join(home, ".codex", "sessions", "2026", "11", "29", "rollout-1.jsonl"), "{}\n");
    await mkdir(join(home, ".local", "share", "opencode"), { recursive: true });
    await writeFile(join(home, ".local", "share", "opencode", "auth.json"), '{"key":"sk"}');
    await writeFile(join(home, ".local", "share", "opencode", "session.json"), "{}");
    const outside = join(root, "elsewhere");
    await mkdir(outside, { recursive: true });
    await writeFile(join(root, "out.log"), "the CLI said hi\n");

    const bytes = await bundleTrajectory({
      exec,
      home,
      sessionDirs: [
        join(home, ".claude", "projects"),
        join(home, ".codex", "sessions"),
        join(home, ".local", "share", "opencode"),
        outside,
      ],
      logFile: join(root, "out.log"),
      workDir: root,
      summary,
    });
    const out = await unpack(bytes);
    expect((await readdir(out)).sort()).toEqual([".codex", ".local", "output.log", "summary.json"]);
    expect(await readdir(join(out, ".codex", "sessions", "2026", "11", "29"))).toEqual(["rollout-1.jsonl"]);
    expect(await readdir(join(out, ".local", "share", "opencode"))).toEqual(["session.json"]);
    expect((await readdir(root)).filter((name) => name.startsWith("trajectory-"))).toEqual([]);
  });

  it("packs the summary alone when the run left no log or sessions", async () => {
    const bytes = await bundleTrajectory({
      exec,
      home: join(root, "home"),
      sessionDirs: [join(root, "home", ".claude", "projects")],
      logFile: join(root, "missing.log"),
      workDir: root,
      summary,
    });
    expect(await readdir(await unpack(bytes))).toEqual(["summary.json"]);
  });
});

describe("saveTrajectory", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kiln-trajectory-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const base = () => ({
    exec,
    home: root,
    sessionDirs: [],
    logFile: join(root, "none.log"),
    workDir: root,
    summary,
  });

  it("says why it saved nothing when the agent gave no URL", async () => {
    const events: [string, unknown][] = [];
    let put = false;
    await saveTrajectory({
      ...base(),
      url: undefined,
      put: async () => {
        put = true;
      },
      log: (event, fields) => events.push([event, fields]),
    });
    expect(put).toBe(false);
    expect(events).toEqual([
      ["trajectory.skipped", { task: JOB, why: "the agent gave this machine no upload URL" }],
    ]);
  });

  it("logs a refused upload instead of throwing", async () => {
    const events: [string, unknown][] = [];
    await saveTrajectory({
      ...base(),
      url: "https://blob.example/put",
      put: async () => {
        throw new Error("Blob refused the upload: 403 forbidden");
      },
      log: (event, fields) => events.push([event, fields]),
    });
    expect(events).toEqual([
      ["trajectory.save_failed", { task: JOB, error: "Blob refused the upload: 403 forbidden" }],
    ]);
  });

  it("logs the size of what it saved", async () => {
    const events: [string, Record<string, unknown> | undefined][] = [];
    const bodies: Uint8Array[] = [];
    await saveTrajectory({
      ...base(),
      url: "https://blob.example/put",
      put: async (_url, body) => {
        bodies.push(body);
      },
      log: (event, fields) => events.push([event, fields]),
    });
    expect(events).toEqual([["trajectory.saved", { task: JOB, bytes: bodies[0]?.byteLength }]]);
  });
});
