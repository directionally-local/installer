import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INVITE_COMMAND_TIMEOUT_MS, INVITE_TIMEOUT_MS, INVITE_USAGE, inviteCommand, inviteWanted, offerInvite, type InviteOffer } from "./invite.js";
import type { DlKey } from "./dl-key.js";
import type { UsageDeps } from "./usage.js";

/**
 * ENG-479: the invite line after a clean interactive session. Print mode and CI get nothing; the
 * ask is best effort (a rejection or a 500 prints nothing and never throws).
 */

const LINE = "invite a friend: https://dl.new/r/me. you both get 100M tokens.";

function offer(overrides: Partial<InviteOffer> = {}): InviteOffer {
  return {
    origin: "https://api.example",
    key: "dl_sk_test",
    io: { err: () => {} },
    env: {},
    args: [],
    terminal: true,
    exitCode: 0,
    ...overrides,
  };
}

describe("inviteWanted", () => {
  it("is true for a clean interactive run", () => {
    assert.equal(inviteWanted({ terminal: true, exitCode: 0 }), true);
    assert.equal(inviteWanted({ terminal: true, exitCode: 0, args: ["--model", "x"], env: {} }), true);
  });

  it("is false for a failed exit, no terminal, CI, or print mode", () => {
    assert.equal(inviteWanted({ terminal: true, exitCode: 1 }), false);
    assert.equal(inviteWanted({ terminal: false, exitCode: 0 }), false);
    assert.equal(inviteWanted({ terminal: true, exitCode: 0, env: { CI: "1" } }), false);
    assert.equal(inviteWanted({ terminal: true, exitCode: 0, args: ["-p"] }), false);
    assert.equal(inviteWanted({ terminal: true, exitCode: 0, args: ["--print"] }), false);
  });
});

describe("offerInvite", () => {
  it("prints the line once to stderr and returns it when the service says show", async () => {
    const printed: string[] = [];
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const line = await offerInvite(offer({
      io: { err: (text) => printed.push(text) },
      fetch: async (url, init) => {
        calls.push({ url, init });
        return Response.json({ show: true, line: LINE, link: "https://dl.new/r/me" });
      },
    }));
    assert.equal(line, LINE);
    assert.deepEqual(printed, ["  " + LINE + "\n"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example/v1/invite/shown");
    assert.equal(calls[0]!.init.method, "POST");
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer dl_sk_test");
    assert.equal(calls[0]!.init.redirect, "error");
    assert.ok(calls[0]!.init.signal instanceof AbortSignal);
    assert.equal(INVITE_TIMEOUT_MS, 3_000);
  });

  it("prints nothing when the service says show:false", async () => {
    const printed: string[] = [];
    const line = await offerInvite(offer({
      io: { err: (text) => printed.push(text) },
      fetch: async () => Response.json({ show: false }),
    }));
    assert.equal(line, undefined);
    assert.deepEqual(printed, []);
  });

  it("prints nothing and does not throw when the fetch rejects or answers 500", async () => {
    const printed: string[] = [];
    const rejected = await offerInvite(offer({
      io: { err: (text) => printed.push(text) },
      fetch: async () => {
        throw new Error("offline");
      },
    }));
    assert.equal(rejected, undefined);
    const failed = await offerInvite(offer({
      io: { err: (text) => printed.push(text) },
      fetch: async () => new Response("nope", { status: 500 }),
    }));
    assert.equal(failed, undefined);
    assert.deepEqual(printed, []);
  });

  it("asks nothing at all when the run isn't eligible", async () => {
    let called = false;
    const line = await offerInvite(offer({
      exitCode: 1,
      fetch: async () => {
        called = true;
        return Response.json({ show: true, line: LINE });
      },
    }));
    assert.equal(line, undefined);
    assert.equal(called, false);
  });
});

const INVITE_KEY: DlKey = { key: "dl_sk_test", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "2026-12-04T00:00:00.000Z" };
const LINK = "https://dl.new/r/me";

function runInvite(args: string[], deps: Partial<UsageDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
  return inviteCommand(args, io, { env: { NO_COLOR: "1", XDG_CONFIG_HOME: "/nonexistent-dl-invite-test" }, dlKey: async () => INVITE_KEY, ...deps } as UsageDeps).then((code) => ({ code, out: out.join(""), err: err.join("") }));
}

describe("dl invite (ENG-699)", () => {
  it("prints the link and the service's invite line, asking as surface cli-invite", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const result = await runInvite([], {
      fetch: async (url, init) => {
        calls.push({ url, init });
        return Response.json({ show: true, link: LINK, line: LINE });
      },
    });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /https:\/\/dl\.new\/r\/me/);
    assert.ok(result.out.includes(LINE), "the service's line is printed as sent");
    assert.ok(!result.out.includes("dl_sk_test"), "the key is never printed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.dl.new/v1/invite/shown");
    assert.equal(calls[0]!.init.method, "POST");
    assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), "Bearer dl_sk_test");
    assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { surface: "cli-invite" });
    assert.ok(calls[0]!.init.signal instanceof AbortSignal);
    assert.equal(INVITE_COMMAND_TIMEOUT_MS, 5_000);
  });

  it("--json prints {link, line} only", async () => {
    const result = await runInvite(["--json"], { fetch: async () => Response.json({ show: true, link: LINK, line: LINE, extra: "no" }) });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(JSON.parse(result.out), { link: LINK, line: LINE });
    assert.equal(result.err, "");
  });

  it("answers --help, and a bad argument is an error", async () => {
    const help = await runInvite(["--help"], { fetch: async () => Response.json({}) });
    assert.equal(help.code, 0);
    assert.equal(help.out, INVITE_USAGE);
    const bad = await runInvite(["nonsense"], { fetch: async () => Response.json({}) });
    assert.equal(bad.code, 2);
    assert.equal(bad.err, INVITE_USAGE);
  });

  it("not signed in: prints the sign-in guidance and exits 1 without calling the service", async () => {
    let called = false;
    const result = await runInvite([], { dlKey: async () => undefined, fetch: async () => { called = true; return Response.json({}); } });
    assert.equal(result.code, 1);
    assert.match(result.err, /Not signed in\. Run `dl login`/);
    assert.equal(called, false);
  });

  it("a refused key, a failed read or show:false each give a clean message and exit 1", async () => {
    const refused = await runInvite([], { fetch: async () => new Response("{}", { status: 401 }) });
    assert.equal(refused.code, 1);
    assert.match(refused.err, /dl key was not accepted/);

    const failed = await runInvite([], { fetch: async () => new Response("nope", { status: 500 }) });
    assert.equal(failed.code, 1);
    assert.match(failed.err, /HTTP 500/);

    const offline = await runInvite([], { fetch: async () => { throw new Error("offline"); } });
    assert.equal(offline.code, 1);
    assert.match(offline.err, /Could not reach dl\.new/);

    const none = await runInvite([], { fetch: async () => Response.json({ show: false }) });
    assert.equal(none.code, 1);
    assert.match(none.err, /No invite link is available/);
    assert.equal(none.out, "");
  });
});
