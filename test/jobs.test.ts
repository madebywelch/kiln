import { describe, expect, it } from "vitest";
import { HARNESSES } from "../lib/config.ts";
import type { RepoConfig } from "../lib/deployment.ts";
import {
  askerAuth,
  askerOf,
  askerOfSession,
  clipBriefForBoard,
  decodeJob,
  describeSelection,
  encodeJob,
  inferHarness,
  JobError,
  type JobSpec,
  jobBranch,
  jobBranchTaken,
  jobRef,
  jobTitle,
  MAX_BRIEF_CHARS,
  MAX_JOB_TEXT_CHARS,
  maxInlineBriefChars,
  resolveSelection,
} from "../lib/jobs.ts";

const registry: Record<string, RepoConfig> = {
  web: { github: "acme/web", description: "the website" },
  api: {
    github: "acme/api",
    description: "the API",
    defaults: { change: { harness: "pi", model: "gpt-5.5", effort: "xhigh" } },
  },
  docs: {
    github: "acme/docs",
    description: "docs",
    defaults: { change: { effort: "low" }, investigate: { model: "haiku" } },
  },
};

const spec: JobSpec = {
  repo: "web",
  kind: "change",
  title: "Add a christmas theme",
  brief: "Snow on the landing page.\n\nKeep it subtle.",
  harness: "claude",
  model: "opus",
  effort: "high",
  origin: { channelId: "C0123", threadTs: "1731712345.000100" },
};

describe("resolveSelection", () => {
  it("rejects a repo outside the registry", () => {
    expect(() => resolveSelection("nope", "change", {}, registry, HARNESSES)).toThrow(
      /unknown repo or project "nope"/,
    );
  });

  it("rejects a model that belongs to another harness", () => {
    expect(() =>
      resolveSelection("web", "change", { harness: "pi", model: "opus" }, registry, HARNESSES),
    ).toThrow(/runs on claude, not pi/);
  });

  it("rejects a model whose harness it cannot tell", () => {
    expect(() => resolveSelection("web", "change", { model: "mystery-1" }, registry, HARNESSES)).toThrow(
      JobError,
    );
  });

  it("rejects a bare model name for opencode, which needs an AI Gateway ID", () => {
    expect(() => resolveSelection("web", "change", { model: "kimi-k2" }, registry, HARNESSES)).toThrow(
      /AI Gateway model ID/,
    );
    expect(() =>
      resolveSelection("web", "change", { harness: "opencode", model: "luna" }, registry, HARNESSES),
    ).toThrow(/AI Gateway model ID/);
  });

  it("accepts an unknown model when the harness is named", () => {
    expect(
      resolveSelection("web", "change", { harness: "pi", model: "mystery-1" }, registry, HARNESSES),
    ).toEqual({
      harness: "pi",
      model: "mystery-1",
      effort: "high",
    });
  });

  it("runs workers on Claude Code and Pi by default, refusing other harnesses' models with the reason", () => {
    expect(() =>
      resolveSelection("web", "investigate", { model: "deepseek/deepseek-v4.1-flash" }, registry),
    ).toThrow(/opencode \(deepseek\/deepseek-v4.1-flash\) is off: workers run claude, pi only/);
    expect(() => resolveSelection("web", "change", { harness: "opencode" }, registry)).toThrow(
      /opencode .* is off/,
    );
    expect(resolveSelection("web", "change", { harness: "pi" }, registry).harness).toBe("pi");
    expect(resolveSelection("api", "change", {}, registry).harness).toBe("pi");
    expect(resolveSelection("web", "investigate", {}, registry)).toEqual({
      harness: "claude",
      model: "sonnet",
      effort: "high",
    });
  });

  it("researches with a fast model and implements with a heavy one by default", () => {
    expect(resolveSelection("web", "change", {}, registry, HARNESSES)).toEqual({
      harness: "claude",
      model: "opus",
      effort: "high",
    });
    expect(resolveSelection("web", "investigate", {}, registry, HARNESSES)).toEqual({
      harness: "claude",
      model: "sonnet",
      effort: "high",
    });
  });

  it("uses the repo's defaults for that kind of job over the global ones", () => {
    expect(resolveSelection("api", "change", {}, registry, HARNESSES)).toEqual({
      harness: "pi",
      model: "gpt-5.5",
      effort: "xhigh",
    });
    expect(resolveSelection("api", "investigate", {}, registry, HARNESSES)).toEqual({
      harness: "claude",
      model: "sonnet",
      effort: "high",
    });
    expect(resolveSelection("docs", "change", {}, registry, HARNESSES)).toEqual({
      harness: "claude",
      model: "opus",
      effort: "low",
    });
    expect(resolveSelection("docs", "investigate", {}, registry, HARNESSES)).toEqual({
      harness: "claude",
      model: "haiku",
      effort: "high",
    });
  });

  it("puts what was asked for over every default, field by field", () => {
    expect(resolveSelection("api", "change", { effort: "low" }, registry, HARNESSES)).toEqual({
      harness: "pi",
      model: "gpt-5.5",
      effort: "low",
    });
    expect(resolveSelection("api", "change", { model: "sonnet" }, registry, HARNESSES)).toEqual({
      harness: "claude",
      model: "sonnet",
      effort: "xhigh",
    });
    expect(resolveSelection("web", "investigate", { model: "opus" }, registry, HARNESSES)).toEqual({
      harness: "claude",
      model: "opus",
      effort: "high",
    });
    expect(
      resolveSelection("web", "change", { model: "deepseek/deepseek-v4.1-flash" }, registry, HARNESSES),
    ).toEqual({
      harness: "opencode",
      model: "deepseek/deepseek-v4.1-flash",
      effort: "high",
    });
  });

  it("gives a named harness its own default model", () => {
    expect(resolveSelection("web", "change", { harness: "pi" }, registry, HARNESSES)).toEqual({
      harness: "pi",
      model: "gpt-6.2-sol",
      effort: "high",
    });
    expect(resolveSelection("web", "change", { harness: "opencode" }, registry, HARNESSES).model).toBe(
      "openai/gpt-6-luna-fast",
    );
    expect(resolveSelection("web", "investigate", { harness: "claude" }, registry, HARNESSES).model).toBe(
      "sonnet",
    );
    expect(resolveSelection("api", "change", { harness: "claude" }, registry, HARNESSES).model).toBe("opus");
    expect(resolveSelection("api", "change", { harness: "pi" }, registry, HARNESSES).model).toBe("gpt-5.5");
  });
});

describe("Pi's own efforts", () => {
  it("implement at high and research at medium, unless the request or the repo names an effort", () => {
    const sol = { harness: "pi", model: "gpt-6.2-sol" };
    expect(resolveSelection("web", "change", { harness: "pi" }, registry)).toEqual({
      ...sol,
      effort: "high",
    });
    expect(resolveSelection("web", "investigate", { harness: "pi" }, registry)).toEqual({
      ...sol,
      effort: "medium",
    });
    expect(resolveSelection("web", "investigate", { model: "gpt-6.2-sol" }, registry).effort).toBe("medium");
    expect(resolveSelection("web", "investigate", { harness: "pi", effort: "xhigh" }, registry).effort).toBe(
      "xhigh",
    );
    expect(resolveSelection("api", "change", {}, registry).effort).toBe("xhigh");
  });

  it("leave Claude's defaults alone", () => {
    expect(resolveSelection("web", "investigate", { harness: "claude" }, registry).effort).toBe("high");
  });
});

describe("inferHarness", () => {
  it.each([
    ["opus", "claude"],
    ["claude-opus-5-5", "claude"],
    ["Sonnet", "claude"],
    ["gpt-5.5", "pi"],
    ["gpt-5.5-codex", "pi"],
    ["o4-mini", "pi"],
    ["openai/gpt-6-luna-fast", "opencode"],
    ["anthropic/claude-opus-5.5", "opencode"],
    ["deepseek/deepseek-v4.1-flash-1214", "pi"],
    ["deepseek-v4.1-flash", "pi"],
    ["kimi-k2", "opencode"],
    ["gpt-6-luna-fast", "opencode"],
    ["mystery", undefined],
  ])("%s runs on %s", (model, harness) => {
    expect(inferHarness(model)).toBe(harness);
  });
});

describe("encodeJob and decodeJob", () => {
  it("refuses a job whose machine size kiln doesn't launch", () => {
    const encoded = encodeJob({ ...spec, machine: "medium" });
    const huge = { ...encoded, text: encoded.text.replace('"machine":"medium"', '"machine":"huge"') };
    expect(() => decodeJob(huge)).toThrow(/machine=huge is not one of small, medium/);
    const number = { ...encoded, text: encoded.text.replace('"machine":"medium"', '"machine":8') };
    expect(() => decodeJob(number)).toThrow(/machine=8 is not one of small, medium/);
  });

  it("keeps a job's machine size in its metadata, and none for a job posted without one", () => {
    const encoded = encodeJob({ ...spec, machine: "medium" });
    expect(encoded.labels).toEqual({ kiln: "job", repo: "web" });
    expect(decodeJob(encoded).machine).toBe("medium");
    expect(decodeJob(encodeJob({ ...spec, machine: "small" })).machine).toBe("small");
    const unsized = encodeJob(spec);
    expect(unsized.text).not.toContain("machine");
    expect(decodeJob(unsized)).not.toHaveProperty("machine");
  });

  it("round-trips a job with static metadata in the root text rather than labels", () => {
    const encoded = encodeJob({ ...spec, work: "msg_a1b2c3d4-0000-4000-8000-000000000000_1" });
    expect(encoded.labels).toEqual({ kiln: "job", repo: "web" });
    expect(encoded.text.startsWith(`## ${spec.title}\n\n${spec.brief}\n\n\`\`\`kiln-job\n`)).toBe(true);
    for (const name of ["title", "kind", "runs", "harness", "effort", "model", "slack", "asker", "secrets"])
      expect(encoded.labels).not.toHaveProperty(name);
    expect(decodeJob(encoded)).toEqual({
      ...spec,
      secrets: "none",
      work: "msg_a1b2c3d4-0000-4000-8000-000000000000_1",
    });
  });

  it("reads legacy jobs whose spec lived in labels (including pre-runs and pre-heading jobs)", () => {
    const legacyRuns = {
      text: `## ${spec.title}\n\n${spec.brief}`,
      labels: {
        kiln: "job",
        repo: "web",
        kind: "change",
        runs: `claude/${spec.effort}/${spec.model}`,
        slack: "C0123/1731712345.000100",
        secrets: "production-read",
        continues: "web#12@a1b2c3d4e5f6",
        branch: "octo/fix-ci",
        "also-continues": "api#35,docs#4",
      },
    };
    expect(decodeJob(legacyRuns)).toEqual({
      ...spec,
      secrets: "production-read",
      continues: { repo: "web", number: 12, head: "a1b2c3d4e5f6", branch: "octo/fix-ci" },
      alsoContinues: [
        { repo: "api", number: 35 },
        { repo: "docs", number: 4 },
      ],
    });
    const oldest = {
      text: spec.brief,
      labels: {
        kiln: "job",
        repo: "web",
        kind: "change",
        title: spec.title,
        harness: "claude",
        effort: spec.effort,
        model: spec.model ?? "",
        slack: "C0123/1731712345.000100",
      },
    };
    expect(decodeJob(oldest)).toEqual({ ...spec, secrets: "none" });
    expect(jobTitle(oldest)).toBe(spec.title);
  });

  it("keeps a model's own slashes in both metadata and legacy runs labels", () => {
    const encoded = encodeJob({ ...spec, model: "anthropic/claude-opus-5-5" });
    expect(decodeJob(encoded).model).toBe("anthropic/claude-opus-5-5");
    expect(
      decodeJob({
        text: `## ${spec.title}\n\n${spec.brief}`,
        labels: {
          kiln: "job",
          repo: "web",
          kind: "change",
          runs: `claude/${spec.effort}/anthropic/claude-opus-5-5`,
        },
      }).model,
    ).toBe("anthropic/claude-opus-5-5");
    expect(() => encodeJob({ ...spec, model: "two words" })).toThrow(/no spaces/);
  });

  it("round-trips a job without a model or an origin", () => {
    const bare = { ...spec, model: undefined, origin: undefined };
    const encoded = encodeJob(bare);
    expect(encoded.labels).toEqual({ kiln: "job", repo: "web" });
    expect(decodeJob(encoded)).toEqual({ ...bare, secrets: "none" });
  });

  it("lets a slack label override the stored thread while keeping the asker (for retried jobs)", () => {
    const asker = {
      authenticator: "slack-webhook",
      principalType: "user",
      principalId: "slack:T0001:U0001",
      userId: "U0001",
    };
    const encoded = encodeJob({
      ...spec,
      origin: { channelId: "C0123", threadTs: "1.0", asker },
    });
    expect(decodeJob({ ...encoded, labels: { ...encoded.labels, slack: "C9999/9.0" } }).origin).toEqual({
      channelId: "C9999",
      threadTs: "9.0",
      asker,
    });
  });

  it("carries a job's secret group, and refuses one that isn't a group", () => {
    const encoded = encodeJob({ ...spec, secrets: "production-read" });
    expect(encoded.labels.secrets).toBeUndefined();
    expect(decodeJob(encoded).secrets).toBe("production-read");
    expect(decodeJob(encodeJob({ ...spec, secrets: "none" })).secrets).toBe("none");
    expect(() => decodeJob({ ...encoded, labels: { ...encoded.labels, secrets: "everything" } })).toThrow(
      /secrets=everything/,
    );
  });

  it("refuses to encode what a job or board label cannot hold", () => {
    expect(() => encodeJob({ ...spec, title: "two\nlines" })).toThrow(/one line/);
    expect(() => encodeJob({ ...spec, title: "" })).toThrow(/title/);
    expect(() => encodeJob({ ...spec, brief: "x".repeat(9_001) })).toThrow(/brief/);
    expect(() => encodeJob({ ...spec, model: "m".repeat(300) })).toThrow(/too long/);
    expect(() => encodeJob({ ...spec, work: "two words" })).toThrow(/work item ID/);
  });

  it("computes the exact inline brief budget and clips overflowing briefs cleanly within Board limits", () => {
    const simpleLimit = maxInlineBriefChars(spec);
    expect(simpleLimit).toBe(MAX_BRIEF_CHARS);
    expect(encodeJob({ ...spec, brief: "a".repeat(simpleLimit) }).text.length).toBeLessThanOrEqual(
      MAX_JOB_TEXT_CHARS,
    );

    const heavySpec: Omit<JobSpec, "brief"> = {
      ...spec,
      title: "T".repeat(120),
      continues: {
        repo: "web",
        number: 42,
        head: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
        branch: "octocat/very-long-feature-branch-name",
      },
      alsoContinues: Array.from({ length: 18 }, (_, i) => ({
        repo: `service-repo-${i}`,
        number: 100 + i,
        head: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      })),
      work: "msg_12345678-1234-4000-8000-123456789012_1",
      swarm: "msg_87654321-1234-4000-8000-123456789012_1",
      unit: "very-long-unit-key-name",
      role: "worker",
      wave: 2,
      planHash: "abcdef123456",
    };
    const heavyLimit = maxInlineBriefChars(heavySpec);
    expect(heavyLimit).toBeLessThan(MAX_BRIEF_CHARS);
    const exact = encodeJob({ ...heavySpec, brief: "b".repeat(heavyLimit) });
    expect(exact.text.length).toBe(MAX_JOB_TEXT_CHARS);
    expect(() => encodeJob({ ...heavySpec, brief: "b".repeat(heavyLimit + 1) })).toThrow(/10000/);

    const suffix = "\n\n[Full brief attached as kiln-brief.md]";
    const clipped = clipBriefForBoard(`${"paragraph one.\n\n".repeat(80)}tail`, 200, suffix);
    expect(clipped.length).toBeLessThanOrEqual(200);
    expect(clipped.endsWith(suffix)).toBe(true);
    expect(clipBriefForBoard("short brief", 200, suffix)).toBe("short brief");
  });

  it("carries a continued pull request as its branch label and metadata", () => {
    const continues = { repo: "web", number: 12, branch: "octo/fix-ci", head: "a1b2c3d4e5f6" };
    const encoded = encodeJob({ ...spec, continues });
    expect(encoded.labels).toEqual({ kiln: "job", repo: "web", branch: "octo/fix-ci" });
    expect(decodeJob(encoded).continues).toEqual(continues);
    expect(decodeJob(encodeJob(spec)).continues).toBeUndefined();
  });

  it("carries the other repos' pull requests from the same branch, only with a continued one", () => {
    const continues = { repo: "web", number: 12, branch: "octo/fix-ci", head: "a1b2c3d4e5f6" };
    const alsoContinues = [
      { repo: "api", number: 35 },
      { repo: "docs", number: 4 },
    ];
    const encoded = encodeJob({ ...spec, continues, alsoContinues });
    expect(encoded.labels["also-continues"]).toBeUndefined();
    expect(decodeJob(encoded).alsoContinues).toEqual(alsoContinues);
    expect(decodeJob(encodeJob({ ...spec, alsoContinues })).alsoContinues).toBeUndefined();
    expect(decodeJob(encodeJob({ ...spec, continues, alsoContinues: [] })).alsoContinues).toBeUndefined();
    expect(() =>
      decodeJob({
        text: `## ${spec.title}\n\n${spec.brief}`,
        labels: {
          kiln: "job",
          repo: "web",
          kind: "change",
          runs: "claude/high",
          continues: "web#12@a1b2c3d4e5f6",
          branch: "octo/fix-ci",
          "also-continues": "api#thirty-five",
        },
      }),
    ).toThrow(/malformed/);
  });

  it("refuses a continued pull request on an investigate job, or a malformed continues entry", () => {
    const continues = { repo: "web", number: 12, branch: "octo/fix-ci", head: "a1b2c3d" };
    expect(() => encodeJob({ ...spec, kind: "investigate", continues })).toThrow(JobError);
    const encoded = encodeJob({ ...spec, continues });
    expect(() =>
      decodeJob({ ...encoded, labels: { ...encoded.labels, continues: "web#twelve@a1b2c3d" } }),
    ).toThrow(/malformed/);
    const { branch: _, ...withoutBranch } = encoded.labels;
    expect(() => decodeJob({ ...encoded, labels: withoutBranch })).toThrow(/branch/);
  });

  it("carries the pull request it stacks on, branch and all, in a stacked-on label", () => {
    const stackedOn = { repo: "web", number: 12, branch: "octo/add-the-table", head: "a1b2c3d4e5f6" };
    const encoded = encodeJob({ ...spec, stackedOn });
    expect(encoded.labels).toMatchObject({ "stacked-on": "web#12@a1b2c3d4e5f6:octo/add-the-table" });
    expect(encoded.labels.branch).toBeUndefined();
    expect(decodeJob(encoded).stackedOn).toEqual(stackedOn);
    expect(decodeJob(encodeJob(spec)).stackedOn).toBeUndefined();
  });

  it("refuses a stacked job that is an investigation, also continues, or has a malformed label", () => {
    const stackedOn = { repo: "web", number: 12, branch: "octo/add-the-table", head: "a1b2c3d" };
    const continues = { repo: "web", number: 13, branch: "octo/fix-ci", head: "a1b2c3d" };
    expect(() => encodeJob({ ...spec, kind: "investigate", stackedOn })).toThrow(/only a change job stacks/);
    expect(() => encodeJob({ ...spec, stackedOn, continues })).toThrow(/not both/);
    const encoded = encodeJob({ ...spec, stackedOn });
    for (const bad of ["web#12@a1b2c3d", "web#12:octo/x", "web#12@zzzzzzz:octo/x"]) {
      expect(() => decodeJob({ ...encoded, labels: { ...encoded.labels, "stacked-on": bad } })).toThrow(
        /malformed/,
      );
    }
  });

  it("refuses a task that is not a kiln job", () => {
    expect(() => decodeJob({ text: "hi", labels: {} })).toThrow(/not a kiln job/);
  });

  it("runs a job started on Codex, which kiln no longer runs, on Pi", () => {
    const { text, labels } = encodeJob(spec);
    expect(decodeJob({ text, labels: { ...labels, runs: "codex/high" } }).harness).toBe("pi");
    const { runs: _runs, ...legacy } = labels;
    expect(decodeJob({ text, labels: { ...legacy, harness: "codex", effort: "high" } }).harness).toBe("pi");
    expect(() => decodeJob({ text, labels: { ...labels, runs: "constructor/high" } })).toThrow(
      /harness=constructor/,
    );
  });

  it("refuses labels outside the contract", () => {
    const { text, labels } = encodeJob(spec);
    expect(() => decodeJob({ text, labels: { ...labels, runs: "cursor/high" } })).toThrow(/harness=cursor/);
    expect(() => decodeJob({ text, labels: { ...labels, runs: "claude/extreme" } })).toThrow(
      /effort=extreme/,
    );
    expect(() => decodeJob({ text: "no heading", labels })).toThrow(/heading/);
    expect(() => decodeJob({ text, labels: { ...labels, slack: "C0123" } })).toThrow(/malformed/);
    const { repo: _repo, ...noRepo } = labels;
    expect(() => decodeJob({ text, labels: noRepo })).toThrow(/repo is missing/);
  });
});

describe("naming", () => {
  it("describes a selection", () => {
    expect(describeSelection({ harness: "opencode", model: undefined, effort: "xhigh" })).toBe(
      "opencode default/xhigh",
    );
  });

  it("makes a readable, safe branch name", () => {
    expect(jobBranch("octo", "Add a Christmas theme!")).toBe("octo/add-a-christmas-theme");
    expect(jobBranch("octo", "Stop a stray noise or okay from derailing the voice turn")).toBe(
      "octo/stop-a-stray-noise-or-okay-from",
    );
    expect(jobBranch("octo", "???")).toBe("octo/job");
    expect(jobBranch("octo", "a".repeat(80))).toBe(`octo/${"a".repeat(40)}`);
    expect(jobBranchTaken("octo/add-snow", "msg_b799fe5c-0000-4000-8000-000000000000_1")).toBe(
      "octo/add-snow-b799fe5c",
    );
  });
});

describe("jobRef", () => {
  it("shortens a board ID to its first block, which survives being copied by a model", () => {
    expect(jobRef("msg_b799fe5c-a9d4-40f2-983a-6d9a6ad32dbd_1")).toBe("b799fe5c");
    expect(jobRef("812")).toBe("812");
  });
});

describe("the asker", () => {
  const slackUser = {
    authenticator: "slack-webhook",
    issuer: "slack:T0001",
    principalId: "slack:T0001:U0001",
    principalType: "user",
    attributes: { user_id: "U0001", channel_id: "C0123", email: "someone@example.com", action_token: "xyz" },
  };
  const asker = {
    authenticator: "slack-webhook",
    issuer: "slack:T0001",
    principalId: "slack:T0001:U0001",
    principalType: "user",
    userId: "U0001",
  };

  it("keeps a person's identity and Slack user ID, and nothing else from the turn's auth", () => {
    expect(askerOf(slackUser)).toEqual(asker);
  });

  it("is no one when the turn runs as the app or as nobody", () => {
    expect(
      askerOf({ authenticator: "app", principalId: "eve:app", principalType: "runtime" }),
    ).toBeUndefined();
    expect(askerOf({ authenticator: "none", principalId: "x", principalType: "anonymous" })).toBeUndefined();
    expect(askerOf(null)).toBeUndefined();
  });

  it("falls back to the person who started the session when the turn runs as the app", () => {
    const app = { authenticator: "app", principalId: "eve:app", principalType: "runtime" };
    expect(askerOfSession({ current: app, initiator: slackUser })).toEqual(asker);
    expect(askerOfSession({ current: slackUser, initiator: null })).toEqual(asker);
    expect(askerOfSession({ current: app, initiator: app })).toBeUndefined();
  });

  it("rides on the job and comes back, so its report can run as them", () => {
    const withAsker = { ...spec, origin: { ...(spec.origin as NonNullable<JobSpec["origin"]>), asker } };
    const encoded = encodeJob(withAsker);
    expect(encoded.labels.asker).toBeUndefined();
    expect(decodeJob(encoded)).toEqual({ ...withAsker, secrets: "none" });
    expect(askerAuth(asker)).toEqual({
      authenticator: "slack-webhook",
      issuer: "slack:T0001",
      principalId: "slack:T0001:U0001",
      principalType: "user",
      attributes: { user_id: "U0001" },
    });
  });

  it("drops a malformed legacy asker without losing the job or its thread", () => {
    const { text, labels } = encodeJob(spec);
    for (const bad of ["{", '{"principalType":"user"}', "[]"]) {
      expect(
        decodeJob({ text, labels: { ...labels, slack: "C0123/1731712345.000100", asker: bad } }).origin,
      ).toEqual(spec.origin);
    }
  });
});
