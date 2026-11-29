/**
 * Fails on `//` comments in the repo's TypeScript and JavaScript. Biome has no such rule, and its plugins
 * can't see comments, so this reads each file with a lexer that knows strings, template literals, and
 * regular expressions: `//` inside any of them is code, not a comment. Directives tools read stay
 * allowed: `// biome-ignore`, `// @ts-…`, and `/// <reference …>`.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface LineComment {
  readonly line: number;
  readonly text: string;
}

const DIRECTIVE = /^\/\/\/?\s*(biome-ignore|@ts-|<reference\b)/;
const REGEX_AFTER_WORD = new Set([
  "return",
  "typeof",
  "instanceof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "yield",
  "await",
]);

export function lineComments(source: string): LineComment[] {
  const found: LineComment[] = [];
  const templates: number[] = [];
  let line = 1;
  let i = source.startsWith("#!") ? source.indexOf("\n") : 0;
  if (i < 0) return found;
  let last = "";
  let lastWord = "";

  const advance = (to: number) => {
    for (let k = i; k < to; k++) if (source[k] === "\n") line++;
    i = to;
  };
  const skipQuoted = (quote: string) => {
    let k = i + 1;
    while (k < source.length && source[k] !== quote && source[k] !== "\n") k += source[k] === "\\" ? 2 : 1;
    advance(k + 1);
  };
  const skipTemplate = () => {
    let k = i;
    while (k < source.length) {
      if (source[k] === "\\") k += 2;
      else if (source[k] === "`") {
        advance(k + 1);
        return;
      } else if (source[k] === "$" && source[k + 1] === "{") {
        advance(k + 2);
        templates.push(0);
        return;
      } else k++;
    }
    advance(k);
  };
  const skipRegex = () => {
    let k = i + 1;
    let inClass = false;
    while (k < source.length && source[k] !== "\n") {
      const c = source[k];
      if (c === "/" && !inClass) break;
      if (c === "[") inClass = true;
      if (c === "]") inClass = false;
      k += c === "\\" ? 2 : 1;
    }
    k++;
    while (k < source.length && /[a-z]/i.test(source[k] ?? "")) k++;
    advance(k);
  };

  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === "\n" || c === " " || c === "\t" || c === "\r") {
      advance(i + 1);
    } else if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const text = source.slice(i, end < 0 ? source.length : end);
      if (!DIRECTIVE.test(text)) found.push({ line, text: text.trim() });
      advance(end < 0 ? source.length : end);
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      advance(end < 0 ? source.length : end + 2);
    } else if (c === '"' || c === "'") {
      skipQuoted(c);
      last = c;
      lastWord = "";
    } else if (c === "`") {
      advance(i + 1);
      skipTemplate();
      last = "`";
      lastWord = "";
    } else if (c === "/") {
      const regex = last === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(last) || REGEX_AFTER_WORD.has(lastWord);
      if (regex) skipRegex();
      else advance(i + 1);
      last = regex ? "/regex" : "/";
      lastWord = "";
    } else if (c === "{" && templates.length) {
      templates[templates.length - 1] = (templates.at(-1) ?? 0) + 1;
      advance(i + 1);
      last = c;
      lastWord = "";
    } else if (c === "}" && templates.length) {
      const depth = templates.at(-1) ?? 0;
      if (depth === 0) {
        templates.pop();
        advance(i + 1);
        skipTemplate();
        last = "`";
      } else {
        templates[templates.length - 1] = depth - 1;
        advance(i + 1);
        last = c;
      }
      lastWord = "";
    } else if (/[A-Za-z_$0-9]/.test(c)) {
      let k = i;
      while (k < source.length && /[A-Za-z_$0-9]/.test(source[k] ?? "")) k++;
      lastWord = source.slice(i, k);
      last = "w";
      advance(k);
    } else {
      last = c;
      lastWord = "";
      advance(i + 1);
    }
  }
  return found;
}

function main(): void {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(file))
    .filter((file) => !file.startsWith("skills/") && !file.startsWith("agent/skills/"));
  let count = 0;
  for (const file of files) {
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const comment of lineComments(source)) {
      count++;
      console.error(`${file}:${comment.line}: ${comment.text}`);
    }
  }
  if (count > 0) {
    console.error(
      `\n${count} line comment${count === 1 ? "" : "s"}. Say it in a name, a test, a doc comment on the declaration, or docs/decisions.md.`,
    );
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
