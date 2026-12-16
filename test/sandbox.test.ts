import { describe, expect, it } from "vitest";
import {
  AGENT_SETUP_SCRIPT,
  deletesWhenIdle,
  GH_TOKEN_PLACEHOLDER,
  githubPolicy,
  PLAYWRIGHT_CORE_VERSION,
  SCREENSHOT_CLI_SCRIPT,
} from "../agent/sandbox/sandbox.ts";

describe("which turns open a sandbox that is deleted when idle", () => {
  const session = { id: "s", auth: { current: null, initiator: null }, turn: { id: "t", sequence: 0 } };

  it("keeps the sandbox of a turn a person started, and of a session eve describes without a schedule", () => {
    expect(deletesWhenIdle(session)).toBe(false);
    expect(deletesWhenIdle({ ...session, schedule: undefined })).toBe(false);
  });

  it("keeps the sandbox of job-reports and pull-requests deliveries into an interactive thread", () => {
    expect(deletesWhenIdle({ ...session, schedule: { definition: "job-reports" } })).toBe(false);
    expect(
      deletesWhenIdle({
        ...session,
        turn: { id: "t2", sequence: 1 },
        schedule: { definition: "job-reports" },
      }),
    ).toBe(false);
    expect(deletesWhenIdle({ ...session, schedule: { definition: "pull-requests" } })).toBe(false);
  });

  it("keeps the sandbox when a webhook continues an existing interactive thread, and deletes a fresh unthreaded one", () => {
    expect(
      deletesWhenIdle({
        ...session,
        turn: { id: "t2", sequence: 2 },
        schedule: { definition: "hooks" },
      }),
    ).toBe(false);
    expect(deletesWhenIdle({ ...session, schedule: { definition: "hooks" } })).toBe(true);
  });

  it("deletes the sandbox of a standalone scheduled task firing", () => {
    expect(deletesWhenIdle({ ...session, schedule: { definition: "tasks", instance: "check-back" } })).toBe(
      true,
    );
    expect(
      deletesWhenIdle({
        ...session,
        turn: { id: "t2", sequence: 1 },
        schedule: { definition: "tasks", instance: "check-back" },
      }),
    ).toBe(true);
  });
});

describe("the sandbox's GitHub policy", () => {
  it("signs GitHub's API and git hosts at ring0's egress proxy, leaves other egress open, and keeps the token out of the placeholder", () => {
    const policy = githubPolicy("ghp_example");
    expect(policy.outbound).toBe("open");
    expect(policy.inbound).toBe("ring0-only");
    expect(policy.allow_domains).toEqual([]);
    expect(policy.credentials).toEqual([
      {
        domain: "api.github.com",
        methods: [],
        path_prefix: "",
        header_name: "Authorization",
        placeholder: GH_TOKEN_PLACEHOLDER,
        secret_ref: "ghp_example",
        forward_url: "",
        attach_oidc_token: false,
      },
      {
        domain: "github.com",
        methods: [],
        path_prefix: "",
        header_name: "Authorization",
        placeholder: "",
        secret_ref: `Basic ${Buffer.from("x-access-token:ghp_example").toString("base64")}`,
        forward_url: "",
        attach_oidc_token: false,
      },
    ]);
    const gitHeader = policy.credentials?.[1]?.secret_ref ?? "";
    expect(Buffer.from(gitHeader.replace(/^Basic /, ""), "base64").toString()).toBe(
      "x-access-token:ghp_example",
    );
    expect(GH_TOKEN_PLACEHOLDER).not.toMatch(/gh[pousr]_/);
  });
});

describe("the agent template setup script", () => {
  it("installs pinned playwright-core without a duplicate browser download and bakes a valid screenshot CLI", () => {
    expect(AGENT_SETUP_SCRIPT).toContain("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1");
    expect(AGENT_SETUP_SCRIPT).toContain(`playwright-core@${PLAYWRIGHT_CORE_VERSION}`);
    expect(AGENT_SETUP_SCRIPT).toContain("/usr/local/bin/screenshot");
    expect(AGENT_SETUP_SCRIPT).toContain("/etc/profile.d/kiln-node.sh");
    const body = SCREENSHOT_CLI_SCRIPT.replace(/^#!.*\n/, "");
    expect(() => new Function("require", "process", "console", body)).not.toThrow();
  });
});
