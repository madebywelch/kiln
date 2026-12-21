import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Board, ClaimedTask } from "@vercel/board";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { answerJob, postJob, readJob, steerJob } from "../lib/board-jobs.ts";
import type { McpServer, RepoConfig } from "../lib/deployment.ts";
import {
  ANSWER_WAIT_LABEL,
  artifactPath,
  BRANCH_LABEL,
  FAILED_STARTS_LABEL,
  FULL_BRIEF_FILE,
  FULL_REPORT_FILE,
  INFERENCE_KIND,
  JOBS_CHANNEL,
  type JobSpec,
  jobRef,
  MAX_JOB_LABELS,
  OUT_OF_MEMORY,
  REPORT_LABEL,
  RESUME_LABEL,
  RESUMED_AT_LABEL,
  RUN_LABELS,
  STACKED_ON_LABEL,
  SWARM_NOTES_FILE,
  WAIT_MODEL_LABEL,
  WAIT_SINCE_LABEL,
  WAIT_UNTIL_LABEL,
} from "../lib/jobs.ts";
import { createWork } from "../lib/work.ts";
import { type Exec, exec } from "../worker/exec.ts";
import {
  claudeReport,
  harnessInvocation,
  mcpFilePath,
  opencodeReport,
  piError,
  piReport,
  resolveMcp,
  topEffort,
} from "../worker/harness.ts";
import {
  buildPrompt,
  CLAIM_LOST,
  collectArtifacts,
  fetchInputs,
  firstLine,
  harnessEnv,
  harnessRateLimit,
  KEEP_AFTER_MS,
  type OpenPullRequest,
  type Outcome,
  oomKills,
  type PullRequestState,
  type RegistryEntry,
  resumePrompt,
  runJob,
  SHUTDOWN,
  sinceLastRun,
} from "../worker/job.ts";
import { type Mask, secretMask } from "../worker/mask.ts";
import { testBoard } from "./fixtures/board.ts";

const FAKE = join(import.meta.dirname, "fixtures", "fake-harness.mjs");
const registry: Record<string, RepoConfig> = { web: { github: "acme/web", description: "the website" } };

const spec: JobSpec = {
  repo: "web",
  kind: "change",
  title: "Add snow",
  brief: "Make it snow on the landing page.",
  harness: "claude",
  model: "opus",
  effort: "high",
  origin: { channelId: "C0123", threadTs: "1731712345.000100" },
};

let root: string;
let remote: string;
let team: Board;
let worker: Board;
let pullRequests: Parameters<OpenPullRequest>[0][];

const git = (args: string[], cwd?: string) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

beforeAll(async () => {
  await chmod(FAKE, 0o755);
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kiln-worker-"));
  remote = join(root, "remote.git");
  git(["init", "--quiet", "--bare", "-b", "main", remote]);
  const seed = join(root, "seed");
  git(["clone", "--quiet", remote, seed]);
  await writeFile(join(seed, "README.md"), "# web\n");
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "init"], seed);
  git(["push", "--quiet", "origin", "HEAD:main"], seed);

  team = testBoard();
  worker = team.as("claude-1");
  pullRequests = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function claim(): Promise<ClaimedTask> {
  const claimed = await worker.tasks.claim({
    channel: JOBS_CHANNEL,
    label: { kiln: "job" },
    from: ["board:client"],
    lease: 300,
  });
  if (!claimed) throw new Error("nothing to claim");
  return claimed;
}

interface RunOptions {
  pushRetryDelaysMs?: readonly number[];
  mode: string;
  /** The machine's work directory: the same one again is the same machine, resumed. */
  workDir?: string;
  cloneUrl?: (github: string) => string;
  signal?: AbortSignal;
  timeoutMs?: number;
  registry?: Record<string, RegistryEntry>;
  harnessEnv?: NodeJS.ProcessEnv;
  guidance?: string;
  rules?: string;
  mcpServers?: Record<string, McpServer>;
  inference?: { baseURL: string; apiKey: string };
  mask?: Mask;
  sessionLogs?: string[];
  answerWaitMs?: number;
  home?: string;
  trajectoryUrl?: string;
  putTrajectory?: (url: string, body: Uint8Array) => Promise<void>;
  /** The machine's count of processes killed for memory, each time the worker reads it. */
  oomKills?: () => Promise<number | undefined>;
  /** Runs before each command the worker runs, as when someone pushes while the job works. */
  beforeExec?: (command: string, args: readonly string[]) => void;
  promptCacheTtl?: "5m" | "1h";
  /** What GitHub says of the pull request a stacked job stacks on. Default: open, on main. */
  pullRequestState?: PullRequestState;
  events?: { event: string; fields: Record<string, unknown> }[];
  /** How long the fake CLI's first pass takes in `steerable` mode. */
  passMs?: number;
  steerPollMs?: number;
}

interface Record_ {
  args: string[];
  stdin: string;
  head?: string;
  mcp?: { path: string; text: string; mode: number } | null;
  models?: string | null;
  env: {
    GH_TOKEN: string | null;
    BOARD_TOKEN: string | null;
    ANTHROPIC_BASE_URL?: string | null;
    ANTHROPIC_API_KEY?: string | null;
    INFERENCE_API_KEY?: string | null;
    CLAUDE_CODE_OAUTH_TOKEN?: string | null;
    PI_CODING_AGENT_DIR?: string | null;
    PI_OFFLINE?: string | null;
  };
}

async function work(
  options: RunOptions,
): Promise<{ outcome: Outcome; record: Record_; runs: { args: string[]; token: string | null }[] }> {
  const recordFile = join(root, `record-${Math.random()}.json`);
  const fakeExec: Exec = (command, args, execOptions = {}) => {
    options.beforeExec?.(command, args);
    return exec(command, args, {
      ...execOptions,
      env: {
        ...(execOptions.env ?? process.env),
        FAKE_MODE: options.mode,
        FAKE_RECORD: recordFile,
        ...(options.passMs ? { FAKE_PASS_MS: String(options.passMs) } : {}),
      },
    });
  };
  const outcome = await runJob({
    board: worker,
    claim: await claim(),
    profile: "claude-1",
    workDir: options.workDir ?? join(root, "work"),
    exec: fakeExec,
    bins: { claude: FAKE, pi: FAKE, opencode: FAKE },
    cloneUrl: options.cloneUrl ?? (() => remote),
    openPullRequest: async (input) => {
      pullRequests.push(input);
      return "https://github.com/acme/web/pull/7";
    },
    pullRequestState: options.pullRequestState ?? (async () => ({ state: "open", base: "main" })),
    timeoutMs: options.timeoutMs ?? 30_000,
    signal: options.signal ?? new AbortController().signal,
    log: (event, fields = {}) => options.events?.push({ event, fields }),
    branchOwner: "octo",
    registry: options.registry ?? registry,
    ...(options.harnessEnv ? { harnessEnv: options.harnessEnv } : {}),
    ...(options.guidance ? { guidance: options.guidance } : {}),
    ...(options.rules ? { rules: options.rules } : {}),
    pushRetryDelaysMs: options.pushRetryDelaysMs ?? [],
    ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
    ...(options.inference ? { inference: options.inference } : {}),
    ...(options.mask ? { mask: options.mask } : {}),
    ...(options.sessionLogs ? { sessionLogs: options.sessionLogs } : {}),
    ...(options.answerWaitMs ? { answerWaitMs: options.answerWaitMs } : {}),
    ...(options.home ? { home: options.home } : {}),
    ...(options.trajectoryUrl ? { trajectoryUrl: options.trajectoryUrl } : {}),
    ...(options.putTrajectory ? { putTrajectory: options.putTrajectory } : {}),
    ...(options.oomKills ? { oomKills: options.oomKills } : {}),
    ...(options.promptCacheTtl ? { promptCacheTtl: options.promptCacheTtl } : {}),
    ...(options.steerPollMs ? { steerPollMs: options.steerPollMs } : {}),
  });
  let record: Record_ = { args: [], stdin: "", env: { GH_TOKEN: null, BOARD_TOKEN: null } };
  try {
    record = JSON.parse(await readFile(recordFile, "utf8"));
  } catch {}
  let runs: { args: string[]; token: string | null }[] = [];
  try {
    runs = (await readFile(`${recordFile}.runs`, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  } catch {}
  return { outcome, record, runs };
}

async function rootOf(id: string) {
  return (await team.thread(id, { limit: 1 })).message;
}

/** The branch every job here gets: its owner, then its title ("Add snow"). Each test has a fresh remote. */
const BRANCH = "octo/add-snow";

function remoteFiles(branch: string): string[] {
  return git(["--git-dir", remote, "ls-tree", "-r", "--name-only", branch]).split("\n");
}

describe("failure paths", () => {
  it("fails a job whose repo the worker does not know", async () => {
    const job = await postJob(team, spec);
    const { outcome } = await work({ mode: "change", registry: {} });
    expect(outcome).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("not in this job's settings"),
    });
    const settled = await rootOf(job.id);
    expect(settled.task?.state).toBe("failed");
    expect(settled.labels[REPORT_LABEL]).toBe("pending");
  });

  it("fails a job whose harness exits non-zero, with the output tail in the log", async () => {
    const job = await postJob(team, spec);
    const { outcome } = await work({ mode: "fail" });
    expect(outcome).toMatchObject({ kind: "failed", reason: "claude exited 3" });
    const { job: view, log } = await readJob(team, job.id);
    expect(view.state).toBe("failed");
    expect(view.reason).toBe("claude exited 3");
    expect(log.at(-1)?.text).toContain("boom: rate limited");
  });

  it("says a failed job's machine ran out of memory when its kernel killed processes during the run", async () => {
    const job = await postJob(team, spec);
    const counts = [3, 5];
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const { outcome } = await work({ mode: "fail", events, oomKills: async () => counts.shift() });
    expect(outcome).toMatchObject({
      kind: "failed",
      reason: `${OUT_OF_MEMORY} (2 processes killed): claude exited 3`,
    });
    expect((await readJob(team, job.id)).job.reason).toBe(
      `${OUT_OF_MEMORY} (2 processes killed): claude exited 3`,
    );
    expect(events).toContainEqual({
      event: "job.out_of_memory",
      fields: { task: job.id, killed: 2, outcome: "failed" },
    });
  });

  it("leaves a failed job's reason alone when nothing was killed for memory, or the machine doesn't say", async () => {
    await postJob(team, spec);
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const steady = await work({ mode: "fail", events, oomKills: async () => 4 });
    expect(steady.outcome).toMatchObject({ kind: "failed", reason: "claude exited 3" });
    await postJob(team, spec);
    const silent = await work({ mode: "fail", events, oomKills: async () => undefined });
    expect(silent.outcome).toMatchObject({ kind: "failed", reason: "claude exited 3" });
    expect(events.filter(({ event }) => event === "job.out_of_memory")).toEqual([]);
  });

  it("logs a kill for memory on a job that still finished, and reports the job as it ended", async () => {
    await postJob(team, { ...spec, kind: "investigate" });
    const counts = [0, 1];
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const { outcome } = await work({ mode: "nothing", events, oomKills: async () => counts.shift() });
    expect(outcome.kind).toBe("completed");
    expect(events).toContainEqual({
      event: "job.out_of_memory",
      fields: { task: expect.any(String), killed: 1, outcome: "completed" },
    });
  });

  it("reads the kernel's count of kills for memory, and nothing where there is no count", async () => {
    const vmstat = join(root, "vmstat");
    await writeFile(vmstat, "nr_free_pages 1024\noom_kill 7\noom_kill_other 99\n");
    expect(await oomKills(vmstat)).toBe(7);
    await writeFile(vmstat, "nr_free_pages 1024\n");
    expect(await oomKills(vmstat)).toBeUndefined();
    expect(await oomKills(join(root, "no-such-file"))).toBeUndefined();
  });

  it("fails a job whose harness reports an error", async () => {
    await postJob(team, spec);
    const { outcome } = await work({ mode: "claude-error" });
    expect(outcome).toMatchObject({ kind: "failed", reason: expect.stringContaining("usage limit reached") });
  });

  it("fails a job that runs past its timeout", async () => {
    await postJob(team, spec);
    const { outcome } = await work({ mode: "hang", timeoutMs: 500 });
    expect(outcome).toMatchObject({ kind: "failed", reason: "claude timed out after 0m" });
  });

  it("abandons a job whose claim was lost, without settling it", async () => {
    const job = await postJob(team, spec);
    const lost = new AbortController();
    setTimeout(() => lost.abort(CLAIM_LOST), 300);
    const { outcome } = await work({ mode: "hang", signal: lost.signal });
    expect(outcome).toEqual({ kind: "abandoned", why: CLAIM_LOST });
    const root = await rootOf(job.id);
    expect(root.task?.state).toBe("claimed");
    expect(root.labels[REPORT_LABEL]).toBeUndefined();
  });

  it("clears what belonged to the run when it settles: a spent priority, its failed starts, its last resume", async () => {
    const job = await postJob(team, { ...spec, priority: true });
    await team.label(job.id, {
      set: { [FAILED_STARTS_LABEL]: "2: setup: npm exploded", [RESUMED_AT_LABEL]: new Date().toISOString() },
    });
    await work({ mode: "change" });
    const { labels } = await rootOf(job.id);
    for (const name of RUN_LABELS) expect(labels).not.toHaveProperty(name);
    expect(labels[REPORT_LABEL]).toBe("pending");
  });

  it("settles a finished run when the board refuses its labels, so the job doesn't run again", async () => {
    const job = await postJob(team, { ...spec, kind: "investigate" });
    const held = Object.keys((await rootOf(job.id)).labels).filter((name) => !name.startsWith("board."));
    const room = MAX_JOB_LABELS - held.length - 1;
    const filler = Array.from({ length: room }, (_, index) => [`filler-${index}`, "x"]);
    await team.label(job.id, { set: Object.fromEntries(filler) });
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const { outcome } = await work({ mode: "nothing", events });
    expect(outcome.kind).toBe("completed");
    const settled = await rootOf(job.id);
    expect(settled.task?.state).toBe("completed");
    expect(settled.labels[REPORT_LABEL]).toBeUndefined();
    expect(events).toContainEqual({
      event: "job.labels_refused",
      fields: expect.objectContaining({ task: job.id, labels: [REPORT_LABEL] }),
    });
    expect(events.map((entry) => entry.event)).not.toContain("job.settle_failed");
  });

  it("hands a job back to the queue on shutdown", async () => {
    const job = await postJob(team, spec);
    const stop = new AbortController();
    setTimeout(() => stop.abort(SHUTDOWN), 300);
    const { outcome } = await work({ mode: "hang", signal: stop.signal });
    expect(outcome).toEqual({ kind: "abandoned", why: SHUTDOWN });
    expect((await rootOf(job.id)).task?.state).toBe("ready");
  });
});

describe("steering", () => {
  /** Sends a steer once the fake CLI has started, as a person would while it works. */
  function steerOnce(id: () => string, message: string, when: "now" | "next", afterMs: number) {
    let sent = false;
    return (command: string) => {
      if (command !== FAKE || sent) return;
      sent = true;
      setTimeout(() => void steerJob(team, id(), message, when), afterMs);
    };
  }

  it("stops the CLI for a `now` steer and continues its session with the new instructions", async () => {
    const job = await postJob(team, spec);
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const { outcome, record, runs } = await work({
      mode: "steerable",
      steerPollMs: 50,
      events,
      beforeExec: steerOnce(() => job.id, "Use red and green.", "now", 200),
    });
    expect(outcome).toMatchObject({ kind: "completed", report: "Followed: - Use red and green." });
    expect(runs).toHaveLength(2);
    expect(runs[1]?.args).toEqual(expect.arrayContaining(["--resume", "ses-claude-1"]));
    expect(record.stdin).toContain("You were stopped mid-step");
    expect(events).toContainEqual({ event: "job.steered", fields: { task: job.id, when: "now", steers: 1 } });
  });

  it("lets the CLI finish its pass for a `next` steer, then continues its session with it", async () => {
    const job = await postJob(team, spec);
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const { outcome, record, runs } = await work({
      mode: "steerable",
      passMs: 800,
      steerPollMs: 50,
      events,
      beforeExec: steerOnce(() => job.id, "Also update the docs.", "next", 100),
    });
    expect(outcome).toMatchObject({ kind: "completed", report: "Followed: - Also update the docs." });
    expect(runs).toHaveLength(2);
    expect(record.stdin).toContain("Before this job finishes, a person sent it new instructions.");
    expect(events).toContainEqual({
      event: "job.steered",
      fields: { task: job.id, when: "next", steers: 1 },
    });
  });

  it("continues a Pi session the same way, by the name it gave it", async () => {
    const job = await postJob(team, { ...spec, harness: "pi", model: undefined });
    const { outcome, runs } = await work({
      mode: "steerable",
      steerPollMs: 50,
      inference: { baseURL: "https://inference.example/v1", apiKey: "k" },
      beforeExec: steerOnce(() => job.id, "Use red and green.", "now", 200),
    });
    expect(outcome).toMatchObject({ kind: "completed", report: "Followed: - Use red and green." });
    const sessions = runs.map((run) => run.args[run.args.indexOf("--session-id") + 1]);
    expect(sessions).toHaveLength(2);
    expect(sessions[1]).toBe(sessions[0]);
  });

  it("reads a steer sent while the job was queued in its first prompt, with no second pass", async () => {
    const job = await postJob(team, spec);
    await steerJob(team, job.id, "Keep it subtle.", "next");
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const { record, runs } = await work({ mode: "change", steerPollMs: 50, events });
    expect(runs).toHaveLength(1);
    expect(record.stdin).toContain("Keep it subtle.");
    expect(events.map((entry) => entry.event)).not.toContain("job.steered");
  });
});

describe("branch names", () => {
  it("names the branch for its owner and title, and labels the job with it for later runs", async () => {
    const job = await postJob(team, spec);
    await work({ mode: "change" });
    expect((await rootOf(job.id)).labels[BRANCH_LABEL]).toBe(BRANCH);
    expect(remoteFiles(BRANCH)).toContain("theme.css");
  });

  it("adds the job's reference when the name is someone else's branch, and leaves theirs alone", async () => {
    git(["--git-dir", remote, "branch", BRANCH, "main"]);
    const before = git(["--git-dir", remote, "rev-parse", BRANCH]);
    const job = await postJob(team, spec);
    await work({ mode: "change" });
    const branch = `${BRANCH}-${jobRef(job.id)}`;
    expect((await rootOf(job.id)).labels[BRANCH_LABEL]).toBe(branch);
    expect(remoteFiles(branch)).toContain("theme.css");
    expect(git(["--git-dir", remote, "rev-parse", BRANCH])).toBe(before);
  });

  it("keeps the branch a job was labeled with, even when its title would name another", async () => {
    const job = await postJob(team, spec);
    await team.label(job.id, { set: { [BRANCH_LABEL]: "octo/earlier-name" } });
    await work({ mode: "change" });
    expect(remoteFiles("octo/earlier-name")).toContain("theme.css");
    expect(() => remoteFiles(BRANCH)).toThrow();
  });
});

describe("continuing a pull request", () => {
  const PR_BRANCH = "octo/fix-ci";

  /** An open pull request's branch on the remote: one commit past main, by someone else. */
  async function pullRequestBranch(): Promise<string> {
    const seed = join(root, "pr-seed");
    git(["clone", "--quiet", remote, seed]);
    git(["switch", "--quiet", "-c", PR_BRANCH], seed);
    await writeFile(join(seed, "ci.yml"), "on: push\n");
    git(["add", "-A"], seed);
    git(["commit", "--quiet", "-m", "Earlier work"], seed);
    git(["push", "--quiet", "origin", PR_BRANCH], seed);
    return git(["rev-parse", "HEAD"], seed);
  }
  const continuing = (head: string): JobSpec => ({
    ...spec,
    title: "Fix CI",
    continues: { repo: "web", number: 12, branch: PR_BRANCH, head },
  });

  it("adds its commits on top of the pull request's branch and reports that pull request", async () => {
    const head = await pullRequestBranch();
    const job = await postJob(team, continuing(head));
    const { outcome, record } = await work({ mode: "change" });
    expect(outcome).toMatchObject({ kind: "completed", result: "PR: https://github.com/acme/web/pull/7" });
    expect(remoteFiles(PR_BRANCH)).toEqual(expect.arrayContaining(["ci.yml", "theme.css"]));
    expect(git(["--git-dir", remote, "rev-parse", `${PR_BRANCH}~1`])).toBe(head);
    expect(record.stdin).toContain("branch of pull request #12");
    expect(pullRequests).toEqual([expect.objectContaining({ head: PR_BRANCH })]);
    expect(() => remoteFiles(BRANCH)).toThrow();
    expect((await rootOf(job.id)).labels[BRANCH_LABEL]).toBe(PR_BRANCH);
  });

  it("fails, keeping what someone pushed during the job, instead of force-pushing over it", async () => {
    const head = await pullRequestBranch();
    await postJob(team, continuing(head));
    let moved = "";
    const { outcome } = await work({
      mode: "change",
      beforeExec: (command, args) => {
        if (command !== "git" || args[0] !== "push" || moved) return;
        const other = join(root, "other");
        git(["clone", "--quiet", "-b", PR_BRANCH, remote, other]);
        writeFileSync(join(other, "review.md"), "fix\n");
        git(["add", "-A"], other);
        git(["commit", "--quiet", "-m", "Review fix"], other);
        git(["push", "--quiet", "origin", PR_BRANCH], other);
        moved = git(["rev-parse", "HEAD"], other);
      },
    });
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(JSON.stringify(outcome)).toContain("changed on GitHub while the job ran");
    expect(git(["--git-dir", remote, "rev-parse", PR_BRANCH])).toBe(moved);
  });

  it("reports no changes, not the pull request, when it added no commits", async () => {
    await postJob(team, continuing(await pullRequestBranch()));
    const { outcome } = await work({ mode: "nothing" });
    expect(outcome).toMatchObject({ kind: "completed", result: "No changes made." });
    expect(pullRequests).toEqual([]);
  });

  it("reports the pull request when its branch was rewritten after the job was started", async () => {
    await pullRequestBranch();
    await postJob(team, continuing("deadbeefdeadbeef"));
    const { outcome } = await work({ mode: "change" });
    expect(outcome).toMatchObject({ kind: "completed", result: "PR: https://github.com/acme/web/pull/7" });
    expect(remoteFiles(PR_BRANCH)).toEqual(expect.arrayContaining(["ci.yml", "theme.css"]));
  });

  it("reports no changes when its branch was rewritten and the job added nothing", async () => {
    await pullRequestBranch();
    await postJob(team, continuing("deadbeefdeadbeef"));
    const { outcome } = await work({ mode: "nothing" });
    expect(outcome).toMatchObject({ kind: "completed", result: "No changes made." });
  });

  it("fails, rather than starting over from main, when the pull request's branch is gone", async () => {
    const head = await pullRequestBranch();
    git(["--git-dir", remote, "branch", "-D", PR_BRANCH]);
    await postJob(team, continuing(head));
    const { outcome, record } = await work({ mode: "change" });
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(JSON.stringify(outcome)).toContain("no longer on GitHub");
    expect(record.args).toEqual([]);
  });
});

describe("stacking on a pull request", () => {
  const PARENT = "octo/add-the-table";

  /** An open pull request's branch on the remote, one commit past main: the work this job builds on. */
  async function parentBranch(): Promise<string> {
    const seed = join(root, "parent-seed");
    git(["clone", "--quiet", remote, seed]);
    git(["switch", "--quiet", "-c", PARENT], seed);
    await writeFile(join(seed, "table.sql"), "create table audit ();\n");
    git(["add", "-A"], seed);
    git(["commit", "--quiet", "-m", "Add the table"], seed);
    git(["push", "--quiet", "origin", PARENT], seed);
    const head = git(["rev-parse", "HEAD"], seed);
    git(["--git-dir", remote, "update-ref", "refs/pull/12/head", head]);
    return head;
  }

  /**
   * Squash-merges the pull request into main on the remote and deletes its branch, as GitHub does, after `alsoOnMain`
   * lands a file on main too. Returns main's new head.
   */
  function squashParent(alsoOnMain?: { readonly file: string; readonly text: string }): string {
    const seed = join(root, `merge-${Math.random()}`);
    git(["clone", "--quiet", remote, seed]);
    if (alsoOnMain) {
      writeFileSync(join(seed, alsoOnMain.file), alsoOnMain.text);
      git(["add", "-A"], seed);
      git(["commit", "--quiet", "-m", `Add ${alsoOnMain.file}`], seed);
    }
    git(["merge", "--quiet", "--squash", `origin/${PARENT}`], seed);
    git(["commit", "--quiet", "-m", "Add the table (#12)"], seed);
    git(["push", "--quiet", "origin", "HEAD:main", `:${PARENT}`], seed);
    return git(["rev-parse", "HEAD"], seed);
  }

  /** Runs `then` once, as the coding CLI starts: the pull request merges while the job works. */
  const whileRunning = (then: () => void) => {
    let done = false;
    return (command: string) => {
      if (command !== FAKE || done) return;
      done = true;
      then();
    };
  };
  const merged: PullRequestState = async () => ({ state: "merged", base: "main" });
  const stacking = (head: string): JobSpec => ({
    ...spec,
    stackedOn: { repo: "web", number: 12, branch: PARENT, head },
  });

  it("starts its own branch from the pull request's and opens its pull request against it", async () => {
    const head = await parentBranch();
    const job = await postJob(team, stacking(head));
    const { outcome, record } = await work({ mode: "change" });
    expect(outcome).toMatchObject({
      kind: "completed",
      result: "Draft PR: https://github.com/acme/web/pull/7",
    });
    expect(remoteFiles(BRANCH)).toEqual(expect.arrayContaining(["table.sql", "theme.css"]));
    expect(git(["--git-dir", remote, "rev-parse", `${BRANCH}~1`])).toBe(head);
    expect(git(["--git-dir", remote, "rev-parse", PARENT])).toBe(head);
    expect(pullRequests).toEqual([expect.objectContaining({ head: BRANCH, base: PARENT })]);
    expect(record.stdin).toContain(`starts from ${PARENT}, the branch of pull request #12`);
    expect((await rootOf(job.id)).labels[BRANCH_LABEL]).toBe(BRANCH);
  });

  it("counts only its own commits: none means no pull request", async () => {
    await postJob(team, stacking(await parentBranch()));
    const { outcome } = await work({ mode: "nothing" });
    expect(outcome).toMatchObject({ kind: "completed", result: "No changes made." });
    expect(pullRequests).toEqual([]);
  });

  it("fails before it starts when the pull request it stacks on closed without merging and its branch is gone", async () => {
    const head = await parentBranch();
    git(["--git-dir", remote, "branch", "-D", PARENT]);
    await postJob(team, stacking(head));
    const { outcome, record } = await work({
      mode: "change",
      pullRequestState: async () => ({ state: "closed", base: "main" }),
    });
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(outcome.kind === "failed" && outcome.reason).toBe(
      `#12, the pull request this job stacks on, is closed without merging, but its branch ${PARENT} is gone from GitHub. Restore the branch and retry_job, or start the job again without stack_on`,
    );
    expect(record.args).toEqual([]);
  });

  it("starts from main, and targets it, when the pull request it stacks on merged before the job started", async () => {
    const head = await parentBranch();
    const main = squashParent();
    const job = await postJob(team, stacking(head));
    const { outcome, record } = await work({ mode: "change", pullRequestState: merged });
    expect(outcome).toMatchObject({
      kind: "completed",
      result:
        "Draft PR: https://github.com/acme/web/pull/7. #12, which it stacked on, merged before the job started, so it targets main.",
    });
    expect(git(["--git-dir", remote, "rev-parse", `${BRANCH}~1`])).toBe(main);
    expect(pullRequests).toEqual([expect.objectContaining({ head: BRANCH, base: "main" })]);
    expect(record.stdin).toContain(
      "It starts from main: pull request #12, whose changes this job builds on, merged into it before the job started. Your pull request targets main.",
    );
    expect((await rootOf(job.id)).labels[STACKED_ON_LABEL]).toBeUndefined();
  });

  it("moves its commits onto main, and targets it, when the pull request it stacks on merged while it ran", async () => {
    const head = await parentBranch();
    const job = await postJob(team, stacking(head));
    let main = "";
    const { outcome } = await work({
      mode: "change",
      pullRequestState: merged,
      beforeExec: whileRunning(() => {
        main = squashParent();
      }),
    });
    expect(outcome).toMatchObject({
      kind: "completed",
      result:
        "Draft PR: https://github.com/acme/web/pull/7. #12, which it stacked on, merged while the job ran, so it targets main, with the job's commits moved onto it.",
    });
    expect(git(["--git-dir", remote, "rev-parse", `${BRANCH}~1`])).toBe(main);
    expect(git(["--git-dir", remote, "rev-list", "--count", `main..${BRANCH}`])).toBe("1");
    expect(remoteFiles(BRANCH)).toEqual(expect.arrayContaining(["table.sql", "theme.css"]));
    expect(pullRequests).toEqual([expect.objectContaining({ head: BRANCH, base: "main" })]);
    expect((await rootOf(job.id)).labels[STACKED_ON_LABEL]).toBeUndefined();
  });

  it("targets main with its commits where they were, and says so, when moving them onto main conflicts", async () => {
    const head = await parentBranch();
    await postJob(team, stacking(head));
    const { outcome } = await work({
      mode: "change",
      pullRequestState: merged,
      beforeExec: whileRunning(() =>
        squashParent({ file: "theme.css", text: "body { background: rain; }\n" }),
      ),
    });
    expect(outcome).toMatchObject({
      kind: "completed",
      result:
        "Draft PR: https://github.com/acme/web/pull/7. #12, which it stacked on, merged while the job ran, so it targets main, but the job's commits conflict with main: until a change job continuing it brings main in, it also shows #12's commits.",
    });
    expect(git(["--git-dir", remote, "rev-parse", `${BRANCH}~1`])).toBe(head);
    expect(pullRequests).toEqual([expect.objectContaining({ head: BRANCH, base: "main" })]);
  });

  it("fails without pushing when the pull request it stacks on closed unmerged and its branch went while it ran", async () => {
    const head = await parentBranch();
    await postJob(team, stacking(head));
    const { outcome } = await work({
      mode: "change",
      pullRequestState: async () => ({ state: "closed", base: "main" }),
      beforeExec: whileRunning(() => git(["--git-dir", remote, "branch", "-D", PARENT])),
    });
    expect(outcome.kind === "failed" && outcome.reason).toMatch(
      /^#12, the pull request this job stacks on, is closed without merging/,
    );
    expect(() => remoteFiles(BRANCH)).toThrow();
    expect(pullRequests).toEqual([]);
  });

  it("stacks only the named repo of a project; the others start from their base branch", async () => {
    const head = await parentBranch();
    const api = join(root, "api.git");
    git(["init", "--quiet", "--bare", "-b", "main", api]);
    const seed = join(root, "api-seed");
    git(["clone", "--quiet", api, seed]);
    await writeFile(join(seed, "README.md"), "# api\n");
    git(["add", "-A"], seed);
    git(["commit", "--quiet", "-m", "init"], seed);
    git(["push", "--quiet", "origin", "HEAD:main"], seed);
    await postJob(team, { ...stacking(head), repo: "app" });
    const { outcome, record } = await work({
      mode: "project",
      registry: {
        app: {
          repos: [
            { key: "web", github: "acme/web" },
            { key: "api", github: "acme/api" },
          ],
        },
      },
      cloneUrl: (github) => (github === "acme/api" ? api : remote),
    });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(record.stdin).toContain(`In \`web/\`, ${BRANCH} starts from ${PARENT}`);
    expect(pullRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ github: "acme/web", base: PARENT }),
        expect.objectContaining({ github: "acme/api", base: "main" }),
      ]),
    );
  });
});

describe("pushing", () => {
  /** Makes the remote refuse the next `times` pushes, as GitHub does now and then with "(failed)". */
  function refusePushes(times: number) {
    const count = join(root, "refused");
    writeFileSync(
      join(remote, "hooks", "pre-receive"),
      `#!/bin/sh\nn=$(cat ${count} 2>/dev/null || echo 0)\nif [ "$n" -lt ${times} ]; then echo $((n + 1)) > ${count}; echo refused >&2; exit 1; fi\n`,
      { mode: 0o755 },
    );
  }

  it("retries a refused push and completes", async () => {
    refusePushes(1);
    await postJob(team, spec);
    const { outcome } = await work({ mode: "change", pushRetryDelaysMs: [0, 0] });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(remoteFiles(BRANCH)).toContain("theme.css");
  });

  it("fails with git's error once the retries run out", async () => {
    refusePushes(3);
    await postJob(team, spec);
    const { outcome } = await work({ mode: "change", pushRetryDelaysMs: [0, 0] });
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(JSON.stringify(outcome)).toContain("pre-receive hook declined");
  });
});

describe("change jobs", () => {
  it("commits, pushes the job's branch, opens a draft PR, and completes", async () => {
    const job = await postJob(team, spec);
    const { outcome, record } = await work({ mode: "change" });
    const branch = BRANCH;

    expect(outcome).toMatchObject({
      kind: "completed",
      result: "Draft PR: https://github.com/acme/web/pull/7",
    });
    expect(record.args).toEqual(
      expect.arrayContaining([
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        "opus",
        "--effort",
        "high",
      ]),
    );
    expect(record.stdin).toContain("Make it snow on the landing page.");
    expect(record.stdin).toContain(`on branch ${branch}`);
    expect(remoteFiles(branch)).toContain("theme.css");
    expect(git(["--git-dir", remote, "log", "-1", "--format=%s", branch])).toBe("Add snow");
    expect(pullRequests).toEqual([
      expect.objectContaining({ github: "acme/web", base: "main", head: branch, title: "Add snow" }),
    ]);
    expect(pullRequests[0]?.body).toContain("Added snow to the landing page.");

    const { job: view, log } = await readJob(team, job.id);
    expect(view.state).toBe("completed");
    expect(view.result).toBe("Draft PR: https://github.com/acme/web/pull/7");
    expect(log.map((entry) => entry.text)).toEqual([
      expect.stringMatching(/^Started by claude-1: claude opus\/high on acme\/web/),
      expect.stringMatching(/^\*\*Done\.\*\* Draft PR/),
    ]);
    expect((await rootOf(job.id)).labels[REPORT_LABEL]).toBe("pending");
  });

  it("keeps commits the harness made itself", async () => {
    const job = await postJob(team, spec);
    await work({ mode: "commit" });
    const branch = BRANCH;
    expect(git(["--git-dir", remote, "log", "-1", "--format=%s", branch])).toBe("Add snow");
    expect(pullRequests).toHaveLength(1);
  });

  it("completes without a PR when nothing changed", async () => {
    const job = await postJob(team, spec);
    const { outcome } = await work({ mode: "nothing" });
    expect(outcome).toMatchObject({ kind: "completed", result: "No changes made." });
    expect(pullRequests).toEqual([]);
    expect(() => remoteFiles(BRANCH)).toThrow();
  });

  it("blocks on a question, keeps the work on its machine unpushed, and continues the session with the answer", async () => {
    const job = await postJob(team, spec);
    const first = await work({ mode: "question" });
    expect(first.outcome).toMatchObject({ kind: "blocked", question: "Which colors should the theme use?" });
    const branch = BRANCH;
    expect(() => remoteFiles(branch)).toThrow();
    await expect(stat(join(root, "work", "jobs", job.id, "draft.css"))).resolves.toBeDefined();
    const blocked = await rootOf(job.id);
    expect(blocked.task?.state).toBe("blocked");
    expect(blocked.task?.blocked).toEqual({
      kind: "needs_input",
      reason: "Which colors should the theme use?",
    });
    expect(blocked.labels[RESUME_LABEL]).toBe("ses-claude-1");

    await answerJob(team, job.id, "Red and green.");
    const second = await work({ mode: "change" });
    expect(second.record.args).toEqual(expect.arrayContaining(["--resume", "ses-claude-1"]));
    expect(second.record.stdin).toContain("resumed on the same machine");
    expect(second.record.stdin).toContain("**Question:** Which colors should the theme use?");
    expect(second.record.stdin).toContain("Red and green.");
    expect(second.record.stdin).not.toContain("Started by");
    expect(second.record.stdin).not.toContain(spec.brief);
    expect(second.outcome).toMatchObject({ kind: "completed" });
    expect(remoteFiles(branch)).toEqual(expect.arrayContaining(["draft.css", "theme.css"]));
    expect((await rootOf(job.id)).labels).not.toHaveProperty(RESUME_LABEL);
  });

  it("continues a Pi session by the name it gave it", async () => {
    const endpoint = { baseURL: "https://llm.example.com", apiKey: "sk-endpoint" };
    const job = await postJob(team, { ...spec, harness: "pi", model: "gpt-6.2-sol" });
    const first = await work({ mode: "question", inference: endpoint });
    expect(first.outcome).toMatchObject({ kind: "blocked" });
    const session = (await rootOf(job.id)).labels[RESUME_LABEL] ?? "";
    expect(session).toBe(first.record.args[first.record.args.indexOf("--session-id") + 1]);

    await answerJob(team, job.id, "Red and green.");
    const second = await work({ mode: "change", inference: endpoint });
    expect(second.record.args).toEqual(expect.arrayContaining(["--session-id", session]));
    expect(second.record.stdin).toContain("resumed on the same machine");
    expect(second.outcome).toMatchObject({ kind: "completed" });
  });

  it("says how long it waits on its machine for the answer to a question, but not for secrets", async () => {
    const asked = await postJob(team, spec);
    const before = Date.now();
    await work({ mode: "question", answerWaitMs: 5 * 60_000 });
    const until = Date.parse((await rootOf(asked.id)).labels[ANSWER_WAIT_LABEL] ?? "");
    expect(until).toBeGreaterThanOrEqual(before + 5 * 60_000);
    expect(until).toBeLessThan(Date.now() + 5 * 60_000 + 1_000);

    const secrets = await postJob(team, { ...spec, title: "Charge the card" });
    await work({ mode: "secret", answerWaitMs: 5 * 60_000 });
    expect((await rootOf(secrets.id)).labels[ANSWER_WAIT_LABEL]).toBeUndefined();
  });

  it("starts over from the brief and the thread when the kept machine is gone", async () => {
    const job = await postJob(team, spec);
    await work({ mode: "question" });
    await answerJob(team, job.id, "Red and green.");
    const second = await work({ mode: "change", workDir: join(root, "other-machine") });
    expect(second.record.args).not.toContain("--resume");
    expect(second.record.stdin).toContain(spec.brief);
    expect(second.record.stdin).toContain("Red and green.");
    expect(second.outcome).toMatchObject({ kind: "completed" });
    expect(remoteFiles(BRANCH)).not.toContain("draft.css");
  });
});

describe("project jobs", () => {
  async function secondRemote(): Promise<string> {
    const cloud = join(root, "cloud.git");
    git(["init", "--quiet", "--bare", "-b", "main", cloud]);
    const seed = join(root, "cloud-seed");
    git(["clone", "--quiet", cloud, seed]);
    await writeFile(join(seed, "README.md"), "# cloud\n");
    git(["add", "-A"], seed);
    git(["commit", "--quiet", "-m", "init"], seed);
    git(["push", "--quiet", "origin", "HEAD:main"], seed);
    return cloud;
  }
  const project = {
    shop: {
      repos: [
        { key: "web", github: "acme/web" },
        { key: "cloud", github: "acme/cloud" },
      ],
    },
  };
  const shopSpec = { ...spec, repo: "shop" };

  it("clones every repo side by side and opens a draft PR for each one it changed", async () => {
    const cloud = await secondRemote();
    const job = await postJob(team, shopSpec);
    const { outcome, record } = await work({
      mode: "project",
      registry: project,
      cloneUrl: (github) => (github === "acme/cloud" ? cloud : remote),
    });
    expect(record.stdin).toContain("on project shop: fresh clones of its repos side by side");
    expect(record.stdin).toContain("- `web/`: acme/web");
    expect(record.stdin).toContain("- `cloud/`: acme/cloud");
    expect(record.stdin).toContain("opens a draft pull request for each");
    const branch = BRANCH;
    expect(remoteFiles(branch)).toContain("theme.css");
    expect(git(["--git-dir", cloud, "ls-tree", "-r", "--name-only", branch]).split("\n")).toContain(
      "theme.css",
    );
    expect(pullRequests.map((pr) => pr.github).sort()).toEqual(["acme/cloud", "acme/web"]);
    const bodies = Object.fromEntries(pullRequests.map((pr) => [pr.github, pr.body]));
    expect(bodies).toEqual({ "acme/cloud": "Snow in cloud.", "acme/web": "Snow across the shop." });
    expect(record.stdin).toContain("`.kiln/pr-<repo>.md`");
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(outcome.kind === "completed" && outcome.result).toMatch(/^Draft PRs: /);
  });

  it("continuing one pull request, adds to the other repos' pull requests from the same branch, and says so", async () => {
    const PR_BRANCH = "octo/new-pictures";
    const cloud = await secondRemote();
    const heads: Record<string, string> = {};
    for (const [key, url] of [
      ["web", remote],
      ["cloud", cloud],
    ] as const) {
      const seed = join(root, `${key}-pr-seed`);
      git(["clone", "--quiet", url, seed]);
      git(["switch", "--quiet", "-c", PR_BRANCH], seed);
      await writeFile(join(seed, `${key}-earlier.md`), "earlier\n");
      git(["add", "-A"], seed);
      git(["commit", "--quiet", "-m", "Earlier work"], seed);
      git(["push", "--quiet", "origin", PR_BRANCH], seed);
      heads[key] = git(["rev-parse", "HEAD"], seed);
    }
    await postJob(team, {
      ...shopSpec,
      continues: { repo: "web", number: 12, branch: PR_BRANCH, head: heads.web ?? "" },
      alsoContinues: [{ repo: "cloud", number: 35 }],
    });
    const { outcome, record } = await work({
      mode: "project",
      registry: project,
      cloneUrl: (github) => (github === "acme/cloud" ? cloud : remote),
    });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(record.stdin).toContain(
      `- \`web/\`: acme/web: ${PR_BRANCH} is the branch of its open pull request #12; build on what it holds`,
    );
    expect(record.stdin).toContain(
      `- \`cloud/\`: acme/cloud: ${PR_BRANCH} is the branch of its open pull request #35; build on what it holds`,
    );
    expect(record.stdin).toContain("there is nothing to fetch or check out");
    expect(git(["--git-dir", cloud, "rev-parse", `${PR_BRANCH}~1`])).toBe(heads.cloud);
    expect(git(["--git-dir", cloud, "ls-tree", "-r", "--name-only", PR_BRANCH]).split("\n")).toEqual(
      expect.arrayContaining(["cloud-earlier.md", "theme.css"]),
    );
  });

  it("opens a PR only for the repo it changed, and leaves the other untouched", async () => {
    const cloud = await secondRemote();
    const job = await postJob(team, shopSpec);
    const { outcome } = await work({
      mode: "project-one",
      registry: project,
      cloneUrl: (github) => (github === "acme/cloud" ? cloud : remote),
    });
    const branch = BRANCH;
    expect(pullRequests.map((pr) => pr.github)).toEqual(["acme/web"]);
    expect(() => git(["--git-dir", cloud, "rev-parse", "--verify", branch])).toThrow();
    expect(outcome.kind === "completed" && outcome.result).toBe(
      "Draft PR: https://github.com/acme/web/pull/7",
    );
  });

  it("skips an untouched sibling repo when continuing a project PR, even if its remote branch was deleted", async () => {
    const PR_BRANCH = "octo/new-pictures";
    const cloud = await secondRemote();
    const heads: Record<string, string> = {};
    for (const [key, url] of [
      ["web", remote],
      ["cloud", cloud],
    ] as const) {
      const seed = join(root, `${key}-pr-seed-del`);
      git(["clone", "--quiet", url, seed]);
      git(["switch", "--quiet", "-c", PR_BRANCH], seed);
      await writeFile(join(seed, `${key}-earlier.md`), "earlier\n");
      git(["add", "-A"], seed);
      git(["commit", "--quiet", "-m", "Earlier work"], seed);
      git(["push", "--quiet", "origin", PR_BRANCH], seed);
      heads[key] = git(["rev-parse", "HEAD"], seed);
    }
    await postJob(team, {
      ...shopSpec,
      continues: { repo: "web", number: 12, branch: PR_BRANCH, head: heads.web ?? "" },
      alsoContinues: [{ repo: "cloud", number: 35, head: heads.cloud ?? "" }],
    });
    const { outcome } = await work({
      mode: "project-one",
      registry: project,
      cloneUrl: (github) => (github === "acme/cloud" ? cloud : remote),
      beforeExec: (command, args) => {
        if (command === "git" && args[0] === "push") {
          try {
            git(["--git-dir", cloud, "branch", "-D", PR_BRANCH]);
          } catch {}
        }
      },
    });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(pullRequests.map((pr) => pr.github)).toEqual(["acme/web"]);
  });

  it("starts sibling repos from their base branch when continueSiblings is false", async () => {
    const PR_BRANCH = "octo/only-web";
    const cloud = await secondRemote();
    const heads: Record<string, string> = {};
    for (const [key, url] of [
      ["web", remote],
      ["cloud", cloud],
    ] as const) {
      const seed = join(root, `${key}-pr-seed-only`);
      git(["clone", "--quiet", url, seed]);
      git(["switch", "--quiet", "-c", PR_BRANCH], seed);
      await writeFile(join(seed, `${key}-earlier.md`), "earlier\n");
      git(["add", "-A"], seed);
      git(["commit", "--quiet", "-m", "Earlier work"], seed);
      git(["push", "--quiet", "origin", PR_BRANCH], seed);
      heads[key] = git(["rev-parse", "HEAD"], seed);
    }
    await postJob(team, {
      ...shopSpec,
      continues: { repo: "web", number: 12, branch: PR_BRANCH, head: heads.web ?? "" },
      continueSiblings: false,
    });
    const { outcome, record } = await work({
      mode: "project-one",
      registry: project,
      cloneUrl: (github) => (github === "acme/cloud" ? cloud : remote),
    });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(record.stdin).not.toContain("acme/cloud: octo/only-web");
    expect(pullRequests.map((pr) => pr.github)).toEqual(["acme/web"]);
  });

  it("collects .kiln/artifacts and .kiln/pr.md written inside a project repo subfolder", async () => {
    const cloud = await secondRemote();
    const job = await postJob(team, shopSpec);
    const { outcome } = await work({
      mode: "project-repo-kiln",
      registry: project,
      cloneUrl: (github) => (github === "acme/cloud" ? cloud : remote),
    });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(pullRequests).toHaveLength(1);
    expect(pullRequests[0]?.body).toBe("Repo-local PR description for web.");
    const report = (await team.thread(job.id, { limit: 10 })).replies.at(-1);
    expect(report?.attachments.map((attachment) => attachment.name)).toEqual(["demo.png"]);
  });

  it("excludes .revyl/device-sessions.* from auto-commit while keeping other .revyl files", async () => {
    await postJob(team, spec);
    const { outcome } = await work({ mode: "revyl-sessions" });
    expect(outcome).toMatchObject({ kind: "completed" });
    const files = git(["--git-dir", remote, "ls-tree", "-r", "--name-only", BRANCH]).split("\n");
    expect(files).toContain("theme.css");
    expect(files).toContain(".revyl/config.yaml");
    expect(files).not.toContain(".revyl/device-sessions.json");
    expect(files).not.toContain(".revyl/device-sessions.lock");
  });
});

describe("pull request descriptions", () => {
  it("uses the description the CLI wrote for reviewers, not its Slack report, and adds nothing about kiln", async () => {
    await postJob(team, spec);
    const { record } = await work({ mode: "pr-file" });
    expect(record.stdin).toContain("Write the pull request's description to `.kiln/pr.md`");
    expect(record.stdin).toContain("leave out kiln, this job, its files, and `.kiln/`");
    expect(record.stdin).toContain("for a reviewer deciding whether to merge");
    expect(record.stdin).toContain("Under 250 words.");
    expect(record.stdin).toContain("goes in your report");
    expect(pullRequests).toHaveLength(1);
    expect(pullRequests[0]?.body).toBe(
      "## Snow on the landing page\n\nAdds a snow layer. Verified with the unit tests.",
    );
  });

  it("falls back to the report when the CLI wrote no description, still with no kiln footer", async () => {
    await postJob(team, spec);
    await work({ mode: "change" });
    expect(pullRequests[0]?.body).toBe("Added snow to the landing page.\n\nVerified with the unit tests.");
    expect(pullRequests[0]?.body).not.toMatch(/kiln|Job #/);
  });
});

describe("the inference endpoint", () => {
  it("runs a Claude job on the endpoint, with Claude Code's own settings", async () => {
    await postJob(team, spec);
    const { outcome, record } = await work({
      mode: "change",
      harnessEnv: harnessEnv({ ...process.env, INFERENCE_API_KEY: "sk-endpoint", GH_TOKEN: "ghp_write" }),
      inference: { baseURL: "https://llm.example.com/v1/", apiKey: "sk-endpoint" },
    });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(record.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://llm.example.com",
      ANTHROPIC_API_KEY: "sk-endpoint",
      CLAUDE_CODE_OAUTH_TOKEN: null,
      INFERENCE_API_KEY: null,
      GH_TOKEN: null,
    });
  });
});

describe("Claude Code's prompt cache", () => {
  it("runs the CLI with the TTL the machine was given", async () => {
    await postJob(team, { ...spec, kind: "investigate" });
    const { record } = await work({ mode: "change", promptCacheTtl: "1h" });
    expect(JSON.parse(record.args[record.args.indexOf("--settings") + 1] ?? "{}")).toMatchObject({
      promptCacheTtl: "1h",
      idleCompaction: false,
    });
  });
});

describe("credentials", () => {
  const workerEnv = { ...process.env, GH_TOKEN: "ghp_write", BOARD_TOKEN: "board_secret" };

  it("keeps the worker's push token and board login from the coding CLI, and still pushes", async () => {
    const job = await postJob(team, spec);
    const { outcome, record } = await work({ mode: "change", harnessEnv: harnessEnv(workerEnv) });
    expect(record.env).toMatchObject({ GH_TOKEN: null, BOARD_TOKEN: null });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(remoteFiles(BRANCH)).toContain("theme.css");
  });

  it("gives the coding CLI the read-only token as its GH_TOKEN", async () => {
    await postJob(team, spec);
    const { record } = await work({ mode: "nothing", harnessEnv: harnessEnv(workerEnv, "ghp_read") });
    expect(record.env).toMatchObject({ GH_TOKEN: "ghp_read", BOARD_TOKEN: null });
  });

  it("keeps the trajectory upload URL out of the CLI's environment", () => {
    expect(
      harnessEnv({ KILN_TRAJECTORY_URL: "https://blob.example/put" }).KILN_TRAJECTORY_URL,
    ).toBeUndefined();
  });

  it("keeps the secrets of servers every job gets out of the CLI's environment, and the job's own in it", () => {
    const env = harnessEnv({ MCP_REVYL_API_KEY: "revyl_sk_1", DATABASE_URL: "postgres://staging" });
    expect(env.MCP_REVYL_API_KEY).toBeUndefined();
    expect(env.DATABASE_URL).toBe("postgres://staging");
  });
});

describe("jobs on pi", () => {
  it("report without pushing, on the endpoint's OpenAI models, with no key in any file", async () => {
    const job = await postJob(team, {
      ...spec,
      kind: "investigate",
      harness: "pi",
      model: undefined,
      effort: "max",
    });
    const { outcome, record } = await work({
      mode: "change",
      inference: { baseURL: "https://llm.example.com/v1/", apiKey: "sk-endpoint" },
    });
    expect(outcome).toMatchObject({ kind: "completed", result: "Added snow to the landing page." });
    expect(record.args.slice(0, 7)).toEqual([
      "--print",
      "--provider",
      "openai",
      "--model",
      "gpt-6.2-sol",
      "--thinking",
      "max",
    ]);
    expect(record.args).toContain("--no-mcp");
    const piDir = join(root, "work", "pi");
    expect(record.env).toMatchObject({
      INFERENCE_API_KEY: "sk-endpoint",
      ANTHROPIC_API_KEY: null,
      PI_CODING_AGENT_DIR: piDir,
      PI_OFFLINE: "1",
    });
    expect(JSON.parse(record.models ?? "")).toEqual({
      providers: { openai: { baseUrl: "https://llm.example.com/v1", apiKey: "$INFERENCE_API_KEY" } },
    });
    expect(existsSync(join(piDir, "models.json"))).toBe(false);
    expect(record.stdin).toContain("Do not commit, push, or open pull requests.");
    expect(pullRequests).toEqual([]);
    expect(() => remoteFiles(BRANCH)).toThrow();
    const { log } = await readJob(team, job.id);
    expect(log.at(-1)?.text).toBe(
      "**Done.**\n\nAdded snow to the landing page.\n\nVerified with the unit tests.",
    );
  });

  it("fail with Pi's own words, not its warnings", async () => {
    await postJob(team, { ...spec, harness: "pi", model: "gpt-9" });
    const { outcome } = await work({
      mode: "pi-error",
      inference: { baseURL: "https://llm.example.com", apiKey: "sk-endpoint" },
    });
    expect(outcome.kind === "failed" && outcome.reason).toMatch(
      /^pi exited 1: OpenAI API error \(400\): .*model_not_found/,
    );
    expect(outcome.kind === "failed" && outcome.reason).not.toContain("Warning");
  });
});

describe("result lines", () => {
  it("reads a report's first line as plain text", () => {
    expect(firstLine("\n## Christmas prep status\n\nbody")).toBe("Christmas prep status");
    expect(firstLine("**Found three issues**\nmore")).toBe("Found three issues");
    expect(firstLine("")).toBe("Done.");
  });
});

describe("artifacts", () => {
  it("attaches the files the CLI left to share, and never commits them", async () => {
    const job = await postJob(team, spec);
    const { outcome } = await work({ mode: "artifact" });
    expect(outcome).toMatchObject({
      kind: "completed",
      result: "Draft PR: https://github.com/acme/web/pull/7",
    });
    const files = remoteFiles(BRANCH);
    expect(files).toContain("theme.css");
    expect(files.some((file) => file.startsWith(".kiln"))).toBe(false);
    const { replies } = await team.thread(job.id, { limit: 10 });
    const report = replies.at(-1);
    expect(report?.attachments.map((attachment) => attachment.name)).toEqual(["home.png"]);
    const bytes = new Uint8Array(await (await team.download(report!.attachments[0]!.id)).arrayBuffer());
    expect([...bytes]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("attaches a report too long for the job update whole, ahead of the CLI's files", async () => {
    const job = await postJob(team, { ...spec, kind: "investigate" });
    const { outcome } = await work({ mode: "long-report" });
    expect(outcome).toMatchObject({ kind: "completed" });
    const report = (await team.thread(job.id, { limit: 10 })).replies.at(-1);
    expect(report?.attachments.map((attachment) => attachment.name)).toEqual([FULL_REPORT_FILE]);
    const text = await (await team.download(report!.attachments[0]!.id)).text();
    expect(text.endsWith("The proposal is at the end.")).toBe(true);
  });

  it("tells the CLI to return files only when asked or when people must see them, never logs", async () => {
    await postJob(team, spec);
    const { record } = await work({ mode: "nothing" });
    expect(record.stdin).toContain("only when the brief asks for one, or when people must see it");
    expect(record.stdin).toContain("Never save logs, test output, or machine-readable reports there");
  });

  it("hands the CLI the agent's files in .kiln/inputs, and commits one only where the CLI puts it", async () => {
    const favicon = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0xff, 0x7f]);
    const job = await postJob(team, { ...spec, brief: "Put favicon.ico at public/favicon.ico." }, [
      { name: "favicon.ico", bytes: favicon },
    ]);
    const { outcome, record } = await work({ mode: "place-input" });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(record.stdin).toContain("# Files for this job");
    expect(record.stdin).toContain("`.kiln/inputs/favicon.ico`");
    const branch = BRANCH;
    const files = remoteFiles(branch);
    expect(files).toContain("public/favicon.ico");
    expect(files.some((file) => file.startsWith(".kiln"))).toBe(false);
    const committed = execFileSync("git", ["--git-dir", remote, "show", `${branch}:public/favicon.ico`]);
    expect([...committed]).toEqual([...favicon]);
  });

  it("loads overflowing full-brief and shared-swarm-notes attachments straight into the CLI prompt", async () => {
    const longBrief = `Full spec header\n${"Spec detail line.\n".repeat(600)}END_OF_LONG_BRIEF`;
    const favicon = new Uint8Array([0x00, 0x00, 0x01, 0x00]);
    const job = await postJob(team, { ...spec, kind: "investigate", brief: longBrief }, [
      { name: "favicon.ico", bytes: favicon },
    ]);
    expect(job.message.attachments.map((file) => file.name)).toEqual(["favicon.ico", FULL_BRIEF_FILE]);

    const { outcome, record } = await work({ mode: "nothing" });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(record.stdin).toContain("Full spec header");
    expect(record.stdin).toContain("END_OF_LONG_BRIEF");
    expect(record.stdin).toContain("# Files for this job");
    expect(record.stdin).toContain("`.kiln/inputs/favicon.ico`");
    expect(record.stdin).not.toContain(`- \`.kiln/inputs/${FULL_BRIEF_FILE}\``);
  });

  it("inlines kiln-swarm-notes.md into # Shared swarm guidance and hides it from user files", async () => {
    const sharedNotes = "Always compile shaders cleanly.\nEND_SHARED_GUIDANCE";
    await postJob(
      team,
      {
        ...spec,
        kind: "investigate",
        swarm: "msg_11223344-0000-4000-8000-000000000000_1",
        unit: "u1",
        role: "worker",
      },
      [{ name: SWARM_NOTES_FILE, bytes: new Uint8Array(new TextEncoder().encode(sharedNotes)) }],
    );

    const { outcome, record } = await work({ mode: "nothing" });
    expect(outcome).toMatchObject({ kind: "completed" });
    expect(record.stdin).toContain("# Shared swarm guidance\n\nAlways compile shaders cleanly.");
    expect(record.stdin).toContain("END_SHARED_GUIDANCE");
    expect(record.stdin).not.toContain("# Files for this job");
  });

  it("downloads nothing for a job without files, and says nothing about them", async () => {
    const dir = join(root, "inputs");
    expect(await fetchInputs(team, [], dir)).toEqual([]);
    await expect(stat(dir)).rejects.toThrow();
    await postJob(team, spec);
    const { record } = await work({ mode: "nothing" });
    expect(record.stdin).not.toContain("# Files for this job");
  });

  it("fails the job, before the CLI runs, when a file can't be downloaded", async () => {
    const broken = { download: async () => new Response("gone", { status: 404 }) };
    await expect(
      fetchInputs(broken, [{ id: "att_1", name: "logo.svg" } as never], join(root, "inputs")),
    ).rejects.toThrow(/could not download the job's file logo.svg: HTTP 404/);
  });

  it("takes at most ten files, names the rest and any too large, and nothing from a missing folder", async () => {
    const dir = join(root, "artifacts");
    await mkdir(join(dir, "deep"), { recursive: true });
    for (let index = 0; index < 11; index++)
      await writeFile(join(dir, `f${String(index).padStart(2, "0")}.txt`), "x");
    await writeFile(join(dir, "deep", "huge.bin"), "");
    await truncate(join(dir, "deep", "huge.bin"), 26 * 1024 * 1024);
    const { artifacts, skipped } = await collectArtifacts(dir);
    expect(artifacts.map((artifact) => artifact.name)).toEqual(
      Array.from({ length: 10 }, (_, index) => `f${String(index).padStart(2, "0")}.txt`),
    );
    expect(skipped).toEqual(["deep/huge.bin (over 25 MB)", "f10.txt (over the 10-file limit)"]);
    expect(await collectArtifacts(join(root, "nowhere"))).toEqual({ artifacts: [], skipped: [] });
  });

  it("returns files from subfolders under their paths, archives too", async () => {
    const job = await postJob(team, { ...spec, kind: "investigate" });
    await work({ mode: "nested-artifacts" });
    const report = (await team.thread(job.id, { limit: 10 })).replies.at(-1);
    const names = report?.attachments.map((attachment) => attachment.name) ?? [];
    expect(names.map(artifactPath)).toEqual(["trial/data.tar.gz", "trial/report.md"]);
    expect(report?.text).not.toContain("Files not attached");
  });

  it("names in the update the files it couldn't send", async () => {
    const job = await postJob(team, { ...spec, kind: "investigate" });
    await work({ mode: "long-report-many-files" });
    const report = (await team.thread(job.id, { limit: 10 })).replies.at(-1);
    expect(report?.attachments).toHaveLength(10);
    expect(report?.text).toMatch(/\*\*Files not attached:\*\* x09\.txt \(over the 10-file limit\)\./);
  });
});

describe("trajectories", () => {
  const DB_URL = "postgres://reader:s3cret-Passw0rd@db.internal:5432/app";

  it("uploads each run's masked sessions, output, and summary before the job settles", async () => {
    const job = await postJob(team, { ...spec, kind: "investigate", machine: "medium" });
    const home = join(root, "home");
    const sessions = join(home, ".claude", "projects", "-work");
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, "s.jsonl"), `{"text":"${DB_URL}"}\n`);
    const uploads: { url: string; body: Uint8Array; settled: boolean }[] = [];
    const env = { ...process.env, DB_URL };
    const { outcome } = await work({
      mode: "print-secret",
      home,
      sessionLogs: [join(home, ".claude", "projects"), join(home, "work", "pi", "sessions")],
      harnessEnv: env,
      mask: secretMask(env, ["DB_URL"]),
      trajectoryUrl: "https://blob.example/put",
      putTrajectory: async (url, body) => {
        const replies = (await team.thread(job.id, { limit: 10 })).replies.length;
        uploads.push({ url, body, settled: replies > 1 });
      },
    });
    expect(outcome.kind).toBe("completed");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ url: "https://blob.example/put", settled: false });

    const unpacked = join(root, "unpacked");
    await mkdir(unpacked, { recursive: true });
    await writeFile(join(root, "bundle.tar.gz"), uploads[0]?.body ?? new Uint8Array());
    execFileSync("tar", ["-xzf", join(root, "bundle.tar.gz"), "-C", unpacked]);
    const summary = JSON.parse(await readFile(join(unpacked, "summary.json"), "utf8"));
    expect(summary).toMatchObject({
      job: job.id,
      ref: jobRef(job.id),
      title: spec.title,
      outcome: "completed",
      labels: { repo: spec.repo, kind: "investigate", machine: "medium" },
      oomKills: 0,
    });
    expect(Date.parse(summary.endedAt)).toBeGreaterThanOrEqual(Date.parse(summary.startedAt));
    expect(await readFile(join(unpacked, ".claude", "projects", "-work", "s.jsonl"), "utf8")).toBe(
      '{"text":"[DB_URL hidden]"}\n',
    );
    expect(await readFile(join(unpacked, "output.log"), "utf8")).not.toContain("s3cret-Passw0rd");
  });

  it("finishes the job when the upload fails", async () => {
    await postJob(team, { ...spec, kind: "investigate" });
    const { outcome } = await work({
      mode: "nothing",
      trajectoryUrl: "https://blob.example/put",
      putTrajectory: async () => {
        throw new Error("Blob refused the upload: 403");
      },
    });
    expect(outcome.kind).toBe("completed");
  });
});

describe("secrets in a job's output", () => {
  const DB_URL = "postgres://reader:s3cret-Passw0rd@db.internal:5432/app";
  const secretRun = () => {
    const env = { ...process.env, DB_URL };
    return { harnessEnv: env, mask: secretMask(env, ["DB_URL"]) };
  };

  it("hides a printed secret in the update, the returned files, the logs, and the CLI's session, and says so", async () => {
    const job = await postJob(team, { ...spec, kind: "investigate" });
    const sessions = join(root, "sessions");
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, "s.jsonl"), `{"text":"${DB_URL}"}\n`);
    const workDir = join(root, "work");
    await work({ mode: "print-secret", workDir, sessionLogs: [sessions], ...secretRun() });
    const report = (await team.thread(job.id, { limit: 10 })).replies.at(-1);
    expect(report?.text).not.toContain("s3cret-Passw0rd");
    expect(report?.text).toContain("Could not parse [DB_URL hidden].");
    expect(report?.text).toMatch(
      /^\*\*Secrets hidden:\*\* this job's output held the value of DB_URL \(in [^)]+\), first in `[^`]*Could not parse \[DB_URL hidden\][^`]*`\. kiln replaced it with/,
    );
    const where = /DB_URL \(in ([^)]+)\)/.exec(report?.text ?? "")?.[1]?.split(", ");
    expect(where).toEqual(expect.arrayContaining(["the CLI's output", "the CLI's session", "its report"]));
    expect(where?.some((place) => place.startsWith("returned file "))).toBe(true);
    const notes = await (await team.download(report?.attachments[0]?.id ?? "")).text();
    expect(notes).toBe("url was [DB_URL hidden]\n");
    expect(await readFile(join(sessions, "s.jsonl"), "utf8")).toBe('{"text":"[DB_URL hidden]"}\n');
    for (const name of await readdir(join(workDir, "logs")))
      expect(await readFile(join(workDir, "logs", name), "utf8")).not.toContain("s3cret-Passw0rd");
  });

  it("refuses to push commits that hold a secret, naming it but not its value", async () => {
    await postJob(team, spec);
    const { outcome } = await work({ mode: "commit-secret", ...secretRun() });
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(outcome.kind === "failed" && outcome.reason).toMatch(
      /commits hold the value of DB_URL, so nothing was pushed/,
    );
    expect(() => remoteFiles(BRANCH)).toThrow();
    expect(pullRequests).toEqual([]);
  });

  it("adds no note when nothing was hidden", async () => {
    const job = await postJob(team, { ...spec, kind: "investigate" });
    await work({ mode: "nested-artifacts", ...secretRun() });
    const report = (await team.thread(job.id, { limit: 10 })).replies.at(-1);
    expect(report?.text).not.toContain("Secrets hidden");
  });
});

describe("opencode jobs on AI Gateway", () => {
  it("runs the gateway model at the job's effort and reads its last message", async () => {
    await postJob(team, {
      ...spec,
      kind: "investigate",
      harness: "opencode",
      model: "deepseek/deepseek-v4.1-flash",
      effort: "max",
    });
    const { outcome, record } = await work({ mode: "change" });
    expect(record.args.slice(0, 4)).toEqual(["run", "--format", "json", "--auto"]);
    expect(record.args).toEqual(
      expect.arrayContaining(["-m", "vercel/deepseek/deepseek-v4.1-flash", "--variant", "xhigh"]),
    );
    expect(record.stdin).toContain("Make it snow on the landing page.");
    expect(outcome).toMatchObject({
      kind: "completed",
      report: "Added snow to the landing page.\n\nVerified with the unit tests.",
    });
  });
});

describe("the repo mirror", () => {
  it("clones from a local mirror and still sees what was pushed since", async () => {
    await postJob(team, { ...spec, kind: "investigate" });
    const first = await work({ mode: "nothing" });
    const mirror = join(root, "work", "mirrors", "acme__web.git");
    expect(git(["-C", mirror, "rev-parse", "--is-bare-repository"])).toBe("true");
    expect(first.record.head).toBe(git(["--git-dir", remote, "rev-parse", "main"]));

    const seed = join(root, "seed");
    await writeFile(join(seed, "NEWS.md"), "new\n");
    git(["add", "-A"], seed);
    git(["commit", "--quiet", "-m", "news"], seed);
    git(["push", "--quiet", "origin", "HEAD:main"], seed);

    await postJob(team, { ...spec, kind: "investigate", title: "Again" });
    const second = await work({ mode: "nothing" });
    expect(second.record.head).toBe(git(["--git-dir", remote, "rev-parse", "main"]));
    expect(second.record.head).not.toBe(first.record.head);
  });
});

describe("house rules and MCP servers", () => {
  it("puts your guidance in every prompt", async () => {
    await postJob(team, spec);
    const { record } = await work({ mode: "nothing", guidance: "Always write tests first." });
    expect(record.stdin).toContain("# House rules\n\nAlways write tests first.");
  });

  it("puts the team's rules after the house rules in a fresh run's prompt", async () => {
    await postJob(team, spec);
    const { record } = await work({
      mode: "nothing",
      guidance: "Always write tests first.",
      rules: "Never touch production.",
    });
    const house = record.stdin.indexOf("# House rules");
    const rules = record.stdin.indexOf("# Team rules");
    expect(house).toBeGreaterThan(-1);
    expect(rules).toBeGreaterThan(house);
    expect(record.stdin).toContain("Never touch production.");
  });

  it("leaves the team rules out when there are none", async () => {
    await postJob(team, spec);
    const { record } = await work({ mode: "nothing" });
    expect(record.stdin).not.toContain("# Team rules");
  });

  it("gives a job the MCP servers the agent sent, with secrets from the worker's environment", async () => {
    process.env.TEST_LINEAR_KEY = "lin_secret";
    const servers: Record<string, McpServer> = {
      linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${TEST_LINEAR_KEY}" } },
    };
    await postJob(team, {
      ...spec,
      kind: "investigate",
      harness: "opencode",
      model: "openai/gpt-6-luna-fast",
    });
    const { record } = await work({ mode: "nothing", mcpServers: servers });
    expect(JSON.parse(record.mcp?.text ?? "{}")).toEqual({
      mcp: {
        linear: {
          type: "remote",
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: "Bearer lin_secret" },
          enabled: true,
        },
      },
    });
    delete process.env.TEST_LINEAR_KEY;
  });

  it("keeps MCP secrets off the CLI's command line: an owner-only file for the run, deleted after", async () => {
    process.env.TEST_DEVICES_KEY = "dev_sk_0123456789abcdef";
    const servers: Record<string, McpServer> = {
      devices: { command: "devices-mcp", env: { DEVICES_API_KEY: "${TEST_DEVICES_KEY}" } },
      docs: { url: "https://docs.example/mcp", headers: { Authorization: "Bearer ${TEST_DEVICES_KEY}" } },
    };
    const endpoint = { baseURL: "https://llm.example.com", apiKey: "sk-endpoint" };
    for (const harness of ["claude", "pi"] as const) {
      await postJob(team, { ...spec, kind: "investigate", harness });
      const { record } = await work({ mode: "nothing", mcpServers: servers, inference: endpoint });
      expect(record.args.join(" ")).not.toContain("dev_sk_0123456789abcdef");
      expect(record.mcp?.text).toContain("dev_sk_0123456789abcdef");
      expect(record.mcp?.mode).toBe(0o600);
      await expect(stat(record.mcp?.path ?? "")).rejects.toThrow(/ENOENT/);
    }
    delete process.env.TEST_DEVICES_KEY;
  });

  it("pauses a job whose MCP servers need a secret the repo lacks, before running anything", async () => {
    const servers: Record<string, McpServer> = {
      linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${TEST_MISSING_KEY}" } },
    };
    const job = await postJob(team, spec);
    const { outcome, runs } = await work({ mode: "change", mcpServers: servers });
    expect(outcome).toMatchObject({ kind: "blocked", secrets: ["TEST_MISSING_KEY"] });
    expect(runs).toEqual([]);
    const root = await rootOf(job.id);
    expect(root.task?.state).toBe("blocked");
    expect(root.labels.needs_secrets).toBe("TEST_MISSING_KEY");
    expect(root.labels[REPORT_LABEL]).toBe("pending");
    const { log } = await readJob(team, job.id);
    expect(log.at(-1)?.text).toMatch(/^\*\*Paused for secrets:\*\* Set TEST_MISSING_KEY for web/);
  });

  it("pauses a job whose CLI ends asking for a secret by name, keeping no work: only a new machine gets the secret", async () => {
    const job = await postJob(team, spec);
    const { outcome } = await work({ mode: "secret" });
    expect(outcome).toMatchObject({
      kind: "blocked",
      secrets: ["STRIPE_API_KEY", "DATABASE_URL"],
      question: "Set STRIPE_API_KEY, DATABASE_URL for web: read the customer's payment history",
    });
    const root_ = await rootOf(job.id);
    expect(root_.labels.needs_secrets).toBe("STRIPE_API_KEY,DATABASE_URL");
    expect(root_.labels[RESUME_LABEL]).toBeUndefined();
    await expect(stat(join(root, "work", "jobs", job.id))).rejects.toThrow(/ENOENT/);
    const { log } = await readJob(team, job.id);
    expect(log.at(-1)?.text).toContain("starts again on a new machine");
  });

  it("tells the CLI to name a missing credential, never to ask for its value", () => {
    const prompt = buildPrompt(spec, { id: "1", github: "acme/web", branch: "kiln/1-x", resumed: false }, []);
    expect(prompt).toContain("`SECRET: `");
    expect(prompt).toContain("Never ask for a secret's value");
  });
});

describe("harness adapters", () => {
  it("reads claude's JSON result and refuses anything else", () => {
    expect(claudeReport('noise\n{"result":"  hi  ","is_error":false}\n')).toBe("hi");
    expect(() => claudeReport("not json")).toThrow(/no JSON result/);
    expect(() => claudeReport('{"result":"quota","is_error":true}')).toThrow(/quota/);
    expect(() => claudeReport('{"is_error":false}')).toThrow(/no text/);
    const turns = [
      { type: "result", is_error: false, result: "Fixed the flaky test.\n\nValue to apply: 42." },
      {
        type: "result",
        is_error: false,
        result: "That was my wait loop timing out. The report above stands.",
      },
    ];
    expect(claudeReport(turns.map((t) => JSON.stringify(t)).join("\n"))).toBe(
      "Fixed the flaky test.\n\nValue to apply: 42.\n\nThat was my wait loop timing out. The report above stands.",
    );
  });

  it("reads opencode's last message and refuses errors and silence", () => {
    const text = (messageID: string, value: string) =>
      JSON.stringify({ type: "text", part: { messageID, text: value } });
    expect(
      opencodeReport([text("a", "thinking"), text("b", "fin"), text("b", "al"), "noise"].join("\n")),
    ).toBe("final");
    expect(() => opencodeReport(JSON.stringify({ type: "error", error: { message: "no credits" } }))).toThrow(
      /no credits/,
    );
    expect(() => opencodeReport("")).toThrow(/no final message/);
  });

  it("omits the model flag when the CLI picks the model", () => {
    const claude = harnessInvocation({ harness: "claude", model: undefined, effort: "max" }, "p", "/w", "/r");
    expect(claude.args).not.toContain("--model");
    expect(claude.args).toEqual(expect.arrayContaining(["--effort", "max"]));
    expect(claude.stdin).toBe("p");
  });

  it("maps efforts opencode lacks", () => {
    expect(topEffort("max")).toBe("xhigh");
    expect(topEffort("low")).toBe("low");
  });

  it("hands each CLI its MCP servers in its own format", () => {
    const mcp = resolveMcp(
      {
        docs: { url: "https://docs.example/mcp", headers: { "X-Key": "${TEST_DOCS_KEY}" } },
        local: { command: "npx", args: ["-y", "srv"], env: { TOKEN: "${TEST_DOCS_KEY}" } },
      },
      ["docs", "local"],
      { TEST_DOCS_KEY: "k1" },
    );
    const selection = { model: undefined, effort: "high" } as const;
    const claude = harnessInvocation({ ...selection, harness: "claude" }, "p", "/w", "/r", {
      servers: mcp,
      path: "/home/user/.kiln/claude-mcp.json",
    });
    expect(claude.args[claude.args.indexOf("--mcp-config") + 1]).toBe("/home/user/.kiln/claude-mcp.json");
    expect(claude.files.map((file) => file.path)).toEqual(["/home/user/.kiln/claude-mcp.json"]);
    expect(JSON.parse(claude.files[0]?.text ?? "")).toEqual({
      mcpServers: {
        docs: { type: "http", url: "https://docs.example/mcp", headers: { "X-Key": "k1" } },
        local: { type: "stdio", command: "npx", args: ["-y", "srv"], env: { TOKEN: "k1" } },
      },
    });
    const endpoint = { baseURL: "https://llm.example.com", apiKey: "sk-endpoint" };
    const pi = harnessInvocation(
      { ...selection, harness: "pi" },
      "p",
      "/w",
      "/home/user/work/pi",
      { servers: mcp, path: mcpFilePath("pi", { pi: "/home/user/work/pi", private: "/work/mcp" }) },
      undefined,
      undefined,
      endpoint,
    );
    expect(pi.args).not.toContain("--no-mcp");
    expect(pi.files.map((file) => file.path)).toEqual([
      "/home/user/work/pi/models.json",
      "/home/user/work/pi/mcp.json",
    ]);
    expect(JSON.parse(pi.files[1]?.text ?? "")).toEqual({
      mcpServers: {
        docs: { url: "https://docs.example/mcp", headers: { "X-Key": "k1" } },
        local: { command: "npx", args: ["-y", "srv"], env: { TOKEN: "k1" } },
      },
    });
    for (const run of [claude, pi]) expect(run.args.join(" ")).not.toContain("k1");
    const bare = harnessInvocation({ ...selection, harness: "claude" }, "p", "/w", "/r");
    expect(bare.args).not.toContain("--mcp-config");
    expect(bare.files).toEqual([]);
    expect(() => resolveMcp({}, ["ghost"], {})).toThrow(/not defined/);
  });

  it("refuses to run Pi without the inference endpoint", () => {
    expect(() =>
      harnessInvocation({ harness: "pi", model: "gpt-6.2-sol", effort: "high" }, "p", "/w", "/r"),
    ).toThrow(/inference endpoint/);
  });

  it("names each new Pi session, continues a named one, and reads Pi's final message", () => {
    const endpoint = { baseURL: "https://llm.example.com/v1", apiKey: "sk-endpoint" };
    const run = (resume?: string) =>
      harnessInvocation(
        { harness: "pi", model: "gpt-6.2-sol", effort: "high" },
        "p",
        "/w",
        "/pi",
        undefined,
        undefined,
        resume,
        endpoint,
      );
    const fresh = run();
    const session = fresh.args[fresh.args.indexOf("--session-id") + 1];
    expect(session).toMatch(/^[0-9a-f-]{36}$/);
    expect(fresh.sessionOf("")).toBe(session);
    expect(run().sessionOf("")).not.toBe(session);
    const resumed = run("4b1d");
    expect(resumed.args).toEqual(expect.arrayContaining(["--session-id", "4b1d"]));
    expect(resumed.sessionOf("")).toBe("4b1d");
    expect(piReport("\n  The report.\n")).toBe("The report.");
    expect(() => piReport(" \n")).toThrow(/no final message/);
    expect(piError("Warning: creating a session\nboom\nWarning: again\n")).toBe("boom");
    expect(piError("")).toBeUndefined();
  });

  it("turns off Claude Code's attribution and idle compaction, and caches prompts for 5 minutes, on every run", () => {
    const where = harnessInvocation(spec, "p", "/tmp/x", "/tmp/r");
    const settings = where.args[where.args.indexOf("--settings") + 1];
    expect(JSON.parse(settings ?? "{}")).toEqual({
      attribution: { commit: "", pr: "" },
      includeCoAuthoredBy: false,
      promptCacheTtl: "5m",
      subagentPromptCacheTtl: "5m",
      idleCompaction: false,
    });
  });

  it("caches Claude Code's prompts for an hour when the deployment says so, subagents included", () => {
    const where = harnessInvocation(
      spec,
      "p",
      "/tmp/x",
      "/tmp/r",
      undefined,
      undefined,
      undefined,
      undefined,
      "1h",
    );
    expect(JSON.parse(where.args[where.args.indexOf("--settings") + 1] ?? "{}")).toMatchObject({
      promptCacheTtl: "1h",
      subagentPromptCacheTtl: "1h",
      idleCompaction: false,
    });
  });

  it("says which project repos are on a branch already on GitHub, and which pull request each one adds to", () => {
    const prompt = buildPrompt(
      { ...spec, repo: "shop" },
      {
        id: "1",
        github: "acme/web",
        branch: "octo/x",
        resumed: true,
        project: "shop",
        repos: [
          { key: "web", github: "acme/web", existing: true, pull: 12 },
          { key: "api", github: "acme/api", existing: true },
          { key: "docs", github: "acme/docs", existing: false },
        ],
      },
      [],
    );
    expect(prompt).toContain("- `web/`: acme/web: octo/x is the branch of its open pull request #12;");
    expect(prompt).toContain(
      "- `api/`: acme/api: octo/x is already on GitHub, with earlier commits; build on them",
    );
    expect(prompt).toContain("- `docs/`: acme/docs\n");
  });

  it("writes a prompt that says how to finish for each kind", () => {
    const where = { id: "1", github: "acme/web", branch: "kiln/1", resumed: false };
    expect(buildPrompt(spec, where, [])).toContain("The worker pushes and opens a draft pull request");
    expect(buildPrompt({ ...spec, kind: "investigate" }, where, [])).toContain("Investigate and report.");
    expect(buildPrompt(spec, where, [])).toContain("QUESTION: ");
  });

  it("lists a job's secrets with what they are, and keeps production ones away from the repo's own code", () => {
    const where = { id: "1", github: "acme/web", branch: "kiln/1", resumed: false };
    const production = buildPrompt(spec, where, [], undefined, [], {
      group: "production-read",
      secrets: { PROD_READ_DATABASE_URL: "Production database, read-only login." },
    });
    expect(production).toContain("- `PROD_READ_DATABASE_URL`: Production database, read-only login.");
    expect(production).toContain('DATABASE_URL="$PROD_READ_DATABASE_URL"');
    const staging = buildPrompt(spec, where, [], undefined, [], {
      group: "staging",
      secrets: { DATABASE_URL: "Staging database." },
    });
    expect(staging).toContain("- `DATABASE_URL`: Staging database.");
    expect(staging).not.toContain("by accident");
    expect(buildPrompt(spec, where, [])).not.toContain("# Secrets");
  });
});

describe("failure reports", () => {
  it("names the CLI's own error, dug out of its JSON, past hundreds of noise lines", async () => {
    await postJob(team, {
      ...spec,
      kind: "investigate",
      harness: "opencode",
      model: "openai/gpt-6-luna-fast",
    });
    const { outcome } = await work({ mode: "noisy-fail" });
    expect(outcome).toMatchObject({
      kind: "failed",
      reason:
        "opencode exited 1: Invalid JSON schema: regex lookaround is not supported. Found at $.properties.email.pattern.",
    });
    expect(outcome.kind === "failed" && outcome.report).not.toContain("unknown format");
  });
});

describe("waiting for inference", () => {
  it("pauses a job the endpoint rate limits, quietly, with its work and session kept until the reset", async () => {
    const job = await postJob(team, spec);
    const before = Date.now();
    const { outcome } = await work({ mode: "rate-limited" });
    expect(outcome).toMatchObject({ kind: "paused", model: "claude-opus-5-5" });
    const reset = (1 * 3600 + 32 * 60 + 14) * 1000;
    if (outcome.kind !== "paused") throw new Error("not paused");
    expect(outcome.until).toBeGreaterThanOrEqual(before + reset);

    const paused = await rootOf(job.id);
    expect(paused.task?.state).toBe("blocked");
    expect(paused.task?.blocked?.kind).toBe(INFERENCE_KIND);
    expect(paused.labels).toMatchObject({
      [RESUME_LABEL]: "ses-claude-1",
      [WAIT_UNTIL_LABEL]: new Date(outcome.until).toISOString(),
      [WAIT_MODEL_LABEL]: "claude-opus-5-5",
    });
    expect(paused.labels[WAIT_SINCE_LABEL]).toBeDefined();
    expect(paused.labels).not.toHaveProperty(REPORT_LABEL);
    await expect(stat(join(root, "work", "jobs", job.id, "draft.css"))).resolves.toBeDefined();
  });

  it("reads a rate limit from Claude Code's error result, and nothing else", () => {
    const result = (fields: Record<string, unknown>) =>
      JSON.stringify({ type: "result", is_error: true, ...fields });
    expect(
      harnessRateLimit(
        result({ api_error_status: 429, result: "API Error: Request rejected (429) (reset after 2m)" }),
      ),
    ).toEqual({
      resetMs: 120_000,
    });
    expect(harnessRateLimit(result({ api_error_status: 429, result: "Request rejected" }))).toEqual({});
    expect(harnessRateLimit(result({ api_error_status: 401, result: "Failed to authenticate" }))).toBeNull();
    expect(harnessRateLimit(result({ result: "usage limit reached" }))).toBeNull();
    expect(harnessRateLimit("boom: rate limited")).toBeNull();
  });
});

describe("keeping work after a failure", () => {
  it("throws away a short failed run's clone, so its machine goes", async () => {
    const job = await postJob(team, spec);
    await work({ mode: "fail" });
    expect((await rootOf(job.id)).labels).not.toHaveProperty(RESUME_LABEL);
    await expect(stat(join(root, "work", "jobs", job.id))).rejects.toThrow();
    expect(KEEP_AFTER_MS).toBe(10 * 60_000);
  });

  it("tells a resumed session what happened since it stopped, and only that", () => {
    const replies = [
      { text: "Started by claude: claude opus/high on acme/web." },
      { text: "**Question:** Which colors?" },
      { text: "Answer from Slack:\n\nRed." },
      { text: "Started by claude: claude opus/high on acme/web." },
      { text: "**Question:** Which shade of red?" },
      { text: "Answer from Slack:\n\nCrimson." },
      { text: "Started by claude: claude opus/high on acme/web." },
    ];
    expect(sinceLastRun(replies).map((reply) => reply.text)).toEqual([
      "**Question:** Which shade of red?",
      "Answer from Slack:\n\nCrimson.",
    ]);
    const prompt = resumePrompt(sinceLastRun(replies));
    expect(prompt).toContain("Crimson.");
    expect(prompt).not.toContain("Which colors?");
    expect(prompt).toContain("`QUESTION: `");
  });
});

describe("prerequisite and work-item prompt context", () => {
  it("injects completed prerequisites and linked work-item state into the worker prompt", async () => {
    const item = await createWork(team, {
      title: "Checkout reliability",
      goal: "Eliminate intermittent 500s in checkout.",
      repo: "web",
      decisions: ["Use idempotency keys on Stripe calls"],
      next: "Fix retry loop after investigation",
      prs: ["acme/web#10"],
    });
    const first = await postJob(team, {
      ...spec,
      kind: "investigate",
      title: "Trace checkout 500s",
      work: item.id,
    });
    const firstClaim = await worker.tasks.claim(first.id);
    await worker.reply(first.id, "Root cause: race in retry handler at src/checkout.ts:42.");
    await firstClaim.complete("Identified race in src/checkout.ts:42");

    const second = await postJob(team, { ...spec, title: "Fix checkout retry race", work: item.id }, [], {
      needs: [first.id],
    });
    expect(second.state).toBe("ready");

    const { outcome, record } = await work({ mode: "change" });
    expect(outcome.kind).toBe("completed");
    const prompt = record.stdin;
    expect(prompt).toContain("# Work item");
    expect(prompt).toContain("Checkout reliability");
    expect(prompt).toContain("Use idempotency keys on Stripe calls");
    expect(prompt).toContain("acme/web#10");
    expect(prompt).toContain("# Prerequisites");
    expect(prompt).toContain(`#${first.ref} Trace checkout 500s`);
    expect(prompt).toContain("Identified race in src/checkout.ts:42");
    expect(prompt).toContain("Root cause: race in retry handler at src/checkout.ts:42.");
  });
});
