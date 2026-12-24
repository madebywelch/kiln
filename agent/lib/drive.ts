/**
 * The agent's drive in production: files under kiln/drive/ in Vercel Blob,
 * authenticated either with `BLOB_READ_WRITE_TOKEN` (self-hosted on Ring0) or
 * with `EVE_MEMORY_BLOB_STORE_ID` + Vercel OIDC (when deployed on Vercel).
 * Without either, as under `eve dev` and in evals, the drive lives in memory.
 */

import {
  BlobPreconditionFailedError,
  del,
  get,
  head,
  issueSignedToken,
  list,
  presignUrl,
  put,
} from "@vercel/blob";
import { DriveConflict, type DriveStore, ensureDefaults, memoryDrive } from "../../lib/drive.ts";
import { MAX_TRAJECTORY_BYTES } from "../../lib/trajectories.ts";

const ROOT = "kiln/drive/";

export type BlobAuth = { readonly token: string } | { readonly storeId: string };

/** Resolves Vercel Blob auth: explicit read-write token first (self-hosted), else OIDC store ID. */
export function blobAuth(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BlobAuth | undefined {
  const token = env.BLOB_READ_WRITE_TOKEN?.trim();
  if (token) return { token };
  const storeId = env.EVE_MEMORY_BLOB_STORE_ID?.trim();
  if (storeId) return { storeId };
  return undefined;
}

/**
 * A blob's version, for a conditional write: its strong ETag. A compressed read (a larger text file)
 * gets the weak form, W/"...", which `ifMatch` never matches.
 */
export function versionOf(etag: string): string {
  return etag.replace(/^W\//, "");
}

export function blobDrive(auth: BlobAuth | string, root = ROOT): DriveStore {
  const options: BlobAuth = typeof auth === "string" ? { storeId: auth } : auth;
  return {
    async list(prefix) {
      const entries = [];
      let cursor: string | undefined;
      do {
        const page = await list({
          prefix: `${root}${prefix}`,
          limit: 1000,
          ...(cursor ? { cursor } : {}),
          ...options,
        });
        for (const blob of page.blobs) {
          entries.push({
            path: blob.pathname.slice(root.length),
            size: blob.size,
            updatedAt: blob.uploadedAt.toISOString(),
          });
        }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return entries;
    },
    async read(path) {
      const result = await get(`${root}${path}`, { access: "private", useCache: false, ...options });
      if (!result || result.statusCode !== 200) return null;
      return {
        bytes: new Uint8Array(await new Response(result.stream).arrayBuffer()),
        contentType: result.blob.contentType,
        version: versionOf(result.blob.etag),
      };
    },
    async write(path, bytes, contentType, ifVersion) {
      try {
        await put(`${root}${path}`, Buffer.from(bytes), {
          access: "private",
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType,
          ...(ifVersion !== undefined ? { ifMatch: ifVersion } : {}),
          ...options,
        });
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError)
          throw new DriveConflict(`${path} changed since it was read`);
        throw error;
      }
    },
    async create(path, bytes, contentType) {
      try {
        await put(`${root}${path}`, Buffer.from(bytes), {
          access: "private",
          addRandomSuffix: false,
          allowOverwrite: false,
          contentType,
          ...options,
        });
        return true;
      } catch (error) {
        /* Blob refuses an existing path with a generic error: the blob being there is what says so. */
        if (await head(`${root}${path}`, options).then(Boolean, () => false)) return false;
        throw error;
      }
    },
    async remove(path) {
      await del(`${root}${path}`, options);
    },
  };
}

let local: DriveStore | undefined;
let localLabels: DriveStore | undefined;
let localOnce: DriveStore | undefined;

/** Where `once` keys are claimed (lib/once.ts): beside the drive, not in it, so drive tools never touch them. */
export function onceStore(): DriveStore {
  const auth = blobAuth();
  if (auth) return blobDrive(auth, "kiln/once/");
  localOnce ??= memoryDrive();
  return localOnce;
}

let localHooks: DriveStore | undefined;

/** Where inbound webhooks and what they received wait (lib/hooks.ts): beside the drive, not in it. */
export function hookStore(): DriveStore {
  const auth = blobAuth();
  if (auth) return blobDrive(auth, "kiln/hooks/");
  localHooks ??= memoryDrive();
  return localHooks;
}

/**
 * Where kiln keeps what it knows about each secret (lib/secret-labels.ts): beside the drive, not in it, so
 * the agent's drive tools never edit it.
 */
export function secretLabelStore(): DriveStore {
  const auth = blobAuth();
  if (auth) return blobDrive(auth, "kiln/secrets/");
  localLabels ??= memoryDrive();
  return localLabels;
}

/**
 * Presigns the upload of one trajectory (lib/trajectories.ts): a URL that can write `pathname`, and only
 * it, until `validUntil`, so a machine saves its runs without holding a credential for the store.
 * Undefined without a store, as under `eve dev`: machines then save none.
 */
export function trajectoryUploads(): ((pathname: string, validUntil: number) => Promise<string>) | undefined {
  const auth = blobAuth();
  if (!auth) return undefined;
  return async (pathname, validUntil) => {
    const limits = { validUntil, maximumSizeInBytes: MAX_TRAJECTORY_BYTES };
    const token = await issueSignedToken({ ...auth, pathname, operations: ["put"], ...limits });
    const { presignedUrl } = await presignUrl(token, {
      operation: "put",
      pathname,
      access: "private",
      allowOverwrite: true,
      ...limits,
    });
    return presignedUrl;
  };
}

let defaults: Promise<void> | undefined;

/** The drive, with its default files in place. */
export async function drive(): Promise<DriveStore> {
  const auth = blobAuth();
  if (!auth) local ??= memoryDrive();
  const store = auth ? blobDrive(auth) : (local as DriveStore);
  defaults ??= ensureDefaults(store).catch((error: unknown) => {
    defaults = undefined;
    throw error;
  });
  await defaults;
  return store;
}
