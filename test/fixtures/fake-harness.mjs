#!/usr/bin/env node
/**
 * Stands in for `claude -p`, `pi --print`, and `opencode run` in worker tests. FAKE_MODE picks
 * what it does; FAKE_RECORD names a file where it writes its argv and stdin.
 */

import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const isPi = args[0] === "--print";
const isOpencode = args[0] === "run";
const cwd = isOpencode ? args[args.indexOf("--dir") + 1] : process.cwd();
const piDir = process.env.PI_CODING_AGENT_DIR ?? "";
/** Pi keeps a session under the ID it is given and continues one that exists, as `--session-id` does. */
const piSession = isPi ? join(piDir, "sessions", `${args[args.indexOf("--session-id") + 1]}.jsonl`) : "";
const resumed = isPi ? existsSync(piSession) : args.includes("--resume");
if (isPi) {
  mkdirSync(join(piDir, "sessions"), { recursive: true });
  appendFileSync(piSession, "{}\n");
}
const stdin = isOpencode ? args.at(-1) : readFileSync(0, "utf8");
let head = null;
try {
  head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
} catch {}
const mode = process.env.FAKE_MODE ?? "change";
const seen = {
  GH_TOKEN: process.env.GH_TOKEN ?? null,
  BOARD_TOKEN: process.env.BOARD_TOKEN ?? null,
  CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
  ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
  INFERENCE_API_KEY: process.env.INFERENCE_API_KEY ?? null,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR ?? null,
  PI_OFFLINE: process.env.PI_OFFLINE ?? null,
};
/** The MCP settings file the CLI was pointed at, as it read it: its path, text, and permission bits. */
const mcpPath = isPi
  ? !args.includes("--no-mcp") && join(piDir, "mcp.json")
  : isOpencode
    ? process.env.OPENCODE_CONFIG
    : args.includes("--mcp-config") && args[args.indexOf("--mcp-config") + 1];
const mcp = mcpPath
  ? { path: mcpPath, text: readFileSync(mcpPath, "utf8"), mode: statSync(mcpPath).mode & 0o777 }
  : null;
/** Pi's endpoint settings, as it read them. */
const models = isPi ? readFileSync(join(piDir, "models.json"), "utf8") : null;
if (process.env.FAKE_RECORD) {
  writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ args, stdin, cwd, head, env: seen, mcp, models }));
  appendFileSync(
    `${process.env.FAKE_RECORD}.runs`,
    `${JSON.stringify({ args, token: seen.CLAUDE_CODE_OAUTH_TOKEN })}\n`,
  );
}

const line = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const SESSION = "ses-claude-1";
if (!isPi && !isOpencode) line({ type: "system", subtype: "init", session_id: SESSION });

function finish(report) {
  if (isOpencode) {
    const event = (messageID, text) =>
      `${JSON.stringify({ type: "text", sessionID: "ses_1", part: { type: "text", messageID, text } })}\n`;
    const [first, ...rest] = report.split(" ");
    process.stdout.write(event("msg_1", "Looking around."));
    process.stdout.write(event("msg_2", `${first} `));
    process.stdout.write(event("msg_2", rest.join(" ")));
    process.stdout.write(`${JSON.stringify({ type: "step_finish", part: { reason: "stop" } })}\n`);
  } else if (isPi) {
    process.stdout.write(`${report}\n`);
  } else {
    line({ type: "result", is_error: false, result: report, session_id: SESSION });
  }
  process.exit(0);
}

switch (mode) {
  case "change":
    writeFileSync(join(cwd, "theme.css"), "body { background: snow; }\n");
    finish("Added snow to the landing page.\n\nVerified with the unit tests.");
    break;
  case "revyl-sessions":
    writeFileSync(join(cwd, "theme.css"), "body { background: snow; }\n");
    mkdirSync(join(cwd, ".revyl"), { recursive: true });
    writeFileSync(join(cwd, ".revyl", "device-sessions.json"), '{"active":[]}\n');
    writeFileSync(join(cwd, ".revyl", "device-sessions.lock"), "1234\n");
    writeFileSync(join(cwd, ".revyl", "config.yaml"), "app: web\n");
    finish("Added snow and Revyl config.");
    break;
  case "project-repo-kiln": {
    const repos = readdirSync(cwd)
      .filter((name) => existsSync(join(cwd, name, ".git")))
      .sort();
    const target = repos.at(-1);
    writeFileSync(join(cwd, target, "theme.css"), "body { background: snow; }\n");
    mkdirSync(join(cwd, target, ".kiln", "artifacts"), { recursive: true });
    writeFileSync(join(cwd, target, ".kiln", "pr.md"), `Repo-local PR description for ${target}.\n`);
    writeFileSync(join(cwd, target, ".kiln", "artifacts", "demo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    finish("Changed web and wrote .kiln/artifacts/demo.png.");
    break;
  }
  case "pr-file":
    writeFileSync(join(cwd, "theme.css"), "body { background: snow; }\n");
    mkdirSync(join(cwd, ".kiln"), { recursive: true });
    writeFileSync(
      join(cwd, ".kiln", "pr.md"),
      "## Snow on the landing page\n\nAdds a snow layer. Verified with the unit tests.\n",
    );
    finish("Added snow. Screenshots are in .kiln/artifacts/.");
    break;
  case "commit":
    writeFileSync(join(cwd, "theme.css"), "body { background: snow; }\n");
    execFileSync("git", ["add", "-A"], { cwd });
    execFileSync("git", ["commit", "-q", "-m", "Add snow"], { cwd });
    finish("Committed the snow.");
    break;
  case "artifact":
    writeFileSync(join(cwd, "theme.css"), "body { background: snow; }\n");
    mkdirSync(join(cwd, ".kiln", "artifacts"), { recursive: true });
    writeFileSync(join(cwd, ".kiln", "artifacts", "home.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    finish("Added snow. Screenshot attached.");
    break;
  case "nested-artifacts":
    mkdirSync(join(cwd, ".kiln", "artifacts", "trial"), { recursive: true });
    writeFileSync(join(cwd, ".kiln", "artifacts", "trial", "report.md"), "# Trial\n");
    writeFileSync(join(cwd, ".kiln", "artifacts", "trial", "data.tar.gz"), Buffer.from([0x1f, 0x8b]));
    finish("Ran the trial. Results are in .kiln/artifacts/trial/.");
    break;
  case "place-input": {
    const name = readdirSync(join(cwd, ".kiln", "inputs"))[0];
    mkdirSync(join(cwd, "public"), { recursive: true });
    copyFileSync(join(cwd, ".kiln", "inputs", name), join(cwd, "public", name));
    finish(`Put ${name} in public/.`);
    break;
  }
  case "project":
  case "project-one": {
    const repos = readdirSync(cwd)
      .filter((name) => existsSync(join(cwd, name, ".git")))
      .sort();
    for (const name of mode === "project" ? repos : repos.slice(-1)) {
      writeFileSync(join(cwd, name, "theme.css"), "body { background: snow; }\n");
    }
    mkdirSync(join(cwd, ".kiln"), { recursive: true });
    writeFileSync(join(cwd, ".kiln", "pr.md"), "Snow across the shop.\n");
    writeFileSync(join(cwd, ".kiln", `pr-${repos[0]}.md`), `Snow in ${repos[0]}.\n`);
    finish(`Changed ${mode === "project" ? repos.join(" and ") : repos.at(-1)}.`);
    break;
  }
  case "nothing":
    finish("Nothing needed changing.");
    break;
  case "long-report":
    finish(`Findings.\n\n${"A finding worth reading. ".repeat(600)}\n\nThe proposal is at the end.`);
    break;
  case "print-secret":
    mkdirSync(join(cwd, ".kiln", "artifacts"), { recursive: true });
    writeFileSync(join(cwd, ".kiln", "artifacts", "notes.txt"), `url was ${process.env.DB_URL}\n`);
    finish(`Could not parse ${process.env.DB_URL}.`);
    break;
  case "commit-secret":
    writeFileSync(join(cwd, "config.env"), `DATABASE_URL=${process.env.DB_URL}\n`);
    execFileSync("git", ["add", "-A"], { cwd });
    execFileSync("git", ["commit", "-q", "-m", "Add config"], { cwd });
    finish("Added the config.");
    break;
  case "long-report-many-files":
    mkdirSync(join(cwd, ".kiln", "artifacts"), { recursive: true });
    for (let index = 0; index < 10; index++)
      writeFileSync(join(cwd, ".kiln", "artifacts", `x${String(index).padStart(2, "0")}.txt`), "x");
    finish(`Findings.\n\n${"A finding worth reading. ".repeat(600)}`);
    break;
  case "question":
    writeFileSync(join(cwd, "draft.css"), "/* half done */\n");
    finish("QUESTION: Which colors should the theme use?");
    break;
  case "question-then-change":
    if (!resumed) {
      writeFileSync(join(cwd, "draft.css"), "/* half done */\n");
      finish("QUESTION: Which colors should the theme use?");
    }
    writeFileSync(join(cwd, "theme.css"), "body { background: snow; }\n");
    finish("Added red and green snow.");
    break;
  case "secret":
    writeFileSync(join(cwd, "draft.css"), "/* half done */\n");
    finish("SECRET: STRIPE_API_KEY, DATABASE_URL: read the customer's payment history");
    break;
  case "claude-error":
    process.stdout.write(
      `${JSON.stringify({ type: "result", is_error: true, result: "usage limit reached" })}\n`,
    );
    process.exit(0);
    break;
  case "noisy-fail": {
    for (let i = 0; i < 500; i++)
      process.stderr.write(`unknown format "uint32" ignored in schema at path "#/x/${i}"\n`);
    const rejected = {
      type: "error",
      error: {
        message:
          "Invalid JSON schema: regex lookaround is not supported. Found at $.properties.email.pattern.",
      },
    };
    const message = JSON.stringify({ name: "AI_TypeValidationError", value: rejected });
    line({ type: "error", error: { name: "UnknownError", data: { message } } });
    process.exit(1);
    break;
  }
  case "rate-limited":
    writeFileSync(join(cwd, "draft.css"), "/* half done */\n");
    line({
      type: "result",
      is_error: true,
      api_error_status: 429,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down via provider claude (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (reset after 1h32m14s)",
      session_id: SESSION,
    });
    process.exit(1);
    break;
  case "pi-error":
    process.stderr.write(
      "Warning: No project session found with id 'x'; creating a new session with that id.\n",
    );
    process.stderr.write(
      'OpenAI API error (400): {"code":"model_not_found","message":"unknown provider for model gpt-9"}\n',
    );
    process.exit(1);
    break;
  case "fail":
    process.stderr.write("working...\nboom: rate limited\n");
    process.exit(3);
    break;
  case "steerable":
    if (!resumed) {
      writeFileSync(join(cwd, "draft.css"), "/* first pass */\n");
      setTimeout(() => finish("First pass done."), Number(process.env.FAKE_PASS_MS ?? 60_000));
      break;
    }
    writeFileSync(join(cwd, "theme.css"), "body { background: snow; }\n");
    finish(
      `Followed: ${stdin
        .split("\n")
        .filter((line) => line.startsWith("- "))
        .join(" ")}`,
    );
    break;
  case "hang":
    setTimeout(() => finish("too late"), 60_000);
    break;
  default:
    process.stderr.write(`unknown FAKE_MODE ${mode}\n`);
    process.exit(64);
}
