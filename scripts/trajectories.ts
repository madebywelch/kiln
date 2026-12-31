/**
 * Downloads job trajectories (lib/trajectories.ts) from the S3 / Cloudflare R2 bucket and unpacks each into
 * `<out>/<repo>/<job ref>/<start>/`: `summary.json`, `output.log`, and the CLI's session folders under
 * their home-relative paths (`.claude/projects/...`, `work/pi/sessions/...`).
 *
 *   pnpm trajectories [--days 7] [--repo <key>] [--job <ref>] [--out trajectories]
 *
 * `--days` counts back from now by upload time; `--repo` is a repo or project key from kiln.config.yaml;
 * `--job` is a job's short reference or ID. A bundle already unpacked is skipped unless it was uploaded
 * again since (a later run on the same machine start replaces it with a fuller one). The default
 * output folder is gitignored.
 *
 * Reads R2/S3 credentials (`R2_ENDPOINT`/`R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`,
 * `R2_SECRET_ACCESS_KEY`, or `S3_*` aliases) from the environment, `.env.ring0`, `.env.local`, or `.env`.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { jobRef } from "../lib/jobs.ts";
import { s3ConfigFrom, s3GetObject, s3ListObjects } from "../lib/s3-drive.ts";
import { parseTrajectoryPath, TRAJECTORY_ROOT, type TrajectoryAddress } from "../lib/trajectories.ts";
import { loadMergedEnv } from "./env-file.ts";

export interface Options {
  readonly days: number;
  readonly repo?: string;
  readonly job?: string;
  readonly out: string;
}

const USAGE = "usage: pnpm trajectories [--days 7] [--repo <key>] [--job <ref>] [--out trajectories]";

export function parseOptions(argv: readonly string[]): Options {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      days: { type: "string", default: "7" },
      repo: { type: "string" },
      job: { type: "string" },
      out: { type: "string", default: "trajectories" },
    },
    strict: true,
  });
  const days = Number(values.days);
  if (!Number.isFinite(days) || days <= 0) throw new Error(`--days must be a positive number. ${USAGE}`);
  return {
    days,
    out: values.out,
    ...(values.repo ? { repo: values.repo } : {}),
    ...(values.job ? { job: values.job.replace(/^#/, "") } : {}),
  };
}

export interface StoredBlob {
  readonly pathname: string;
  readonly size: number;
  readonly uploadedAt: Date;
}

export interface Selected extends TrajectoryAddress {
  readonly pathname: string;
  readonly size: number;
  readonly uploadedAt: Date;
  readonly ref: string;
}

/** The trajectories the options ask for, oldest first. */
export function selectTrajectories(blobs: readonly StoredBlob[], options: Options, now: number): Selected[] {
  const since = now - options.days * 24 * 60 * 60 * 1000;
  const selected: Selected[] = [];
  for (const blob of blobs) {
    const address = parseTrajectoryPath(blob.pathname);
    if (!address || blob.uploadedAt.getTime() < since) continue;
    if (options.repo && address.repo !== options.repo) continue;
    const ref = jobRef(address.jobId);
    if (options.job && options.job !== ref && options.job !== address.jobId) continue;
    selected.push({ ...address, ref, pathname: blob.pathname, size: blob.size, uploadedAt: blob.uploadedAt });
  }
  return selected.sort((a, b) => a.uploadedAt.getTime() - b.uploadedAt.getTime());
}

/** Where a trajectory is unpacked under the output folder. */
export function destination(out: string, trajectory: Selected): string {
  return join(out, trajectory.repo, trajectory.ref, trajectory.start);
}

/** The marker an unpacked trajectory keeps: the upload it came from, so a newer upload is fetched again. */
const MARKER = ".uploaded-at";

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const config = s3ConfigFrom(loadMergedEnv());
  if (!config) {
    throw new Error(
      "Set R2_ENDPOINT (or R2_ACCOUNT_ID), R2_BUCKET, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY in env, .env.ring0, or .env.local",
    );
  }
  const prefix = `${TRAJECTORY_ROOT}${options.repo ? `${options.repo}/` : ""}`;
  const listed = await s3ListObjects(config, prefix);
  const blobs: StoredBlob[] = listed.map((entry) => ({
    pathname: entry.key,
    size: entry.size,
    uploadedAt: new Date(entry.updatedAt),
  }));

  const selected = selectTrajectories(blobs, options, Date.now());
  if (selected.length === 0) {
    process.stdout.write(
      `no trajectories in the last ${options.days} days${options.repo ? ` for ${options.repo}` : ""}\n`,
    );
    return;
  }
  const out = resolve(options.out);
  let fetched = 0;
  for (const trajectory of selected) {
    const dest = destination(out, trajectory);
    const uploaded = trajectory.uploadedAt.toISOString();
    const marker = join(dest, MARKER);
    let have = "";
    try {
      have = readFileSync(marker, "utf8").trim();
    } catch {
      have = "";
    }
    if (have === uploaded) continue;
    const file = await s3GetObject(config, trajectory.pathname);
    if (!file) throw new Error(`${trajectory.pathname} could not be read`);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    const bundle = join(dest, "..", `${trajectory.start}.tar.gz`);
    writeFileSync(bundle, file.bytes);
    try {
      execFileSync("tar", ["-xzf", bundle, "-C", dest]);
    } finally {
      rmSync(bundle, { force: true });
    }
    writeFileSync(marker, `${uploaded}\n`);
    fetched += 1;
    let outcome = "";
    try {
      outcome =
        (JSON.parse(readFileSync(join(dest, "summary.json"), "utf8")) as { outcome?: string }).outcome ?? "";
    } catch {
      outcome = "";
    }
    process.stdout.write(
      `${trajectory.repo}  #${trajectory.ref}  ${trajectory.start}  ${outcome.padEnd(9)} ${(trajectory.size / 1024).toFixed(0)} KB\n`,
    );
  }
  process.stdout.write(`${fetched} fetched, ${selected.length - fetched} already here, in ${out}\n`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
