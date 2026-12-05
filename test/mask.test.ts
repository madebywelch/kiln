import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { maskBytes, maskFiles, rememberedNames, secretForms, secretMask } from "../worker/mask.ts";

describe("rememberedNames", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "kiln-names-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps masking a secret an earlier start named after its group no longer holds it", async () => {
    const path = join(dir, ".kiln", "masked-names.json");
    expect(rememberedNames(path, ["STRIPE_API_KEY", "DATABASE_URL", "STRIPE_API_KEY"])).toEqual([
      "DATABASE_URL",
      "STRIPE_API_KEY",
    ]);
    const resumed = rememberedNames(path, ["DATABASE_URL", "LINEAR_API_KEY"]);
    expect(resumed).toEqual(["DATABASE_URL", "LINEAR_API_KEY", "STRIPE_API_KEY"]);
    const mask = secretMask({ STRIPE_API_KEY: "a-value-kept-from-the-first-start" }, resumed);
    expect(mask("key is a-value-kept-from-the-first-start")).toBe("key is [STRIPE_API_KEY hidden]");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(resumed);
  });

  it("starts from this start's names when the file is missing or isn't a list of names", async () => {
    const path = join(dir, "masked-names.json");
    expect(rememberedNames(path, ["A_KEY"])).toEqual(["A_KEY"]);
    await writeFile(path, "{not json");
    expect(rememberedNames(path, ["B_KEY"])).toEqual(["B_KEY"]);
    await writeFile(path, JSON.stringify({ A_KEY: true }));
    expect(rememberedNames(path, ["C_KEY"])).toEqual(["C_KEY"]);
  });
});

describe("secretMask", () => {
  it("hides a value, its encodings, and the password inside a URL", () => {
    const url = "postgres://reader:p%40ss-w0rd-long@db:5432/app";
    const mask = secretMask({ DB_URL: url }, ["DB_URL"]);
    expect(mask(`connect ${url} failed`)).toBe("connect [DB_URL hidden] failed");
    expect(mask(`encoded ${encodeURIComponent(url)}`)).toBe("encoded [DB_URL hidden]");
    expect(mask(`b64 ${Buffer.from(url).toString("base64")}`)).toBe("b64 [DB_URL hidden]");
    expect(mask("password p@ss-w0rd-long")).toBe("password [DB_URL hidden]");
    expect(mask("password p%40ss-w0rd-long")).toBe("password [DB_URL hidden]");
    expect([...mask.hidden.keys()]).toEqual(["DB_URL"]);
  });

  it("remembers where each value appeared", () => {
    const mask = secretMask({ A_KEY: "sk_live_0123456789", B_KEY: "another-long-value" }, ["A_KEY", "B_KEY"]);
    mask("ps shows sk_live_0123456789", "the CLI's output");
    mask("report quotes sk_live_0123456789 and another-long-value", "its report");
    mask("worker saw another-long-value");
    expect(Object.fromEntries([...mask.hidden].map(([name, seen]) => [name, [...seen.where]]))).toEqual({
      A_KEY: ["the CLI's output", "its report"],
      B_KEY: ["its report", "the worker's log"],
    });
  });

  it("hides a token printed alone from inside a base64 kubeconfig", () => {
    const token = "eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMyJ9";
    const kubeconfig = Buffer.from(`users:\n- name: admin\n  user:\n    token: ${token}\n`).toString(
      "base64",
    );
    const mask = secretMask({ KUBECONFIG_BASE64: kubeconfig }, ["KUBECONFIG_BASE64"]);
    expect(mask(`Authorization: Bearer ${token}`)).toBe("Authorization: Bearer [KUBECONFIG_BASE64 hidden]");
    expect(mask("name: admin")).toBe("name: admin");
  });

  it("leaves a kubeconfig's field names alone: words, not a credential", () => {
    const ca =
      "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSUMvakNDQWVhZ0F3SUJBZ0lCQURBTkJna3Foa2lHOXcwQkFRc0ZBREFWTVJNd0VRWURWUVFERXdwcmRXSmwK";
    const kubeconfig = Buffer.from(
      `clusters:\n- cluster:\n    certificate-authority-data: ${ca}\n    server: https://k8s.internal\n`,
    ).toString("base64");
    const mask = secretMask({ KUBECONFIG_BASE64: kubeconfig }, ["KUBECONFIG_BASE64"]);
    const script = `"      certificate-authority-data: $ca_data" \\\n  "client-key-data|certificate-authority-data|token"`;
    expect(mask(script, "the CLI's output")).toBe(script);
    expect(mask.hidden.size).toBe(0);
    expect(mask(`ca is ${ca}`)).toBe("ca is [KUBECONFIG_BASE64 hidden]");
  });

  it("says whether the whole value or a part of it turned up, and quotes where, with secrets hidden", () => {
    const token = "eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMyJ9";
    const kubeconfig = Buffer.from(`users:\n- name: admin\n  user:\n    token: ${token}\n`).toString(
      "base64",
    );
    const mask = secretMask({ KUBECONFIG_BASE64: kubeconfig, DB_URL: "postgres://u:pw-0123456789@db/app" }, [
      "KUBECONFIG_BASE64",
      "DB_URL",
    ]);
    mask(
      `{"cmd":"curl -H 'Authorization: Bearer ${token}'","note":"also postgres://u:pw-0123456789@db/app"}`,
      "the CLI's output",
    );
    mask(`echo ${kubeconfig}`, "the CLI's session");
    const kube = mask.hidden.get("KUBECONFIG_BASE64");
    expect(kube?.whole).toBe(true);
    expect([...(kube?.where ?? [])]).toEqual(["the CLI's output", "the CLI's session"]);
    expect(kube?.sample).toBe(
      `{"cmd":"curl -H 'Authorization: Bearer [KUBECONFIG_BASE64 hidden]'","note":"also [DB_URL hidden]"}`,
    );
    expect(mask.hidden.get("DB_URL")).toMatchObject({ whole: true });
    const partOnly = secretMask({ KUBECONFIG_BASE64: kubeconfig }, ["KUBECONFIG_BASE64"]);
    partOnly(`${"x".repeat(80)} Bearer ${token} ${"y".repeat(80)}\n`);
    expect(partOnly.hidden.get("KUBECONFIG_BASE64")).toMatchObject({
      whole: false,
      sample: `…${"x".repeat(52)} Bearer [KUBECONFIG_BASE64 hidden] ${"y".repeat(59)}…`,
    });
  });

  it("leaves short and unset values, and text without secrets, alone", () => {
    const mask = secretMask({ SHORT: "abc123", EMPTY: "" }, ["SHORT", "EMPTY", "MISSING"]);
    expect(mask("abc123 and more")).toBe("abc123 and more");
    expect(mask.hidden.size).toBe(0);
  });

  it("finds without hiding", () => {
    const mask = secretMask({ A_KEY: "sk_live_0123456789", B_KEY: "another-long-value" }, ["A_KEY", "B_KEY"]);
    expect(mask.find("x sk_live_0123456789 y another-long-value")).toEqual(["A_KEY", "B_KEY"]);
    expect(mask.hidden.size).toBe(0);
  });

  it("covers a value's forms, longest first in effect", () => {
    expect(secretForms("sk_live_0123456789")).toContainEqual({
      text: Buffer.from("sk_live_0123456789").toString("base64"),
      whole: true,
    });
  });
});

describe("masking files", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kiln-mask-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("rewrites text files in folders, leaves binary files and missing paths alone", async () => {
    const value = "sk_live_0123456789";
    const mask = secretMask({ KEY: value }, ["KEY"]);
    await mkdir(join(root, "a", "b"), { recursive: true });
    await writeFile(join(root, "a", "b", "log.jsonl"), `{"key":"${value}"}`);
    const binary = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), Buffer.from(value)]);
    await writeFile(join(root, "a", "db.sqlite"), binary);
    await maskFiles(mask, [join(root, "a"), join(root, "missing")], "the CLI's session");
    expect(await readFile(join(root, "a", "b", "log.jsonl"), "utf8")).toBe('{"key":"[KEY hidden]"}');
    expect(await readFile(join(root, "a", "db.sqlite"))).toEqual(binary);
    expect([...(mask.hidden.get("KEY")?.where ?? [])]).toEqual(["the CLI's session"]);
  });

  it("hides secrets in text bytes only", () => {
    const mask = secretMask({ KEY: "sk_live_0123456789" }, ["KEY"]);
    expect(
      Buffer.from(
        maskBytes(mask, new Uint8Array(Buffer.from("k=sk_live_0123456789")), "returned file k.txt"),
      ).toString(),
    ).toBe("k=[KEY hidden]");
  });
});
