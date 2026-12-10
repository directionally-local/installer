import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INVITE_TIMEOUT_MS, inviteWanted, offerInvite, type InviteOffer } from "./invite.js";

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
