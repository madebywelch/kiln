/**
 * Rules for jobs that a deployment keeps in the agent's drive, outside every repo: `job-rules/all.md` for every
 * job, and `job-rules/<project>.md` for one project's. The agent reads them each time it launches or resumes a
 * job's machine and sends them in the worker's settings (KILN_JOB_RULES); a run that starts the coding CLI
 * afresh puts them in its prompt after kiln's house rules. People change them through the agent, and the drive
 * keeps each version.
 */

import { type DriveStore, drivePath } from "./drive.ts";

export const JOB_RULES_FOLDER = "job-rules";
/** The worker setting that carries a job's rules to its machine. */
export const JOB_RULES_SETTING = "KILN_JOB_RULES";
/** The most of a job's rules its prompt carries; more is cut, and the prompt says where. */
export const MAX_JOB_RULES_CHARS = 8_000;

/** The drive files a job on `project` takes rules from, every job's first. */
export function jobRulesPaths(project: string): string[] {
  return [`${JOB_RULES_FOLDER}/all.md`, `${JOB_RULES_FOLDER}/${project}.md`];
}

/** A project's job rules from the drive, or "" when it has none. Throws when the drive can't be read. */
export async function readJobRules(store: DriveStore, project: string): Promise<string> {
  const parts: string[] = [];
  for (const path of jobRulesPaths(project)) {
    const file = await store.read(drivePath(path));
    const text = file ? new TextDecoder().decode(file.bytes).trim() : "";
    if (text) parts.push(text);
  }
  const rules = parts.join("\n\n");
  return rules.length > MAX_JOB_RULES_CHARS
    ? `${rules.slice(0, MAX_JOB_RULES_CHARS)}\n[cut at ${MAX_JOB_RULES_CHARS} characters]`
    : rules;
}
