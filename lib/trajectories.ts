/**
 * Job trajectories: what the coding CLI did on a run, kept after its machine is gone. When a run
 * ends, the worker packs the CLI's session files (masked, as everything a job leaves is), its output
 * log, and a summary into one gzipped tarball and uploads it to the agent's S3 / Cloudflare R2 bucket,
 * at a path the agent chose when it launched or resumed the machine. The machine never holds storage
 * credentials: the agent gives it a SigV4 presigned PUT URL that can write that one path and nothing
 * else, until the machine's own deadline. Kept without expiry, for analysis outside kiln; the agent
 * doesn't read them. `scripts/trajectories.ts` downloads them.
 */

import type { UsageSummary } from "./usage.ts";

/** Where trajectories live in the bucket: never under the drive, so the agent's drive tools don't see them. */
export const TRAJECTORY_ROOT = "kiln/trajectories/";

/** The worker setting that carries the upload URL. A credential for one path: the coding CLI never gets it. */
export const TRAJECTORY_URL_SETTING = "KILN_TRAJECTORY_URL";

/** The largest bundle a run may upload. Session files compress about tenfold; a long job comes to a few MB. */
export const MAX_TRAJECTORY_BYTES = 512 * 1024 * 1024;

/** AWS SigV4 refuses a presigned URL that outlives its request by more than 7 days. */
export const MAX_PRESIGN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The path for one machine start of a job: `kiln/trajectories/<repo>/<job id>/<start>.tar.gz`, the start
 * as a UTC time without colons. Every run on that start uploads here, each a fuller snapshot of the
 * same session files, so the URL may overwrite its own path and no other.
 */
export function trajectoryPath(repo: string, jobId: string, startedAt: number): string {
  const start = new Date(startedAt)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
    .replaceAll(":", "-");
  return `${TRAJECTORY_ROOT}${repo}/${jobId}/${start}.tar.gz`;
}

export interface TrajectoryAddress {
  readonly repo: string;
  readonly jobId: string;
  readonly start: string;
}

/** The repo, job, and start a trajectory path names, or undefined for anything else under the root. */
export function parseTrajectoryPath(pathname: string): TrajectoryAddress | undefined {
  if (!pathname.startsWith(TRAJECTORY_ROOT)) return undefined;
  const match = /^([^/]+)\/([^/]+)\/([^/]+)\.tar\.gz$/.exec(pathname.slice(TRAJECTORY_ROOT.length));
  if (!match) return undefined;
  const [, repo, jobId, start] = match;
  return repo && jobId && start ? { repo, jobId, start } : undefined;
}

/** What `summary.json` in a bundle says about the run. */
export interface TrajectorySummary {
  readonly job: string;
  readonly ref: string;
  readonly title: string;
  /** The job's board labels merged with static spec metadata (repo, kind, runs, secrets, machine, work). No credentials. */
  readonly labels: Readonly<Record<string, string>>;
  readonly outcome: string;
  readonly reason?: string;
  readonly startedAt: string;
  readonly endedAt: string;
  /** How long the coding CLI itself ran, in milliseconds. */
  readonly harnessMs: number;
  /** Processes the machine's kernel killed during the run because memory ran out. Absent on older runs. */
  readonly oomKills?: number;
  /** Token counts and estimated USD spend parsed from the coding CLI's output or session file. */
  readonly usage?: UsageSummary;
}
