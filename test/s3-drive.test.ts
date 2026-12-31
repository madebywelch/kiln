import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DriveConflict, editFile, readText, writeFile } from "../lib/drive.ts";
import {
  encodeS3Key,
  MAX_S3_PRESIGN_SECONDS,
  parseListObjectsXml,
  rfc3986,
  type S3Config,
  s3ConfigFrom,
  s3Drive,
  s3PresignPut,
  signS3Request,
  versionOf,
} from "../lib/s3-drive.ts";

interface StoredObject {
  bytes: Uint8Array;
  contentType: string;
  etag: string;
  updatedAt: string;
}

const escapeXml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const etagFor = (bytes: Uint8Array) => `"${createHash("md5").update(bytes).digest("hex")}"`;

async function readBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return new Uint8Array(Buffer.concat(chunks));
}

describe("s3ConfigFrom", () => {
  it("returns undefined when no storage variables are set", () => {
    expect(s3ConfigFrom({})).toBeUndefined();
  });

  it("reads R2 variables and derives the R2 endpoint from R2_ACCOUNT_ID", () => {
    expect(
      s3ConfigFrom({
        R2_ACCOUNT_ID: "acct123",
        R2_BUCKET: "kiln-data",
        R2_ACCESS_KEY_ID: "ak_1",
        R2_SECRET_ACCESS_KEY: "sk_1",
      }),
    ).toEqual({
      endpoint: "https://acct123.r2.cloudflarestorage.com",
      bucket: "kiln-data",
      accessKeyId: "ak_1",
      secretAccessKey: "sk_1",
      region: "auto",
    });
  });

  it("supports explicit S3_ENDPOINT and S3_REGION overrides and rejects partial config", () => {
    expect(
      s3ConfigFrom({
        S3_ENDPOINT: "https://s3.us-east-1.amazonaws.com/",
        S3_BUCKET: "kiln",
        S3_ACCESS_KEY_ID: "ak",
        S3_SECRET_ACCESS_KEY: "sk",
        S3_REGION: "us-east-1",
      }),
    ).toEqual({
      endpoint: "https://s3.us-east-1.amazonaws.com",
      bucket: "kiln",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      region: "us-east-1",
    });
    expect(() => s3ConfigFrom({ R2_BUCKET: "kiln" })).toThrow(/missing R2_ENDPOINT.*R2_ACCESS_KEY_ID/);
  });
});

describe("SigV4 encoding and XML parsing", () => {
  it("encodes RFC 3986 special characters including parentheses and spaces while keeping slashes", () => {
    expect(rfc3986("notes (v1) !'*.md")).toBe("notes%20%28v1%29%20%21%27%2A.md");
    expect(encodeS3Key("kiln/drive/foo (1)/bar baz.md")).toBe("kiln/drive/foo%20%281%29/bar%20baz.md");
    expect(versionOf('W/"abc"')).toBe('"abc"');
  });

  it("parses paginated ListObjectsV2 XML with XML entities", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok&amp;1</NextContinuationToken>
  <Contents>
    <Key>kiln/drive/a &amp; b (1).md</Key>
    <LastModified>2026-12-31T22:00:00.000Z</LastModified>
    <Size>42</Size>
  </Contents>
</ListBucketResult>`;
    expect(parseListObjectsXml(xml)).toEqual({
      entries: [{ key: "kiln/drive/a & b (1).md", size: 42, updatedAt: "2026-12-31T22:00:00.000Z" }],
      nextContinuationToken: "tok&1",
    });
  });

  it("signs deterministic SigV4 requests and clamps presigned PUT expiry to 7 days", () => {
    const cfg: S3Config = {
      endpoint: "https://acct.r2.cloudflarestorage.com",
      bucket: "kiln",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "SECRETEXAMPLE",
      region: "auto",
    };
    const nowMs = Date.parse("2026-12-31T22:00:00.000Z");
    const signed = signS3Request({
      config: cfg,
      method: "GET",
      key: "kiln/drive/AGENTS.md",
      nowMs,
    });
    expect(signed.url).toBe("https://acct.r2.cloudflarestorage.com/kiln/kiln/drive/AGENTS.md");
    expect(signed.headers["x-amz-date"]).toBe("20261231T220000Z");
    expect(signed.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261231\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );

    const presigned = new URL(
      s3PresignPut(
        cfg,
        "kiln/trajectories/web/job1/2026-12-31T22-00-00Z.tar.gz",
        nowMs + 30 * 86_400_000,
        nowMs,
      ),
    );
    expect(presigned.pathname).toBe("/kiln/kiln/trajectories/web/job1/2026-12-31T22-00-00Z.tar.gz");
    expect(presigned.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(presigned.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(presigned.searchParams.get("X-Amz-Expires")).toBe(String(MAX_S3_PRESIGN_SECONDS));
    expect(presigned.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("s3Drive against a mock S3 server", () => {
  const objects = new Map<string, StoredObject>();
  const seenAuth: string[] = [];
  let server: ReturnType<typeof createServer>;
  let config: S3Config;

  beforeAll(async () => {
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const authHeader = req.headers.authorization;
      if (typeof authHeader === "string") seenAuth.push(authHeader);

      const parts = url.pathname.replace(/^\/+/, "").split("/");
      const bucket = decodeURIComponent(parts[0] ?? "");
      if (bucket !== "kiln-test") {
        res.writeHead(404).end("NoSuchBucket");
        return;
      }
      const key = parts.slice(1).map(decodeURIComponent).join("/");

      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const cursor = Number(url.searchParams.get("continuation-token") ?? "0");
        const matching = [...objects.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b));
        const pageSize = 2;
        const slice = matching.slice(cursor, cursor + pageSize);
        const truncated = cursor + pageSize < matching.length;
        const body = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>${truncated ? "true" : "false"}</IsTruncated>
  ${truncated ? `<NextContinuationToken>${cursor + pageSize}</NextContinuationToken>` : ""}
  ${slice
    .map(
      ([k, v]) =>
        `<Contents><Key>${escapeXml(k)}</Key><LastModified>${v.updatedAt}</LastModified><Size>${v.bytes.byteLength}</Size></Contents>`,
    )
    .join("")}
</ListBucketResult>`;
        res.writeHead(200, { "content-type": "application/xml" }).end(body);
        return;
      }

      if (req.method === "GET") {
        const found = objects.get(key);
        if (!found) {
          res.writeHead(404).end("NoSuchKey");
          return;
        }
        res.writeHead(200, { "content-type": found.contentType, etag: found.etag }).end(found.bytes);
        return;
      }

      if (req.method === "PUT") {
        const isPresigned = url.searchParams.has("X-Amz-Signature");
        if (!isPresigned && !authHeader?.startsWith("AWS4-HMAC-SHA256 ")) {
          res.writeHead(403).end("AccessDenied");
          return;
        }
        const existing = objects.get(key);
        const ifNoneMatch = req.headers["if-none-match"];
        const ifMatch = req.headers["if-match"];
        if (ifNoneMatch === "*" && existing) {
          res.writeHead(412).end("PreconditionFailed");
          return;
        }
        if (typeof ifMatch === "string" && (!existing || existing.etag !== ifMatch)) {
          res.writeHead(412).end("PreconditionFailed");
          return;
        }
        const bytes = await readBody(req);
        const contentType =
          typeof req.headers["content-type"] === "string"
            ? req.headers["content-type"]
            : "application/octet-stream";
        const etag = etagFor(bytes);
        objects.set(key, { bytes, contentType, etag, updatedAt: new Date().toISOString() });
        res.writeHead(200, { etag }).end();
        return;
      }

      if (req.method === "DELETE") {
        objects.delete(key);
        res.writeHead(204).end();
        return;
      }

      res.writeHead(405).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    config = {
      endpoint: `http://127.0.0.1:${port}`,
      bucket: "kiln-test",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
      region: "auto",
    };
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  beforeEach(() => {
    objects.clear();
    seenAuth.length = 0;
  });

  it("supports list pagination, read, write, conditional CAS writes, atomic create, remove, and special paths", async () => {
    const store = s3Drive(config, "kiln/drive/");
    expect(await store.read("missing.md")).toBeNull();

    await writeFile(store, "notes (1).md", new TextEncoder().encode("line 1\n"));
    await writeFile(store, "sub/a.md", new TextEncoder().encode("alpha"));
    await writeFile(store, "sub/b.md", new TextEncoder().encode("beta"));

    const listed = await store.list("");
    expect(listed.map((e) => e.path)).toEqual(["notes (1).md", "sub/a.md", "sub/b.md"]);
    expect((await readText(store, "notes (1).md")).text).toBe("line 1\n");

    const file = await store.read("notes (1).md");
    if (!file) throw new Error("expected file");
    await expect(
      store.write("notes (1).md", new TextEncoder().encode("stale"), "text/markdown", '"wrong-etag"'),
    ).rejects.toBeInstanceOf(DriveConflict);

    await editFile(store, "notes (1).md", "line 2", "line 1");
    expect((await readText(store, "notes (1).md")).text).toBe("line 2\n");

    expect(await store.create("claim.json", new TextEncoder().encode("{}"), "application/json")).toBe(true);
    expect(await store.create("claim.json", new TextEncoder().encode("{}"), "application/json")).toBe(false);

    await store.remove("claim.json");
    expect(await store.read("claim.json")).toBeNull();
    await store.remove("claim.json");
    expect(seenAuth.every((header) => header.startsWith("AWS4-HMAC-SHA256 "))).toBe(true);
  });

  it("accepts a presigned trajectory PUT with content-type: application/gzip", async () => {
    const path = "kiln/trajectories/web/msg_1/2026-12-31T22-00-00Z.tar.gz";
    const url = s3PresignPut(config, path, Date.now() + 3_600_000);
    const payload = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]);
    const res = await fetch(url, {
      method: "PUT",
      headers: { "content-type": "application/gzip" },
      body: payload,
    });
    expect(res.ok).toBe(true);
    expect(objects.get(path)?.bytes).toEqual(payload);
    expect(objects.get(path)?.contentType).toBe("application/gzip");
  });
});
