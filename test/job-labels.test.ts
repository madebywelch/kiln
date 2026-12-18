/**
 * Board refuses a message's 17th label, and a worker that can't label its settled run once left the job to run
 * again and again. Every label kiln puts on a job is counted here, at each point of its life, against the most
 * a job's spec can carry. A new label must fit in every phase it can appear in, or retire one there.
 */

import { describe, expect, it } from "vitest";
import { REPORT_AFTER_LABEL, REPORT_RETRY_LABEL } from "../lib/board-jobs.ts";
import {
  ANSWER_WAIT_LABEL,
  BRANCH_LABEL,
  encodeJob,
  FAILED_STARTS_LABEL,
  type JobSpec,
  KEPT_UNTIL_LABEL,
  MAX_JOB_LABELS,
  NEEDS_SECRETS_LABEL,
  NOTICE_LABEL,
  REPORT_LABEL,
  RESUME_LABEL,
  RESUMED_AT_LABEL,
  RUN_LABELS,
  WAIT_MODEL_LABEL,
  WAIT_SINCE_LABEL,
  WAIT_UNTIL_LABEL,
} from "../lib/jobs.ts";
import { LAUNCHES_LABEL, TOKEN_HELD_LABEL } from "../lib/machines.ts";
import { PULLS_ENDED_LABEL, WATCH_LABEL } from "../lib/pull-watch.ts";

const pull = { repo: "web", number: 12, branch: "octo/fix-ci", head: "a1b2c3d4e5f6" };
const base: JobSpec = {
  repo: "web",
  kind: "change",
  title: "Fix the flaky checkout test",
  brief: "It fails one run in ten.",
  harness: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  priority: true,
  secrets: "production-write",
  origin: {
    channelId: "C0123",
    threadTs: "1731712345.000100",
    asker: { authenticator: "slack", principalType: "user", principalId: "U123" },
  },
};

/** The fullest specs: continuing, stacked, and linked to a work item with priority, secrets, and a redirected retry thread. */
const specs = {
  continuing: {
    ...encodeJob({
      ...base,
      continues: pull,
      alsoContinues: [{ repo: "api", number: 40 }],
      work: "msg_a1b2c3d4_1",
      swarm: "msg_11223344-0000-4000-8000-000000000000_1",
    }).labels,
    slack: "C9999/1731712999.000100",
  },
  stacked: {
    ...encodeJob({
      ...base,
      stackedOn: pull,
      work: "msg_a1b2c3d4_1",
      swarm: "msg_11223344-0000-4000-8000-000000000000_1",
    }).labels,
    [BRANCH_LABEL]: "octo/fix-the-flaky",
    slack: "C9999/1731712999.000100",
  },
};

const REPORT_RETRYING = [REPORT_LABEL, REPORT_RETRY_LABEL, REPORT_AFTER_LABEL];

/** What a job carries beyond its spec at each point of its life, and whether its run settled (RUN_LABELS gone). */
const phases: Record<string, { readonly labels: readonly string[]; readonly settled: boolean }> = {
  "queued with work to continue, held for the token, after failed starts": {
    labels: [LAUNCHES_LABEL, RESUME_LABEL, TOKEN_HELD_LABEL, FAILED_STARTS_LABEL],
    settled: false,
  },
  "running on a resumed machine after failed starts": {
    labels: [LAUNCHES_LABEL, RESUME_LABEL, RESUMED_AT_LABEL, FAILED_STARTS_LABEL],
    settled: false,
  },
  "asking a question on its machine, its report retrying": {
    labels: [LAUNCHES_LABEL, RESUME_LABEL, ANSWER_WAIT_LABEL, ...REPORT_RETRYING],
    settled: true,
  },
  "paused for secrets, its report retrying": {
    labels: [LAUNCHES_LABEL, RESUME_LABEL, NEEDS_SECRETS_LABEL, ...REPORT_RETRYING],
    settled: true,
  },
  "waiting for inference, its asker told": {
    labels: [
      LAUNCHES_LABEL,
      RESUME_LABEL,
      WAIT_UNTIL_LABEL,
      WAIT_SINCE_LABEL,
      WAIT_MODEL_LABEL,
      NOTICE_LABEL,
    ],
    settled: true,
  },
  "failed with its work kept, its report retrying": {
    labels: [LAUNCHES_LABEL, RESUME_LABEL, KEPT_UNTIL_LABEL, ...REPORT_RETRYING],
    settled: true,
  },
  "failed by the agent before it ran, its report retrying": {
    labels: [LAUNCHES_LABEL, ...REPORT_RETRYING],
    settled: true,
  },
  "completed, its report retrying": { labels: [LAUNCHES_LABEL, ...REPORT_RETRYING], settled: true },
  "completed, its pull requests watched, one ended": {
    labels: [LAUNCHES_LABEL, WATCH_LABEL, PULLS_ENDED_LABEL],
    settled: true,
  },
};

function count(spec: Readonly<Record<string, string>>, phase: (typeof phases)[string]): number {
  const names = new Set([...Object.keys(spec), ...phase.labels]);
  if (phase.settled) for (const name of RUN_LABELS) names.delete(name);
  return names.size;
}

describe("a job's labels", () => {
  for (const [kind, spec] of Object.entries(specs))
    for (const [name, phase] of Object.entries(phases))
      it(`fit Board's limit for a ${kind} job ${name}`, () => {
        expect(count(spec, phase)).toBeLessThanOrEqual(MAX_JOB_LABELS);
      });
});
