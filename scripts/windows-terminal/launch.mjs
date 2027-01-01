// dl's real `dl claude` launch path (launchHarness) from a built dist on Windows, with the
// service faked and the agent replaced by scripts/windows-terminal/claude.cmd:
//   node launch.mjs <dist> <claude.cmd|--lookup>
//
// claude.cmd: find the .cmd on PATH and run it through cmd.exe (%ComSpec%), because Node cannot
//             spawn a .cmd directly without shell:true (the win32 fix isn't on main yet).
// --lookup:   let dl's own PATH lookup find claude.cmd and spawn it, exercising the win32 spawn
//             path under test (expected to fail until src/laptop spawns .cmd shims with a shell).
//
// Needs no network and no real API key: the service is mocked and the token is a fake constant.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [dist, target] = process.argv.slice(2);
if (!dist || !target) {
  process.stderr.write("usage: node launch.mjs <dist> <claude.cmd|--lookup>\n");
  process.exit(2);
}

const { claudeCommand } = await import(pathToFileURL(resolve(dist, "laptop/claude.js")).href);

const origin = "http://127.0.0.1:9";
// The service dl talks to, mocked: one harness key, session events, and empty everything else.
const fetch = async (url) => {
  if (url.endsWith("/v1/harness-keys")) return Response.json({ id: "abcdefabcdef", key: "dlh_test", harness: "claude-code", expiresAt: "x", ttlSeconds: 900 }, { status: 201 });
  if (url.endsWith("/v1/events")) return Response.json({ accepted: 1 }, { status: 202 });
  return Response.json({ data: [] });
};

// Everything dl and the agent write, so the checks can assert on it.
let output = "";
const io = {
  out: (text) => { process.stdout.write(text); output += text; },
  err: (text) => { process.stderr.write(text); output += text; },
};

const home = mkdtempSync(join(tmpdir(), "dl-home-"));
const deps = {
  env: { ...process.env, HOME: home, ANTHROPIC_API_KEY: "" },
  cwd: home,
  token: async () => ({ ok: true, origin, accessToken: "access-1" }),
  signIn: async () => { throw new Error("no sign-in expected"); },
  fetch,
  terminal: true,
  // stdout is piped, not a terminal, so dl diverts the agent's stdout to io.out — the agent's
  // output is what this check asserts on. terminal:true still exercises the terminal notices.
  stdoutIsTerminal: false,
};

let args;
if (target === "--lookup") {
  args = []; // No findClaude: dl's own PATH lookup must find claude.cmd.
} else {
  // Find the shim ourselves and have cmd.exe run it; Node can't spawn a .cmd without a shell.
  const shim = findOnPath(target);
  if (!shim) {
    process.stderr.write(`could not find ${target} on PATH\n`);
    process.exit(2);
  }
  deps.findClaude = async () => process.env.ComSpec;
  args = ["/c", shim];
}

const code = await claudeCommand(args, io, deps);
process.stderr.write(`agent exited ${code}\n`);

const checks = [
  "AGENT_OK",
  "DL_HARNESS=claude-code",
  // ENG-1090: the agent gets the per-run loopback proxy, never the harness key itself.
  "ANTHROPIC_BASE_URL=http://127.0.0.1:",
  "ANTHROPIC_AUTH_TOKEN=dlp_",
];
let failed = false;
for (const want of checks) {
  if (!output.includes(want)) {
    process.stderr.write(`missing from agent output: ${want}\n`);
    failed = true;
  }
}
if (output.includes("ANTHROPIC_AUTH_TOKEN=dlh_test")) {
  process.stderr.write("the harness key itself was passed to the agent\n");
  failed = true;
}
if (failed) {
  process.stderr.write(`--- agent output ---\n${output}`);
  process.exit(1);
}
process.stdout.write("all checks passed\n");
process.exit(0);

/** The first `name` on PATH, or undefined. */
function findOnPath(name) {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}
