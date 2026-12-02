import { describe, expect, it } from "vitest";
import { hasLeft, reportAuth, type SlackLookup, slackPersonOf } from "../agent/lib/people.ts";
import { SlackApiError } from "../agent/lib/slack.ts";
import type { Asker } from "../lib/jobs.ts";

/** A Slack stub answering users.info for one person, and recording what it was asked. */
function slackWith(answer: Record<string, unknown> | Error) {
  const calls: { operation: string; body: Record<string, unknown>; teamId?: string }[] = [];
  const lookup: SlackLookup = async (operation, body, teamId) => {
    calls.push({ operation, body, ...(teamId ? { teamId } : {}) });
    if (answer instanceof Error) throw answer;
    return { ok: true, ...answer };
  };
  return { lookup, calls };
}

const asker: Asker = {
  authenticator: "slack-webhook",
  principalType: "user",
  principalId: "slack:T1:U1",
  issuer: "slack:T1",
  userId: "U1",
};

describe("slackPersonOf", () => {
  it("reads the person and workspace from a Slack principal", () => {
    expect(slackPersonOf(asker)).toEqual({ userId: "U1", teamId: "T1" });
    expect(slackPersonOf({ authenticator: "slack-webhook", principalId: "slack:U1" })).toEqual({
      userId: "U1",
    });
  });

  it("names no person for a bot, another authenticator, or a malformed principal", () => {
    expect(slackPersonOf({ authenticator: "slack-webhook", principalId: "slack:T1:bot:B1" })).toBeUndefined();
    expect(slackPersonOf({ authenticator: "slack-webhook", principalId: "slack:bot:B1" })).toBeUndefined();
    expect(slackPersonOf({ authenticator: "vercel-oidc", principalId: "slack:T1:U1" })).toBeUndefined();
    expect(slackPersonOf({ authenticator: "slack-webhook", principalId: "U1" })).toBeUndefined();
  });
});

describe("hasLeft", () => {
  it("asks Slack about the person in their workspace", async () => {
    const slack = slackWith({ user: { id: "U1", deleted: false } });
    expect(await hasLeft({ userId: "U1", teamId: "T1" }, slack.lookup)).toBe(false);
    expect(slack.calls).toEqual([{ operation: "users.info", body: { user: "U1" }, teamId: "T1" }]);
  });

  it("counts a deactivated person, or one Slack can't find, as gone", async () => {
    expect(await hasLeft({ userId: "U1" }, slackWith({ user: { id: "U1", deleted: true } }).lookup)).toBe(
      true,
    );
    const missing = slackWith(new SlackApiError("users.info", "user_not_found"));
    expect(await hasLeft({ userId: "U1" }, missing.lookup)).toBe(true);
  });

  it("throws when Slack can't say, so an outage isn't read as a departure", async () => {
    const limited = slackWith(new SlackApiError("users.info", "ratelimited"));
    await expect(hasLeft({ userId: "U1" }, limited.lookup)).rejects.toThrow(/ratelimited/);
    const down = slackWith(new TypeError("fetch failed"));
    await expect(hasLeft({ userId: "U1" }, down.lookup)).rejects.toThrow(/fetch failed/);
  });
});

describe("reportAuth", () => {
  const app = { principalType: "runtime" } as const;

  it("runs as the asker while they are in the workspace", async () => {
    const auth = await reportAuth(asker, app, "msg_1", slackWith({ user: { deleted: false } }).lookup);
    expect(auth).toEqual({
      authenticator: "slack-webhook",
      principalType: "user",
      principalId: "slack:T1:U1",
      issuer: "slack:T1",
      attributes: { user_id: "U1" },
    });
  });

  it("runs as the app once the asker has left, or when there was none", async () => {
    expect(await reportAuth(asker, app, "msg_1", slackWith({ user: { deleted: true } }).lookup)).toBe(app);
    const unused = slackWith({});
    expect(await reportAuth(undefined, app, "msg_1", unused.lookup)).toBe(app);
    expect(unused.calls).toEqual([]);
  });

  it("asks Slack nothing about an asker who isn't a Slack person", async () => {
    const slack = slackWith({});
    const local = { ...asker, authenticator: "local", principalId: "dev" };
    expect(await reportAuth(local, app, "msg_1", slack.lookup)).toMatchObject({ principalId: "dev" });
    expect(slack.calls).toEqual([]);
  });

  it("fails the delivery when Slack can't say, so the sweep tries it again", async () => {
    const down = slackWith(new SlackApiError("users.info", "service_unavailable"));
    await expect(reportAuth(asker, app, "msg_1", down.lookup)).rejects.toThrow(/service_unavailable/);
  });
});
