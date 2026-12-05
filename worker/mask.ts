/**
 * Hides the values of a job's secrets in everything that leaves its machine or
 * outlives its run: the board replies, the pull request description, returned
 * files, the worker's log, and the coding CLI's own logs and session. A CLI
 * that prints a secret, as one did a database URL while reporting a parse
 * error, leaves `[NAME hidden]` in its place, and the job update says so.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Shorter values are too likely to occur by chance; hiding them would garble output without protecting much. */
const MIN_SECRET_CHARS = 8;
/** A run of token-like characters this long inside a value is treated as a secret of its own, when it is one (tokenLike). */
const TOKEN_RUN = /[A-Za-z0-9+/=_-]{24,}/g;
/**
 * A credential's random characters mix letters and digits; a name made of words doesn't. Without this, a
 * kubeconfig's field name `certificate-authority-data` counted as part of its secret, and every script that
 * wrote or filtered a kubeconfig set off a "Secrets hidden" notice with nothing leaked.
 */
const tokenLike = (run: string) => /[0-9]/.test(run) && /[A-Za-z]/.test(run);
/** How much text on each side of a hidden value its sample keeps. */
const SAMPLE_CHARS = 60;

/** A form a secret's value takes in output. */
export interface SecretForm {
  readonly text: string;
  /** The value itself, encoded or decoded, rather than a token or password inside it. */
  readonly whole: boolean;
}

/** Where a secret's value turned up, and how. */
export interface Sighting {
  /** Each place: the CLI's output, its session, its report, a returned file. */
  readonly where: ReadonlySet<string>;
  /** The whole value turned up at least once, not only a part of it. */
  readonly whole: boolean;
  /** The text around its first appearance, every secret in it already hidden: what printed it. */
  readonly sample: string;
}

export interface Mask {
  /** The text with every secret form replaced by `[NAME hidden]`; `where` names the text, for `hidden`. */
  (text: string, where?: string): string;
  /** The secrets this mask has hidden so far, by name. */
  readonly hidden: ReadonlyMap<string, Sighting>;
  /** The secrets whose values occur in the text, without hiding anything. */
  find(text: string): string[];
}

/** The forms a secret's value takes in output: itself, encoded, decoded, and the credentials inside it. */
export function secretForms(value: string): SecretForm[] {
  const forms = new Map<string, boolean>();
  const add = (form: string | undefined, whole: boolean) => {
    if (form && form.length >= MIN_SECRET_CHARS) forms.set(form, whole || forms.get(form) === true);
  };
  const addWithRuns = (text: string) => {
    add(text, true);
    for (const run of text.match(TOKEN_RUN) ?? []) if (tokenLike(run)) add(run, false);
  };
  addWithRuns(value);
  add(encodeURIComponent(value), true);
  const base64 = Buffer.from(value).toString("base64");
  add(base64, true);
  add(base64.replace(/=+$/, ""), true);
  add(Buffer.from(value).toString("base64url"), true);
  try {
    const url = new URL(value);
    if (url.password) {
      add(url.password, false);
      add(decodeURIComponent(url.password), false);
    }
  } catch {}
  if (/^[A-Za-z0-9+/=_-]+$/.test(value)) {
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(value, "base64"));
      if (/^[\t\n\r\x20-\x7e]+$/.test(decoded)) addWithRuns(decoded);
    } catch {}
  }
  return [...forms].map(([text, whole]) => ({ text, whole }));
}

/** The text around the first `marker`, on one line: a sample that shows what printed a hidden value. */
function sampleAround(text: string, marker: string): string {
  const at = text.indexOf(marker);
  if (at < 0) return "";
  const from = Math.max(0, at - SAMPLE_CHARS);
  const to = Math.min(text.length, at + marker.length + SAMPLE_CHARS);
  const line = text
    .slice(from, to)
    .replace(/\\[nrt]|\s+/g, " ")
    .replace(/`/g, "'")
    .trim();
  return `${from > 0 ? "…" : ""}${line}${to < text.length ? "…" : ""}`;
}

/** Where a machine keeps the names it has masked, under the home directory. Names only. */
export const MASKED_NAMES_PATH = ".kiln/masked-names.json";

/**
 * The names to mask on this machine: this start's, with every earlier start's, which it keeps in a file. A
 * machine has the variables it was created with, so a secret deleted from its group since is still in its
 * environment while the agent no longer names it.
 */
export function rememberedNames(path: string, names: readonly string[]): string[] {
  let earlier: string[] = [];
  try {
    const kept: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(kept)) earlier = kept.filter((name): name is string => typeof name === "string");
  } catch {}
  const all = [...new Set([...earlier, ...names])].sort();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(all));
  return all;
}

/** A mask for the named secrets in `env`. Unset and short ones are skipped. */
export function secretMask(env: NodeJS.ProcessEnv, names: readonly string[]): Mask {
  const forms: { readonly form: SecretForm; readonly name: string }[] = [];
  for (const name of names) {
    const value = env[name];
    if (value) for (const form of secretForms(value)) forms.push({ form, name });
  }
  forms.sort((a, b) => b.form.text.length - a.form.text.length);
  const hidden = new Map<string, { where: Set<string>; whole: boolean; sample: string }>();
  const mask = ((text: string, where = "the worker's log") => {
    let out = text;
    const found = new Map<string, boolean>();
    for (const { form, name } of forms) {
      if (!out.includes(form.text)) continue;
      out = out.split(form.text).join(`[${name} hidden]`);
      found.set(name, form.whole || found.get(name) === true);
    }
    for (const [name, whole] of found) {
      const seen = hidden.get(name);
      if (seen) {
        seen.where.add(where);
        seen.whole ||= whole;
      } else
        hidden.set(name, { where: new Set([where]), whole, sample: sampleAround(out, `[${name} hidden]`) });
    }
    return out;
  }) as Mask;
  Object.defineProperty(mask, "hidden", { value: hidden });
  mask.find = (text) =>
    [...new Set(forms.filter(({ form }) => text.includes(form.text)).map(({ name }) => name))].sort();
  return mask;
}

/** A mask that hides nothing, for a job with no secrets. */
export const noMask: Mask = secretMask({}, []);

/**
 * Rewrites each text file under these paths (files or folders, recursively) with its secrets hidden.
 * Binary files, such as a CLI's database, are left alone: rewriting one as text would break it.
 */
export async function maskFiles(mask: Mask, paths: readonly string[], where: string): Promise<void> {
  if (mask.find === noMask.find) return;
  for (const path of paths) {
    let files: string[];
    try {
      const entries = await readdir(path, { withFileTypes: true, recursive: true });
      files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
    } catch {
      files = [path];
    }
    for (const file of files) {
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = new Uint8Array(await readFile(file));
      } catch {
        continue;
      }
      const masked = maskBytes(mask, bytes, where);
      if (masked !== bytes) await writeFile(file, masked);
    }
  }
}

/** A file's bytes with its secrets hidden, when it is UTF-8 text; other files as they are. */
export function maskBytes(
  mask: Mask,
  bytes: Uint8Array<ArrayBuffer>,
  where: string,
): Uint8Array<ArrayBuffer> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return bytes;
  }
  const masked = mask(text, where);
  return masked === text ? bytes : new Uint8Array(Buffer.from(masked));
}
