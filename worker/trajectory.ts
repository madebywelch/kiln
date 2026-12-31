/**
 * Saves a run's trajectory (lib/trajectories.ts): the coding CLI's session files, its output log, and a
 * summary, as one gzipped tarball uploaded to the presigned URL the agent gave this machine. Session
 * folders keep their paths under the home directory (`.claude/projects/...`, `work/pi/sessions/...`), as
 * the CLIs and the tools that read their sessions expect. Runs after the files are masked, so a bundle
 * holds `[NAME hidden]` where a secret was. A trajectory that can't be saved is logged and skipped: it
 * never fails or delays the job beyond the upload's timeout.
 */

import { access, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { MAX_TRAJECTORY_BYTES, type TrajectorySummary } from "../lib/trajectories.ts";
import type { Exec } from "./exec.ts";

const TAR_TIMEOUT_MS = 2 * 60_000;
const UPLOAD_TIMEOUT_MS = 2 * 60_000;

/** Uploads a bundle to its presigned URL. Throws with storage's answer when it refuses. */
export type PutTrajectory = (url: string, body: Uint8Array<ArrayBuffer>) => Promise<void>;

export const putTrajectory: PutTrajectory = async (url, body) => {
  const response = await fetch(url, {
    method: "PUT",
    body,
    headers: { "content-type": "application/gzip" },
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  if (!response.ok)
    throw new Error(
      `Storage refused the upload: ${response.status} ${(await response.text()).slice(0, 300)}`,
    );
};

export interface TrajectoryInput {
  readonly exec: Exec;
  /** The home directory the session folders are kept relative to. */
  readonly home: string;
  /** The CLIs' session folders; the ones that don't exist, or lie outside `home`, are left out. */
  readonly sessionDirs: readonly string[];
  /** The CLI's output log, saved as `output.log`. */
  readonly logFile: string;
  /** Where to stage the bundle; the staging folder is removed afterwards. */
  readonly workDir: string;
  readonly summary: TrajectorySummary;
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * Packs a run into a gzipped tarball: `summary.json`, `output.log`, and the session folders. OpenCode keeps
 * its provider logins in an `auth.json` beside its sessions, so files of that name are never packed.
 */
export async function bundleTrajectory(input: TrajectoryInput): Promise<Uint8Array<ArrayBuffer>> {
  const staging = await mkdtemp(join(input.workDir, "trajectory-"));
  try {
    await writeFile(join(staging, "summary.json"), `${JSON.stringify(input.summary, null, 2)}\n`);
    const files = ["summary.json"];
    if (await exists(input.logFile)) {
      await copyFile(input.logFile, join(staging, "output.log"));
      files.push("output.log");
    }
    const sessions: string[] = [];
    for (const dir of input.sessionDirs) {
      const path = relative(input.home, dir);
      if (path && !path.startsWith("..") && !isAbsolute(path) && (await exists(dir))) sessions.push(path);
    }
    const bundle = join(staging, "bundle.tar.gz");
    const tar = await input.exec(
      "tar",
      [
        "-czf",
        bundle,
        "--exclude=auth.json",
        "-C",
        staging,
        ...files,
        ...(sessions.length ? ["-C", input.home, ...sessions] : []),
      ],
      { timeoutMs: TAR_TIMEOUT_MS },
    );
    if (tar.code !== 0) throw new Error(`tar failed: ${tar.stderr.trim().slice(-300) || `exit ${tar.code}`}`);
    return new Uint8Array(await readFile(bundle));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export interface SaveTrajectory extends TrajectoryInput {
  /** The presigned upload URL from the agent, or undefined when it gave none. */
  readonly url: string | undefined;
  readonly put?: PutTrajectory;
  readonly log: (event: string, fields?: Record<string, unknown>) => void;
}

/** Bundles and uploads a run's trajectory, logging what happened. Never throws. */
export async function saveTrajectory(input: SaveTrajectory): Promise<void> {
  const task = input.summary.job;
  if (!input.url) {
    input.log("trajectory.skipped", { task, why: "the agent gave this machine no upload URL" });
    return;
  }
  try {
    const bundle = await bundleTrajectory(input);
    if (bundle.byteLength > MAX_TRAJECTORY_BYTES) {
      input.log("trajectory.too_large", { task, bytes: bundle.byteLength, limit: MAX_TRAJECTORY_BYTES });
      return;
    }
    await (input.put ?? putTrajectory)(input.url, bundle);
    input.log("trajectory.saved", { task, bytes: bundle.byteLength });
  } catch (error) {
    input.log("trajectory.save_failed", {
      task,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
