import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";

function collectTsFiles(dirs: readonly string[]): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  for (const dir of dirs) walk(dir);
  return files;
}

/**
 * Finds runtime import cycles across source modules. Rolldown bundles the agent into a single Vercel
 * serverless chunk, so a circular value import (such as two modules referencing each other's top-level
 * constants) triggers a Temporal Dead Zone `ReferenceError` at cold start even when individual unit tests pass.
 */
function findRuntimeCycles(dirs: readonly string[]): string[][] {
  const files = collectTsFiles(dirs);
  const graph = new Map<string, string[]>();
  const pattern = /^import\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/gm;
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const deps: string[] = [];
    for (const match of src.matchAll(pattern)) {
      const spec = match[1];
      if (!spec) continue;
      const target = normalize(join(dirname(file), spec));
      if (existsSync(target)) deps.push(target);
    }
    graph.set(file, deps);
  }
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const dfs = (node: string) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (state.get(next) === 1) {
        cycles.push([...stack.slice(stack.indexOf(next)), next]);
      } else if (!state.get(next)) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const file of files) if (!state.get(file)) dfs(file);
  return cycles;
}

describe("runtime import graph", () => {
  it("has no circular runtime imports across lib/, agent/, and worker/", () => {
    expect(findRuntimeCycles(["lib", "agent", "worker"])).toEqual([]);
  });
});
