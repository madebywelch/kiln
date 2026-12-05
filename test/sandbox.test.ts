import { describe, expect, it } from "vitest";
import { GH_TOKEN_PLACEHOLDER, githubPolicy, startedBySchedule } from "../agent/sandbox/sandbox.ts";

describe("which turns open a sandbox that is deleted when idle", () => {
  const session = { id: "s", auth: { current: null, initiator: null }, turn: { id: "t", sequence: 0 } };

  it("keeps the sandbox of a turn a person started, and of a session eve describes without a schedule", () => {
    expect(startedBySchedule(session)).toBe(false);
    expect(startedBySchedule({ ...session, schedule: undefined })).toBe(false);
  });

  it("marks the sandbox of a turn a schedule started", () => {
    expect(startedBySchedule({ ...session, schedule: { definition: "tasks", instance: "check-back" } })).toBe(
      true,
    );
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
