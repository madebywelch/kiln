/**
 * An in-memory ring0 API for tests, as fetch: microVMs and environments, behaving as ring0 does where kiln
 * depends on it. A create makes a new microVM every time, whatever its name. A wake starts a hibernated or
 * stopped microVM and counts one more generation, and changes nothing on a running one. An environment's values never
 * come back for a name that looks like a secret's, and a write keeps a stored value only when it sends
 * REDACTED for its name.
 */

import { RING0_REDACTED, type Ring0NetworkPolicy, type Ring0SandboxState } from "../../lib/ring0.ts";

export interface FakeMachine {
  id: string;
  name: string;
  state: Ring0SandboxState;
  created_at: string;
  size: string;
  /** Custom ring0 template slug passed on create, if any. */
  template?: string;
  /** Ring0 private VLAN slug or ID passed on create, if any. */
  vlan?: string;
  /** The environment it was created in, whose variables it keeps for life; undefined for none. */
  environment: string | undefined;
  /** The environment's variables as they were when it was created. */
  env: Record<string, string>;
  idle_hibernate_secs: number;
  hard_ttl_secs: number;
  network_policy: Ring0NetworkPolicy | undefined;
  files: { path: string; content: string; mode: number | undefined }[];
  /** Commands run on it, in order. */
  commands: string[];
  /** Folders made by `mkdir`, which kiln uses as once-per-start markers. A wake from stopped boots from disk and empties /run. */
  folders: Set<string>;
  /** Its worker log, which a `tail` of the log answers with. */
  log?: string;
  /** The command a failed start script left in its setup-failed file. */
  setupFailed?: string;
  /** Whether the worker claimed its job on this machine and then exited without settling. */
  workerDied?: boolean;
  /** Times its start script was launched. */
  starts: number;
  wakes: number;
}

const SECRET_NAME = /SECRET|TOKEN|PASSWORD|API_KEY|CREDENTIAL|AUTH|DATABASE_URL|_KEY$/;

export class FakeRing0 {
  machines: FakeMachine[] = [];
  /** Each environment's stored variables, by environment name. */
  readonly environments = new Map<string, Record<string, string>>();
  readonly requests: { method: string; path: string; body?: unknown }[] = [];
  /** Machines ring0 can no longer wake. */
  readonly expired = new Set<string>();
  /** Machines still listed as they were whose every action answers `404 node_not_found`. */
  readonly lost = new Set<string>();
  /** Machines whose saved memory is gone: a wake boots them from disk, counted from generation 1 again. */
  readonly bootsFromDisk = new Set<string>();
  /** Machines with no systemd-run: the command that starts the worker exits 127 there. */
  readonly noSystemd = new Set<string>();
  /** Template slugs whose createSandbox calls answer `404 not_found`. */
  readonly missingTemplates = new Set<string>();
  /** What the next create is refused with, once: ring0's status and error code. */
  refuseCreate: { status: number; error: string } | undefined;
  /** What the next wake is refused with, once. */
  refuseWake: { status: number; error: string } | undefined;
  /** Other microVMs on the account, which are none of kiln's job machines. */
  others: { id: string; name?: string; state: Ring0SandboxState; created_at: string }[] = [];
  #next = 0;
  now = () => new Date().toISOString();

  /** A machine by ID; throws when there is none, so a test reads as what it expects. */
  machine(id: string | undefined): FakeMachine {
    const found = this.machines.find((m) => m.id === id);
    if (!found) throw new Error(`no fake machine ${id}`);
    return found;
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.requests.push({ method, path, ...(body === undefined ? {} : { body }) });
    const ok = (data: unknown, status = 200) => Response.json(data, { status });
    const fail = (status: number, error: string, message = error) =>
      Response.json({ error, message }, { status });
    const notRunning = (m: FakeMachine, what: string) =>
      fail(409, "failed_precondition", `${what} '${m.id}' in state ${m.state}`);
    /** The folders in memory (under /run), which a boot from disk empties, or the rest. */
    const inMemory = (folders: Set<string>, kept: boolean) =>
      [...folders].filter((folder) => folder.startsWith("/run/") === kept);
    const record = (m: FakeMachine) => ({
      id: m.id,
      name: m.name,
      size: m.size,
      region: "test",
      state: m.state,
      nested_kvm: false,
      generation: 1 + m.wakes,
      node_id: "node-1",
      ssh_command: "",
      preview_base_url: "",
      idle_hibernate_secs: m.idle_hibernate_secs,
      hard_ttl_secs: m.hard_ttl_secs,
      last_state_change_unix: 0,
      created_at: m.created_at,
    });

    if (method === "GET" && path === "/sandboxes") return ok([...this.others, ...this.machines.map(record)]);
    if (method === "POST" && path === "/sandboxes") {
      if (this.refuseCreate) {
        const { status, error } = this.refuseCreate;
        this.refuseCreate = undefined;
        return fail(status, error);
      }
      if (body.template !== undefined && this.missingTemplates.has(body.template))
        return fail(404, "not_found", `template '${body.template}' not found`);
      if (body.environment !== undefined && !this.environments.has(body.environment))
        return fail(404, "not_found", `environment '${body.environment}' not found`);
      const machine: FakeMachine = {
        id: `sbx-${++this.#next}`,
        name: body.name,
        state: "running",
        created_at: this.now(),
        size: body.size,
        template: body.template,
        vlan: body.vlan,
        environment: body.environment,
        env: { ...(this.environments.get(body.environment) ?? {}) },
        idle_hibernate_secs: body.idle_hibernate_secs,
        hard_ttl_secs: body.hard_ttl_secs,
        network_policy: body.network_policy,
        files: [],
        commands: [],
        folders: new Set(),
        starts: 0,
        wakes: 0,
      };
      this.machines.push(machine);
      return ok(record(machine), 201);
    }

    const action = /^\/sandboxes\/([^/]+)\/(hibernate|wake|files|commands)$/.exec(path);
    if (action) {
      const machine = this.machines.find((m) => m.id === action[1]);
      if (!machine) return fail(404, "not_found");
      if (this.lost.has(machine.id)) return fail(404, "node_not_found", `sandbox '${machine.id}' not found`);
      switch (action[2]) {
        case "hibernate":
          if (machine.state !== "running") return notRunning(machine, "cannot hibernate sandbox");
          machine.state = "hibernated";
          return ok({ sandbox: record(machine), snapshot_id: "snap-1", snapshot_ms: 1 });
        case "wake":
          if (this.refuseWake) {
            const { status, error } = this.refuseWake;
            this.refuseWake = undefined;
            return fail(status, error);
          }
          if (this.expired.has(machine.id)) return fail(410, "gone", "snapshot is gone");
          if (machine.state === "error" || machine.state === "creating")
            return notRunning(machine, "cannot wake sandbox");
          if (machine.state === "stopped" || this.bootsFromDisk.has(machine.id))
            machine.folders = new Set(inMemory(machine.folders, false));
          if (machine.state !== "running")
            machine.wakes = this.bootsFromDisk.has(machine.id) ? 0 : machine.wakes + 1;
          machine.state = "running";
          return ok({ sandbox: record(machine), wake_ms: 1, generation: 1 + machine.wakes });
        case "files":
          if (machine.state !== "running") return notRunning(machine, "cannot write to sandbox");
          machine.files.push({ path: body.path, content: body.content, mode: body.mode });
          return ok({ path: body.path, bytes_written: String(body.content).length });
        case "commands": {
          if (machine.state !== "running") return notRunning(machine, "sandbox is not running");
          const cmd = String(body.cmd);
          machine.commands.push(cmd);
          const out = (stdout: string, exit_code = 0) =>
            ok({ exit_code, stdout, stderr: "", duration_ms: 1, truncated: false });
          const marker = /elif mkdir (\S+started-\S+)/.exec(cmd)?.[1];
          if (marker) {
            if (machine.setupFailed) return out(`failed: ${machine.setupFailed}`);
            if (machine.workerDied) return out("died\n");
            const fresh = !machine.folders.has(marker);
            machine.folders.add(marker);
            return out(fresh ? "start\n" : "started\n");
          }
          const released = /^rmdir (\S+)/.exec(cmd)?.[1];
          if (released) {
            machine.folders.delete(released);
            return out("");
          }
          if (/; nohup setsid systemd-run --scope \S.* bash \S+start\.sh/.test(cmd)) {
            if (this.noSystemd.has(machine.id)) return out("", 127);
            machine.starts++;
            return out("");
          }
          if (/^tail .*worker\.log/.test(cmd)) return out(machine.log ?? "");
          return out("");
        }
      }
    }

    const machinePath = /^\/sandboxes\/([^/]+)$/.exec(path);
    if (machinePath) {
      const machine = this.machines.find((m) => m.id === machinePath[1]);
      if (!machine) return fail(404, "not_found");
      if (method === "DELETE") {
        this.machines = this.machines.filter((m) => m !== machine);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") {
        if (typeof body.hard_ttl_secs === "number") machine.hard_ttl_secs = body.hard_ttl_secs;
        return ok(record(machine));
      }
      if (method === "GET") return ok(record(machine));
    }

    const environmentPath = /^\/environments\/([^/]+)$/.exec(path);
    if (environmentPath) {
      const name = decodeURIComponent(environmentPath[1] ?? "");
      const stored = this.environments.get(name);
      const view = (vars: Record<string, string>) => ({
        name,
        repos: [],
        env_vars: Object.fromEntries(
          Object.entries(vars).map(([key, value]) => [key, SECRET_NAME.test(key) ? RING0_REDACTED : value]),
        ),
        secret_files: [],
        setup_script: "",
        safe_for_third_parties: false,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: this.now(),
      });
      if (method === "GET") return stored ? ok(view(stored)) : fail(404, "not_found");
      if (method === "PUT") {
        const next: Record<string, string> = {};
        for (const [key, value] of Object.entries(body.env_vars as Record<string, string>)) {
          if (value !== RING0_REDACTED) next[key] = value;
          else if (stored?.[key] !== undefined) next[key] = stored[key];
          else return fail(400, "bad_request", `no stored value for ${key}`);
        }
        this.environments.set(name, next);
        return ok(view(next));
      }
      if (method === "DELETE") {
        this.environments.delete(name);
        return new Response(null, { status: 204 });
      }
    }
    return fail(404, "no_route");
  };
}
