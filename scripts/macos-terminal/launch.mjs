// dl's real `dl claude` launch path (launchHarness) from a built dist, with the service faked
// and `claude` replaced by the program given: node launch.mjs <dist> <agent>
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [dist, agent] = process.argv.slice(2);
const { claudeCommand } = await import(pathToFileURL(resolve(dist, "laptop/claude.js")).href);
const { fstatSync, statSync } = await import("node:fs");
process.stderr.write(`dl stdin rdev=${fstatSync(0).rdev} /dev/tty rdev=${statSync("/dev/tty").rdev}\n`);
const origin = "http://127.0.0.1:9";
const fetch = async (url) => {
  if (url.endsWith("/v1/harness-keys")) return Response.json({ id: "abcdefabcdef", key: "dlh_test", harness: "claude-code", expiresAt: "x", ttlSeconds: 900 }, { status: 201 });
  if (url.endsWith("/v1/events")) return Response.json({ accepted: 1 }, { status: 202 });
  return Response.json({ data: [] });
};
const home = mkdtempSync(join(tmpdir(), "dl-home-"));
const code = await claudeCommand([], { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) }, {
  env: { ...process.env, HOME: home, ANTHROPIC_API_KEY: "" },
  cwd: home,
  findClaude: async () => agent,
  token: async () => ({ ok: true, origin, accessToken: "access-1" }),
  signIn: async () => { throw new Error("no sign-in expected"); },
  fetch,
  terminal: true,
  stdoutIsTerminal: true,
});
process.stderr.write(`agent exited ${code}\n`);
process.exit(code);
