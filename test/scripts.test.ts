import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentServiceUnit,
  boardServiceUnit,
  buildInstallCommand,
  formatSystemdEnv,
  githubRepo,
  parseEnvFile,
  parseRing0DeployArgs,
  resolveTargetVlan,
  workerCodeUrl,
} from "../scripts/deploy-ring0.ts";
import { loadRing0Key, readEnvFile } from "../scripts/env-file.ts";

describe("readEnvFile", () => {
  it("reads a dotenv file without running it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kiln-env-"));
    await writeFile(join(dir, ".env"), '# comment\nA=1\nB="two words"\nEMPTY=\n  C = three \n');
    expect(readEnvFile(join(dir, ".env"))).toEqual({ A: "1", B: "two words", C: "three" });
    expect(readEnvFile(join(dir, "missing"))).toEqual({});
    await rm(dir, { recursive: true });
  });

  it("takes the ring0 key from the environment before any file, trimmed", () => {
    expect(loadRing0Key({ RING0_API_KEY: " ring0_from_env \n" })).toBe("ring0_from_env");
  });
});

describe("deploy", () => {
  it("finds the GitHub repo in https and ssh remotes", () => {
    expect(githubRepo("https://github.com/acme/kiln.git")).toBe("acme/kiln");
    expect(githubRepo("git@github.com:acme/kiln.git\n")).toBe("acme/kiln");
    expect(githubRepo("https://github.com/acme/kiln")).toBe("acme/kiln");
    expect(githubRepo("https://gitea.example/acme/kiln.git")).toBeNull();
  });

  it("pins machines to a commit's tarball", () => {
    expect(workerCodeUrl("acme/kiln", "abc123")).toBe("https://codeload.github.com/acme/kiln/tar.gz/abc123");
  });
});

describe("deploy-ring0", () => {
  it("parses flags with defaults and validates size and idle hibernate seconds", () => {
    expect(parseRing0DeployArgs([], {})).toMatchObject({
      name: "kiln-host",
      vlan: "kiln",
      vlanExplicit: false,
      size: "small",
      idleHibernateSecs: 180,
      tailscaleAllow: [],
      status: false,
      build: true,
    });
    expect(
      parseRing0DeployArgs(
        [
          "--",
          "--name",
          "my-host",
          "--vlan",
          "ops",
          "--size",
          "default",
          "--idle-hibernate-secs",
          "300",
          "--tailscale-allow",
          "100.64.0.1/32",
          "--tailscale-allow",
          "100.64.0.2/32",
          "--public-url",
          "https://kiln.example.com/",
          "--no-build",
        ],
        {},
      ),
    ).toMatchObject({
      name: "my-host",
      vlan: "ops",
      vlanExplicit: true,
      size: "default",
      idleHibernateSecs: 300,
      publicUrl: "https://kiln.example.com",
      tailscaleAllow: ["100.64.0.1/32", "100.64.0.2/32"],
      build: false,
    });
    expect(() => parseRing0DeployArgs(["--size", "huge"], {})).toThrow(/Invalid --size/);
    expect(() => parseRing0DeployArgs(["--idle-hibernate-secs=-5"], {})).toThrow(/non-negative integer/);
  });

  it("preserves an existing host VLAN when --vlan is omitted and honors explicit overrides", () => {
    const implicit = parseRing0DeployArgs([], {});
    expect(resolveTargetVlan(implicit, { vlan_slug: "kiln-net" })).toBe("kiln-net");
    expect(resolveTargetVlan(implicit, { vlan_slug: null })).toBe("kiln");
    expect(resolveTargetVlan(implicit, undefined)).toBe("kiln");

    const fromFlag = parseRing0DeployArgs(["--vlan", "custom-vlan"], {});
    expect(resolveTargetVlan(fromFlag, { vlan_slug: "kiln-net" })).toBe("custom-vlan");

    const fromEnv = parseRing0DeployArgs([], { KILN_WORKER_VLAN: "env-vlan" });
    expect(resolveTargetVlan(fromEnv, { vlan_slug: "kiln-net" })).toBe("env-vlan");
  });

  it("preserves .output on --no-build and verifies index.mjs when starting the agent", () => {
    const noBuildAgent = buildInstallCommand({
      codeUrl: "https://codeload.github.com/acme/kiln/tar.gz/abc123",
      build: false,
      readyToStartAgent: true,
      agentLifecycle: ["systemctl restart kiln-agent.service"],
    });
    expect(noBuildAgent).toContain(
      "systemctl stop kiln-agent.service kiln-board.service 2>/dev/null || true",
    );
    expect(noBuildAgent).toContain("mv /opt/kiln/.output /tmp/kiln-output-preserve");
    expect(noBuildAgent).toContain("mv /tmp/kiln-output-preserve /opt/kiln/.output");
    expect(noBuildAgent).toContain("test -f /opt/kiln/.output/server/index.mjs");
    expect(noBuildAgent).not.toContain('"eve", "build"');

    const fullBuild = buildInstallCommand({
      codeUrl: "https://codeload.github.com/acme/kiln/tar.gz/abc123",
      build: true,
      readyToStartAgent: true,
      agentLifecycle: ["systemctl restart kiln-agent.service"],
    });
    expect(fullBuild).toContain('"eve", "build"');
    expect(fullBuild).not.toContain("mv /opt/kiln/.output /tmp/kiln-output-preserve");
  });

  it("parses and formats systemd env files and emits board + agent unit files", () => {
    expect(parseEnvFile("# comment\nA=\"hello world\"\nB='single'\nC=plain\n")).toEqual({
      A: "hello world",
      B: "single",
      C: "plain",
    });
    expect(formatSystemdEnv({ B: 'x"y\\z', A: "1\n2" })).toBe('A="1\\n2"\nB="x\\"y\\\\z"\n');
    expect(parseEnvFile(formatSystemdEnv({ B: 'x"y\\z', A: "1\n2", JSON: '{"a":1}' }))).toEqual({
      A: "1\n2",
      B: 'x"y\\z',
      JSON: '{"a":1}',
    });
    expect(boardServiceUnit()).toContain("ExecStart=/usr/bin/env node /opt/kiln/scripts/board-server.ts");
    expect(agentServiceUnit()).toContain("Wants=kiln-board.service");
    expect(agentServiceUnit()).toContain("ExecStart=/usr/bin/env node /opt/kiln/.output/server/index.mjs");
  });
});
