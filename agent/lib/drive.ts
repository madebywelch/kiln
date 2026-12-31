/**
 * The agent's drive in production: files under `kiln/drive/` in S3 / Cloudflare R2
 * (`R2_ENDPOINT` or `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`;
 * or `S3_*` aliases). Without storage configured, as under `eve dev`, tests, and evals,
 * the drive lives in memory.
 */

import { type DriveStore, ensureDefaults, memoryDrive } from "../../lib/drive.ts";
import { type S3Config, s3ConfigFrom, s3Drive, s3PresignPut, versionOf } from "../../lib/s3-drive.ts";

export { versionOf };

const ROOT = "kiln/drive/";

/** Resolves S3 / Cloudflare R2 credentials from the environment, or undefined when unset. */
export function storageConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): S3Config | undefined {
  return s3ConfigFrom(env);
}

let local: DriveStore | undefined;
let localLabels: DriveStore | undefined;
let localOnce: DriveStore | undefined;

/** Where `once` keys are claimed (lib/once.ts): beside the drive, not in it, so drive tools never touch them. */
export function onceStore(): DriveStore {
  const config = storageConfig();
  if (config) return s3Drive(config, "kiln/once/");
  localOnce ??= memoryDrive();
  return localOnce;
}

let localHooks: DriveStore | undefined;

/** Where inbound webhooks and what they received wait (lib/hooks.ts): beside the drive, not in it. */
export function hookStore(): DriveStore {
  const config = storageConfig();
  if (config) return s3Drive(config, "kiln/hooks/");
  localHooks ??= memoryDrive();
  return localHooks;
}

/**
 * Where kiln keeps what it knows about each secret (lib/secret-labels.ts): beside the drive, not in it, so
 * the agent's drive tools never edit it.
 */
export function secretLabelStore(): DriveStore {
  const config = storageConfig();
  if (config) return s3Drive(config, "kiln/secrets/");
  localLabels ??= memoryDrive();
  return localLabels;
}

/**
 * Presigns the upload of one trajectory (lib/trajectories.ts): a SigV4 PUT URL that can write `pathname`,
 * and only it, until `validUntil`, so a machine saves its runs without holding storage credentials.
 * Undefined without a store, as under `eve dev`: machines then save none.
 */
export function trajectoryUploads(): ((pathname: string, validUntil: number) => Promise<string>) | undefined {
  const config = storageConfig();
  if (!config) return undefined;
  return async (pathname, validUntil) => s3PresignPut(config, pathname, validUntil);
}

let defaults: Promise<void> | undefined;

/** The drive, with its default files in place. */
export async function drive(): Promise<DriveStore> {
  const config = storageConfig();
  if (!config) local ??= memoryDrive();
  const store = config ? s3Drive(config, ROOT) : (local as DriveStore);
  defaults ??= ensureDefaults(store).catch((error: unknown) => {
    defaults = undefined;
    throw error;
  });
  await defaults;
  return store;
}
