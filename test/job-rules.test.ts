import { describe, expect, it } from "vitest";
import { memoryDrive } from "../lib/drive.ts";
import { jobRulesPaths, MAX_JOB_RULES_CHARS, readJobRules } from "../lib/job-rules.ts";

const text = (value: string) => new TextEncoder().encode(value);

describe("readJobRules", () => {
  it("reads every job's rules, then the project's", async () => {
    const store = memoryDrive();
    await store.write("job-rules/all.md", text("Never touch production.\n"), "text/markdown");
    await store.write("job-rules/web.md", text("Run the e2e suite.\n"), "text/markdown");
    await store.write("job-rules/api.md", text("Not this one.\n"), "text/markdown");
    expect(await readJobRules(store, "web")).toBe("Never touch production.\n\nRun the e2e suite.");
    expect(jobRulesPaths("web")).toEqual(["job-rules/all.md", "job-rules/web.md"]);
  });

  it("has none when the drive has none, or only blank files", async () => {
    const store = memoryDrive();
    expect(await readJobRules(store, "web")).toBe("");
    await store.write("job-rules/all.md", text("  \n"), "text/markdown");
    expect(await readJobRules(store, "web")).toBe("");
  });

  it("cuts rules longer than a prompt carries, and says where", async () => {
    const store = memoryDrive();
    await store.write("job-rules/all.md", text("x".repeat(MAX_JOB_RULES_CHARS + 50)), "text/markdown");
    const rules = await readJobRules(store, "web");
    expect(rules).toHaveLength(MAX_JOB_RULES_CHARS + `\n[cut at ${MAX_JOB_RULES_CHARS} characters]`.length);
    expect(rules.endsWith(`[cut at ${MAX_JOB_RULES_CHARS} characters]`)).toBe(true);
  });
});
