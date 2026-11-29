/**
 * The agent's drive: a folder of files it organizes however it likes, and its
 * only memory. One file is there from the start and can't be deleted, moved, or
 * renamed: AGENTS.md, the agent's whole standing prompt (who it is, its rules,
 * the people it works with), shown every turn. Every change to it keeps the
 * previous version under .history/. Everything else it reads when it looks.
 */

import { starterAgentsMd } from "./agents-starter.ts";

export interface DriveEntry {
  readonly path: string;
  readonly size: number;
  readonly updatedAt: string;
}

/** Where the files live. Blob in production; a map in tests. Paths are relative to the drive's root. */
export interface StoredFile {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  /** Changes with every write: what a conditional write checks. */
  readonly version: string;
}

export interface DriveStore {
  list(prefix: string): Promise<DriveEntry[]>;
  read(path: string): Promise<StoredFile | null>;
  /** With `ifVersion`, writes only over that version of the file, else throws DriveConflict. */
  write(path: string, bytes: Uint8Array, contentType: string, ifVersion?: string): Promise<void>;
  /** Writes the file only if there is none, atomically: false when one exists. */
  create(path: string, bytes: Uint8Array, contentType: string): Promise<boolean>;
  remove(path: string): Promise<void>;
}

export class DriveError extends Error {
  override readonly name: string = "DriveError";
}

/** The file changed between a read and a conditional write of it. */
export class DriveConflict extends DriveError {
  override readonly name = "DriveConflict";
}

/** How many times an edit reapplies itself over a file that keeps changing under it. */
const EDIT_ATTEMPTS = 5;

/** The files every drive has, with what they start as. The agent edits them; nobody removes them. */
export const defaultFiles = (): Readonly<Record<string, string>> => ({ "AGENTS.md": starterAgentsMd() });
/** The default file the agent sees every turn. */
export const TURN_FILE = "AGENTS.md";
const isDefault = (path: string) => path === TURN_FILE;
/** How much of AGENTS.md the agent sees every turn: room for its rules, its people, and its decisions. */
const MAX_TURN_CHARS = 24_000;
/** Where earlier versions of AGENTS.md are kept. */
export const HISTORY_FOLDER = ".history/";
/** Matches what a job takes and returns (MAX_JOB_FILE_BYTES), so any file can move between them. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** The most text one read returns; a longer file is read in parts with an offset. */
export const MAX_TEXT_READ = 100_000;
/** The most files one search reads, newest first; the result says when it stopped short. */
const MAX_SEARCH_FILES = 2_000;
const MAX_SEARCH_HITS = 40;
/** How much of a matching line a search hit shows; the hit's offset reads the rest with drive_read. */
const MAX_HIT_CHARS = 1_000;

const TEXT_TYPES: Readonly<Record<string, string>> = {
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  json: "application/json",
  csv: "text/csv; charset=utf-8",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  html: "text/html; charset=utf-8",
  svg: "image/svg+xml",
};
const BINARY_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  mp4: "video/mp4",
  zip: "application/zip",
};

const extension = (path: string) => path.split(".").at(-1)?.toLowerCase() ?? "";
export const isText = (path: string) => extension(path) in TEXT_TYPES;
export const contentTypeOf = (path: string) =>
  TEXT_TYPES[extension(path)] ?? BINARY_TYPES[extension(path)] ?? "application/octet-stream";

/** A clean relative path: no leading slash, no `.` or `..`, ordinary characters, not too deep. */
export function drivePath(raw: string): string {
  const path = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = path.split("/");
  if (!path || segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new DriveError(`"${raw}" is not a file path in the drive`);
  }
  if (segments.some((s) => !/^[\w.() -]{1,100}$/.test(s))) {
    throw new DriveError(`"${raw}": use letters, digits, spaces, and . _ - ( ) in names`);
  }
  if (segments.length > 8) throw new DriveError(`"${raw}" is nested too deep; keep it within 8 folders`);
  return path;
}

/** A file name made safe for the drive: other characters become "-", and it keeps its extension. */
export function driveName(raw: string): string {
  const cleaned = raw
    .split("/")
    .at(-1)
    ?.replace(/[^\w.() -]/g, "-")
    .replace(/^\.+$/, "")
    .trim();
  if (!cleaned) return "file";
  return cleaned.length > 100 ? cleaned.slice(cleaned.length - 100) : cleaned;
}

/** A folder prefix for listing: "" for the root, else a clean path with a trailing slash. */
export function driveFolder(raw: string | undefined): string {
  if (!raw?.trim() || raw.trim() === "/") return "";
  return `${drivePath(raw)}/`;
}

/** Writes any default file that is missing. */
export async function ensureDefaults(store: DriveStore): Promise<void> {
  for (const [path, text] of Object.entries(defaultFiles())) {
    if (!(await store.read(path)))
      await store.write(path, new TextEncoder().encode(text), contentTypeOf(path));
  }
}

function checkSize(bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_FILE_BYTES)
    throw new DriveError(`files are limited to ${MAX_FILE_BYTES / 1024 / 1024} MB`);
}

const permanent = (path: string) =>
  new DriveError(`${path} is one of the drive's permanent files; edit it instead`);

/**
 * Writes a file. Before AGENTS.md changes, its current version is copied to .history/, so a bad
 * edit of the agent's prompt can be undone. Given the file as it was read, writes only over that version.
 */
async function save(
  store: DriveStore,
  path: string,
  bytes: Uint8Array,
  read?: StoredFile | null,
): Promise<void> {
  if (path === TURN_FILE) {
    const current = read === undefined ? await store.read(path) : read;
    if (current) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      await store.write(`${HISTORY_FOLDER}AGENTS-${stamp}.md`, current.bytes, contentTypeOf(path));
    }
  }
  await store.write(path, bytes, contentTypeOf(path), read?.version);
}

export async function writeFile(store: DriveStore, raw: string, bytes: Uint8Array): Promise<string> {
  const path = drivePath(raw);
  checkSize(bytes);
  await save(store, path, bytes);
  return path;
}

/**
 * Changes part of a text file: replaces `find`, which must occur exactly once, with `replace`, or
 * appends `replace` as a new line when `find` is omitted. Creates the file on an append.
 */
export async function editFile(
  store: DriveStore,
  raw: string,
  replace: string,
  find?: string,
): Promise<{ path: string; size: number }> {
  const path = drivePath(raw);
  if (!isText(path)) throw new DriveError(`${path} is not a text file; use drive_write`);
  /*
   * Another edit can land between this one's read and write, as two edits in one step do: the write
   * is conditional on the version read, and on a conflict the edit reapplies itself to the new text.
   */
  for (let attempt = 1; ; attempt++) {
    const file = await store.read(path);
    const bytes = new TextEncoder().encode(edited(path, file, replace, find));
    checkSize(bytes);
    try {
      await save(store, path, bytes, file);
      return { path, size: bytes.byteLength };
    } catch (error) {
      if (!(error instanceof DriveConflict) || attempt >= EDIT_ATTEMPTS) throw error;
    }
  }
}

/** The file's text after the edit: `find` replaced, or `replace` appended as a line. */
function edited(path: string, file: StoredFile | null, replace: string, find: string | undefined): string {
  const text = file ? new TextDecoder().decode(file.bytes) : "";
  let next: string;
  if (find === undefined || find === "") {
    next = text === "" || text.endsWith("\n") ? `${text}${replace}\n` : `${text}\n${replace}\n`;
  } else {
    if (!file) throw new DriveError(`no file at ${path}`);
    const count = text.split(find).length - 1;
    if (count === 0)
      throw new DriveError(`the text to replace is not in ${path}; read it and copy it exactly`);
    if (count > 1)
      throw new DriveError(`the text to replace occurs ${count} times in ${path}; include more of it`);
    next = text.replace(find, () => replace);
  }
  return next;
}

/** Which part of a text file to read, in characters: from `offset` (negative counts from the end), up to `limit`. */
export interface TextRange {
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}

export async function readText(
  store: DriveStore,
  raw: string,
  range: TextRange = {},
): Promise<{
  path: string;
  text?: string;
  contentType: string;
  size: number;
  chars?: number;
  offset?: number;
  next?: number;
}> {
  const path = drivePath(raw);
  const file = await store.read(path);
  if (!file) throw new DriveError(`no file at ${path}`);
  if (!isText(path)) return { path, contentType: file.contentType, size: file.bytes.byteLength };
  const text = new TextDecoder().decode(file.bytes);
  const limit = Math.min(Math.max(1, Math.floor(range.limit ?? MAX_TEXT_READ)), MAX_TEXT_READ);
  const asked = Math.floor(range.offset ?? 0);
  const start = asked < 0 ? Math.max(0, text.length + asked) : Math.min(asked, text.length);
  const end = Math.min(start + limit, text.length);
  const whole = start === 0 && end === text.length;
  return {
    path,
    contentType: file.contentType,
    size: file.bytes.byteLength,
    text: whole
      ? text
      : `${text.slice(start, end)}\n[characters ${start} to ${end} of ${text.length}${end < text.length ? `; read on with offset ${end}` : ""}]`,
    ...(whole ? {} : { chars: text.length, offset: start, ...(end < text.length ? { next: end } : {}) }),
  };
}

export async function moveFile(store: DriveStore, rawFrom: string, rawTo: string): Promise<string> {
  const from = drivePath(rawFrom);
  const to = drivePath(rawTo);
  if (isDefault(from)) throw permanent(from);
  const file = await store.read(from);
  if (!file) throw new DriveError(`no file at ${from}`);
  await store.write(to, file.bytes, contentTypeOf(to));
  await store.remove(from);
  return to;
}

export async function removeFile(store: DriveStore, raw: string): Promise<string> {
  const path = drivePath(raw);
  if (isDefault(path)) throw permanent(path);
  await store.remove(path);
  return path;
}

/** The agent's prompt: AGENTS.md, cut at MAX_TURN_CHARS. Empty when the file is missing or blank. */
export async function turnContext(store: DriveStore): Promise<string> {
  const file = await store.read(TURN_FILE);
  const text = file ? new TextDecoder().decode(file.bytes).trim() : "";
  return text.length > MAX_TURN_CHARS
    ? `${text.slice(0, MAX_TURN_CHARS)}\n[cut: ${TURN_FILE} is too long; tighten it]`
    : text;
}

export interface SearchHit {
  readonly path: string;
  readonly line: number;
  /** Where the line starts in the file, in characters: drive_read's offset for the whole line and what follows. */
  readonly offset?: number;
  readonly text: string;
}

export interface SearchResult {
  readonly hits: SearchHit[];
  /** How many text files were read, of how many the search covers. */
  readonly searched: number;
  readonly files: number;
  /** Set when the search stopped short of every file, so an empty result never reads as "nothing matches". */
  readonly note?: string;
}

/** How many files a search reads at once: each read is a request to the store. */
const SEARCH_READS_AT_ONCE = 16;

/**
 * Case-insensitive search through the text files under a folder, newest first. Earlier versions of
 * AGENTS.md (.history/) are searched only when the folder is inside it.
 */
export async function searchDrive(
  store: DriveStore,
  query: string,
  rawFolder?: string,
): Promise<SearchResult> {
  const needle = query.trim().toLowerCase();
  if (!needle) throw new DriveError("search for something");
  const folder = driveFolder(rawFolder);
  const entries = (await store.list(folder))
    .filter(
      (e) => isText(e.path) && (folder.startsWith(HISTORY_FOLDER) || !e.path.startsWith(HISTORY_FOLDER)),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const covered = entries.slice(0, MAX_SEARCH_FILES);
  const hits: SearchHit[] = [];
  let searched = 0;
  for (let at = 0; at < covered.length && hits.length < MAX_SEARCH_HITS; at += SEARCH_READS_AT_ONCE) {
    const batch = covered.slice(at, at + SEARCH_READS_AT_ONCE);
    const files = await Promise.all(batch.map((entry) => store.read(entry.path)));
    searched += batch.length;
    batch.forEach((entry, index) => {
      if (hits.length < MAX_SEARCH_HITS && entry.path.toLowerCase().includes(needle))
        hits.push({ path: entry.path, line: 0, text: "(path)" });
      const file = files[index];
      if (file) hits.push(...linesMatching(entry.path, file, needle, MAX_SEARCH_HITS - hits.length));
    });
  }
  const note =
    hits.length >= MAX_SEARCH_HITS && searched < entries.length
      ? `stopped at ${MAX_SEARCH_HITS} hits after ${searched} of ${entries.length} files, newest first; narrow the query or the folder`
      : searched < entries.length
        ? `searched the newest ${searched} of ${entries.length} files; the older ones weren't read, so search their folder`
        : undefined;
  return { hits, searched, files: entries.length, ...(note ? { note } : {}) };
}

function linesMatching(path: string, file: StoredFile, needle: string, room: number): SearchHit[] {
  const hits: SearchHit[] = [];
  let offset = 0;
  for (const [index, text] of new TextDecoder().decode(file.bytes).split("\n").entries()) {
    if (hits.length >= room) break;
    if (text.toLowerCase().includes(needle)) {
      const line = text.trim();
      hits.push({
        path,
        line: index + 1,
        offset,
        text:
          line.length > MAX_HIT_CHARS
            ? `${line.slice(0, MAX_HIT_CHARS)} [line cut; read it from offset]`
            : line,
      });
    }
    offset += text.length + 1;
  }
  return hits;
}

/** A drive kept in memory, for tests and local development. */
export function memoryDrive(now: () => string = () => new Date().toISOString()): DriveStore {
  const files = new Map<
    string,
    { bytes: Uint8Array; contentType: string; updatedAt: string; version: string }
  >();
  let writes = 0;
  return {
    async list(prefix) {
      return [...files.entries()]
        .filter(([path]) => path.startsWith(prefix))
        .map(([path, f]) => ({ path, size: f.bytes.byteLength, updatedAt: f.updatedAt }))
        .sort((a, b) => a.path.localeCompare(b.path));
    },
    async read(path) {
      const f = files.get(path);
      return f ? { bytes: f.bytes, contentType: f.contentType, version: f.version } : null;
    },
    async write(path, bytes, contentType, ifVersion) {
      if (ifVersion !== undefined && files.get(path)?.version !== ifVersion)
        throw new DriveConflict(`${path} changed since it was read`);
      files.set(path, { bytes, contentType, updatedAt: now(), version: String(++writes) });
    },
    async create(path, bytes, contentType) {
      if (files.has(path)) return false;
      files.set(path, { bytes, contentType, updatedAt: now(), version: String(++writes) });
      return true;
    },
    async remove(path) {
      files.delete(path);
    },
  };
}
