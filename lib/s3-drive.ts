/**
 * Zero-dependency S3 / Cloudflare R2 client implementing kiln's DriveStore and
 * SigV4 presigned PUT URLs for job trajectories.
 *
 * Uses AWS Signature Version 4 (`AWS4-HMAC-SHA256`) with path-style URLs so it
 * works identically against Cloudflare R2 (`https://<account>.r2.cloudflarestorage.com`),
 * AWS S3, MinIO, and local test servers without pulling in an SDK.
 */

import { createHash, createHmac } from "node:crypto";
import { DriveConflict, type DriveStore, type StoredFile } from "./drive.ts";

/** Maximum lifetime AWS SigV4 allows for a query-string presigned URL (7 days). */
export const MAX_S3_PRESIGN_SECONDS = 604_800;

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export interface S3Config {
  /** S3 API endpoint origin, e.g. `https://<account-id>.r2.cloudflarestorage.com`. */
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** Signing region (`"auto"` for Cloudflare R2). */
  readonly region: string;
}

export interface S3ObjectEntry {
  readonly key: string;
  readonly size: number;
  readonly updatedAt: string;
}

type FetchLike = typeof fetch;

const firstSet = (env: Readonly<Record<string, string | undefined>>, names: readonly string[]): string => {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return "";
};

/**
 * Reads S3 / Cloudflare R2 configuration from the environment (`R2_*` preferred, `S3_*` fallback).
 * Returns `undefined` when no storage variables are configured (for `eve dev`, tests, and evals),
 * and throws when storage is partially configured so a typo fails fast.
 */
export function s3ConfigFrom(
  env: Readonly<Record<string, string | undefined>> = process.env,
): S3Config | undefined {
  const accountId = firstSet(env, ["R2_ACCOUNT_ID"]);
  const explicitEndpoint = firstSet(env, ["R2_ENDPOINT", "S3_ENDPOINT"]);
  const endpoint = (
    explicitEndpoint || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : "")
  ).replace(/\/+$/, "");
  const bucket = firstSet(env, ["R2_BUCKET", "S3_BUCKET"]);
  const accessKeyId = firstSet(env, ["R2_ACCESS_KEY_ID", "S3_ACCESS_KEY_ID"]);
  const secretAccessKey = firstSet(env, ["R2_SECRET_ACCESS_KEY", "S3_SECRET_ACCESS_KEY"]);
  const region = firstSet(env, ["R2_REGION", "S3_REGION"]) || "auto";

  const present = [endpoint, bucket, accessKeyId, secretAccessKey].some(Boolean);
  if (!present) return undefined;

  const missing: string[] = [];
  if (!endpoint) missing.push("R2_ENDPOINT (or R2_ACCOUNT_ID)");
  if (!bucket) missing.push("R2_BUCKET");
  if (!accessKeyId) missing.push("R2_ACCESS_KEY_ID");
  if (!secretAccessKey) missing.push("R2_SECRET_ACCESS_KEY");
  if (missing.length > 0) {
    throw new Error(`Incomplete R2/S3 storage configuration: missing ${missing.join(", ")}`);
  }
  return { endpoint, bucket, accessKeyId, secretAccessKey, region };
}

/** RFC 3986 URI-component encoding required by AWS SigV4 (encodes `! ' ( ) *` as well). */
export function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Encodes an S3 object key segment-by-segment, preserving `/` separators. */
export function encodeS3Key(key: string): string {
  return key
    .replace(/^\/+/, "")
    .split("/")
    .map((segment) => rfc3986(segment))
    .join("/");
}

/** Normalizes an HTTP ETag for conditional writes by stripping any weak `W/` prefix. */
export function versionOf(etag: string): string {
  return etag.replace(/^W\//, "");
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function formatAmzDate(nowMs: number): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = new Date(nowMs).toISOString().replace(/[-:]/g, "");
  const amzDate = `${iso.slice(0, 15)}Z`;
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

function signingKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  return hmac(kService, "aws4_request");
}

function canonicalQueryString(params: ReadonlyArray<readonly [string, string]>): string {
  return params
    .map(([key, value]) => [rfc3986(key), rfc3986(value)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

function objectUrl(config: S3Config, key?: string): URL {
  const base = new URL(config.endpoint);
  const basePath = base.pathname.replace(/\/+$/, "");
  const bucketPart = `/${rfc3986(config.bucket)}`;
  const keyPart = key ? `/${encodeS3Key(key)}` : "";
  base.pathname = `${basePath}${bucketPart}${keyPart}`;
  base.search = "";
  return base;
}

export interface SignedS3Request {
  readonly url: string;
  readonly headers: Record<string, string>;
}

/** Signs an S3 REST request using AWS SigV4 Authorization headers. */
export function signS3Request(input: {
  readonly config: S3Config;
  readonly method: "GET" | "PUT" | "DELETE" | "HEAD";
  readonly key?: string;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly nowMs?: number;
}): SignedS3Request {
  const url = objectUrl(input.config, input.key);
  const query = canonicalQueryString(input.query ?? []);
  const { amzDate, dateStamp } = formatAmzDate(input.nowMs ?? Date.now());
  const payloadHash = input.body && input.body.byteLength > 0 ? sha256Hex(input.body) : EMPTY_SHA256;

  const headerMap = new Map<string, string>();
  headerMap.set("host", url.host);
  headerMap.set("x-amz-content-sha256", payloadHash);
  headerMap.set("x-amz-date", amzDate);
  for (const [rawKey, rawValue] of Object.entries(input.headers ?? {})) {
    const lower = rawKey.toLowerCase();
    const cleaned = rawValue.trim().replace(/\s+/g, " ");
    if (cleaned !== "") headerMap.set(lower, cleaned);
  }

  const sortedNames = [...headerMap.keys()].sort();
  const canonicalHeaders = sortedNames.map((name) => `${name}:${headerMap.get(name)}\n`).join("");
  const signedHeaders = sortedNames.join(";");
  const canonicalRequest = [
    input.method,
    url.pathname,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${input.config.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signature = hmac(
    signingKey(input.config.secretAccessKey, dateStamp, input.config.region),
    stringToSign,
  ).toString("hex");

  const outHeaders: Record<string, string> = {};
  for (const [name, value] of headerMap.entries()) {
    if (name !== "host") outHeaders[name] = value;
  }
  outHeaders.authorization = `AWS4-HMAC-SHA256 Credential=${input.config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const fullUrl = query ? `${url.origin}${url.pathname}?${query}` : `${url.origin}${url.pathname}`;
  return { url: fullUrl, headers: outHeaders };
}

/**
 * Generates an AWS SigV4 presigned `PUT` URL for a single S3/R2 object key, valid until `validUntilMs`.
 * Only the `host` header is signed so callers (such as workers uploading gzipped trajectories) may
 * include `content-type: application/gzip` freely without breaking the signature.
 */
export function s3PresignPut(
  config: S3Config,
  key: string,
  validUntilMs: number,
  nowMs: number = Date.now(),
): string {
  const url = objectUrl(config, key);
  const { amzDate, dateStamp } = formatAmzDate(nowMs);
  const expiresSeconds = Math.max(
    1,
    Math.min(MAX_S3_PRESIGN_SECONDS, Math.floor((validUntilMs - nowMs) / 1000)),
  );
  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const params: Array<readonly [string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${config.accessKeyId}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSeconds)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  const query = canonicalQueryString(params);
  const canonicalRequest = [
    "PUT",
    url.pathname,
    query,
    `host:${url.host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signature = hmac(signingKey(config.secretAccessKey, dateStamp, config.region), stringToSign).toString(
    "hex",
  );
  return `${url.origin}${url.pathname}?${query}&X-Amz-Signature=${signature}`;
}

function unescapeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return _match;
  });
}

function extractTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match?.[1] !== undefined ? unescapeXml(match[1]) : undefined;
}

/** Parses an S3 `ListObjectsV2` XML response into entries and an optional continuation token. */
export function parseListObjectsXml(xml: string): {
  readonly entries: S3ObjectEntry[];
  readonly nextContinuationToken?: string;
} {
  const entries: S3ObjectEntry[] = [];
  const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
  for (const match of xml.matchAll(contentsRegex)) {
    const block = match[1] ?? "";
    const key = extractTag(block, "Key");
    if (key === undefined) continue;
    const sizeRaw = extractTag(block, "Size");
    const lastModified = extractTag(block, "LastModified");
    const parsedTime = lastModified ? Date.parse(lastModified) : Number.NaN;
    entries.push({
      key,
      size: sizeRaw ? Number(sizeRaw) : 0,
      updatedAt: Number.isFinite(parsedTime) ? new Date(parsedTime).toISOString() : (lastModified ?? ""),
    });
  }
  const truncated = extractTag(xml, "IsTruncated") === "true";
  const nextContinuationToken = truncated ? extractTag(xml, "NextContinuationToken") : undefined;
  return {
    entries,
    ...(nextContinuationToken ? { nextContinuationToken } : {}),
  };
}

async function responseError(operation: string, key: string, response: Response): Promise<Error> {
  const detail = (await response.text().catch(() => "")).trim().slice(0, 300);
  return new Error(`S3 ${operation} "${key}" failed (${response.status})${detail ? `: ${detail}` : ""}`);
}

/** Lists every object whose key begins with `prefix` via paginated `ListObjectsV2`. */
export async function s3ListObjects(
  config: S3Config,
  prefix: string,
  fetchImpl: FetchLike = fetch,
): Promise<S3ObjectEntry[]> {
  const out: S3ObjectEntry[] = [];
  let token: string | undefined;
  do {
    const query: Array<readonly [string, string]> = [
      ["list-type", "2"],
      ["max-keys", "1000"],
      ...(prefix ? ([["prefix", prefix]] as const) : []),
      ...(token ? ([["continuation-token", token]] as const) : []),
    ];
    const signed = signS3Request({ config, method: "GET", query });
    const response = await fetchImpl(signed.url, { method: "GET", headers: signed.headers });
    if (!response.ok) throw await responseError("ListObjectsV2", prefix, response);
    const parsed = parseListObjectsXml(await response.text());
    out.push(...parsed.entries);
    token = parsed.nextContinuationToken;
  } while (token);
  return out;
}

/** Reads an S3 object, returning `null` when missing (HTTP 404). */
export async function s3GetObject(
  config: S3Config,
  key: string,
  fetchImpl: FetchLike = fetch,
): Promise<StoredFile | null> {
  const signed = signS3Request({ config, method: "GET", key });
  const response = await fetchImpl(signed.url, { method: "GET", headers: signed.headers });
  if (response.status === 404) return null;
  if (!response.ok) throw await responseError("GetObject", key, response);
  return {
    bytes: new Uint8Array(await response.arrayBuffer()),
    contentType: response.headers.get("content-type") ?? "application/octet-stream",
    version: versionOf(response.headers.get("etag") ?? ""),
  };
}

/** Writes an S3 object, with optional `If-Match` / `If-None-Match` conditional headers. */
export async function s3PutObject(
  config: S3Config,
  key: string,
  bytes: Uint8Array,
  contentType: string,
  options: { readonly ifMatch?: string; readonly ifNoneMatch?: string } = {},
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": contentType };
  if (options.ifMatch !== undefined) headers["if-match"] = options.ifMatch;
  if (options.ifNoneMatch !== undefined) headers["if-none-match"] = options.ifNoneMatch;
  const signed = signS3Request({ config, method: "PUT", key, headers, body: bytes });
  const body = new Uint8Array(bytes.byteLength);
  body.set(bytes);
  return fetchImpl(signed.url, { method: "PUT", headers: signed.headers, body });
}

/** Deletes an S3 object (idempotent: treats HTTP 404 as success). */
export async function s3DeleteObject(
  config: S3Config,
  key: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const signed = signS3Request({ config, method: "DELETE", key });
  const response = await fetchImpl(signed.url, { method: "DELETE", headers: signed.headers });
  if (response.status === 404) return;
  if (!response.ok) throw await responseError("DeleteObject", key, response);
}

/** A `DriveStore` backed by an S3-compatible bucket (Cloudflare R2, AWS S3, MinIO). */
export function s3Drive(config: S3Config, root = "kiln/drive/", fetchImpl: FetchLike = fetch): DriveStore {
  return {
    async list(prefix) {
      const entries = await s3ListObjects(config, `${root}${prefix}`, fetchImpl);
      return entries
        .filter((entry) => entry.key.startsWith(root))
        .map((entry) => ({
          path: entry.key.slice(root.length),
          size: entry.size,
          updatedAt: entry.updatedAt,
        }));
    },
    async read(path) {
      return s3GetObject(config, `${root}${path}`, fetchImpl);
    },
    async write(path, bytes, contentType, ifVersion) {
      const response = await s3PutObject(
        config,
        `${root}${path}`,
        bytes,
        contentType,
        ifVersion !== undefined ? { ifMatch: ifVersion } : {},
        fetchImpl,
      );
      if (ifVersion !== undefined && (response.status === 412 || response.status === 404)) {
        throw new DriveConflict(`${path} changed since it was read`);
      }
      if (!response.ok) throw await responseError("PutObject", `${root}${path}`, response);
    },
    async create(path, bytes, contentType) {
      const response = await s3PutObject(
        config,
        `${root}${path}`,
        bytes,
        contentType,
        { ifNoneMatch: "*" },
        fetchImpl,
      );
      if (response.status === 412) return false;
      if (!response.ok) throw await responseError("PutObject", `${root}${path}`, response);
      return true;
    },
    async remove(path) {
      await s3DeleteObject(config, `${root}${path}`, fetchImpl);
    },
  };
}
