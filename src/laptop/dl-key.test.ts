import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { agentRequest, browserSignIn, dlKeyOrSignIn, dlKeyPlan, keyUrls, maskKey, planName, readDlKey, reportAgentRequest, saveDlKey, type DlKey } from "./dl-key.js";

function capture() {
  let out = "";
  let err = "";
  return { out: (text: string) => { out += text; }, err: (text: string) => { err += text; }, text: () => out + err, stderr: () => err };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const KEY: DlKey = { key: "dl_sk_0123456789abcdef", keyId: "k1", accountId: "a1", plan: "starter", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "2026-11-26T00:00:00.000Z" };

describe("dl's own sign-in", () => {
  it("opens dl.new's cli-login in the browser, polls until it's approved, and keeps the key in dl's config (0600)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "directionallylocal", "dl-key.json");
    const calls: Array<{ url: string; body: any }> = [];
    const answers = [
      json(200, { loginId: "L".repeat(32), userCode: "WXYZ-2345", verificationUri: "https://dl.new/cli-login?code=WXYZ-2345", interval: 2, expiresIn: 600 }),
      json(428, { error: { code: "authorization_pending" } }),
      json(429, { error: { code: "slow_down" } }),
      json(200, { key: KEY.key, keyId: "k1", accountId: "a1", plan: null, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", login: "sina", email: "s@example.com" }),
    ];
    const opened: string[] = [];
    const slept: number[] = [];
    const io = capture();
    const key = await browserSignIn(io, {
      env: {}, path, deviceName: "mac", headless: false, image: null,
      fetch: async (url, init) => (calls.push({ url, body: JSON.parse(String(init.body)) }), answers.shift()!),
      open: (url) => (opened.push(url), true),
      sleep: async (ms) => void slept.push(ms),
      now: () => 0,
    });
    assert.equal(key?.key, KEY.key);
    assert.equal(key?.plan, null);
    assert.deepEqual(calls[0], { url: "https://api.dl.new/v1/cli-login/start", body: { tool: "dl", deviceName: "mac" } });
    assert.deepEqual(calls.slice(1).map((call) => [call.url, call.body.loginId.length]), Array(3).fill(["https://api.dl.new/v1/cli-login/poll", 32]));
    assert.deepEqual(opened, ["https://dl.new/cli-login?code=WXYZ-2345"]);
    assert.deepEqual(slept, [2000, 2000, 3000], "slow_down backs off");
    assert.match(io.text(), /dl gives your coding agent open models \(DeepSeek, Kimi\) on one flat plan\./);
    assert.match(io.text(), /WXYZ-2345/);
    assert.match(io.text(), /Opening dl\.new in your browser to sign in or sign up\./);
    assert.match(io.text(), /Waiting for you in the browser/);
    assert.match(io.text(), /✓ Welcome in, @sina\. Free plan\n/);
    assert.ok(!io.text().includes(KEY.key), "the key is never printed by the sign-in");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await readDlKey({}, path))?.key, KEY.key);
    assert.equal(JSON.parse(await readFile(path, "utf8")).version, 1);
  });

  it("sends the install id the install script saved with the sign-in start (ENG-889)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "directionallylocal", "dl-key.json");
    await mkdir(join(dir, "directionallylocal"), { recursive: true });
    await writeFile(join(dir, "directionallylocal", "install-id"), "0123456789abcdef0123456789abcdef\n");
    const calls: Array<{ url: string; body: any }> = [];
    const answers = [
      json(200, { loginId: "L".repeat(32), userCode: "WXYZ-2345", verificationUri: "https://dl.new/cli-login?code=WXYZ-2345", interval: 2, expiresIn: 600 }),
      json(200, { key: KEY.key, keyId: "k1", accountId: "a1", plan: null, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic" }),
    ];
    const io = capture();
    const key = await browserSignIn(io, {
      env: {}, path, deviceName: "mac", headless: false, image: null,
      fetch: async (url, init) => (calls.push({ url, body: JSON.parse(String(init.body)) }), answers.shift()!),
      open: () => true,
      sleep: async () => {},
      now: () => 0,
    });
    assert.equal(key?.key, KEY.key);
    assert.deepEqual(calls[0], { url: "https://api.dl.new/v1/cli-login/start", body: { tool: "dl", deviceName: "mac", installId: "0123456789abcdef0123456789abcdef" } });
  });

  it("sends the first-party visitor id from DL_VISITOR_ID or pending-source with the sign-in start (ENG-988)", async () => {
    const VID = "3f2b9c1e-7a4d-4e2a-9b6c-1d8f5a0c2e11";
    const run = async (env: Record<string, string>, pending: string) => {
      const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
      const path = join(dir, "directionallylocal", "dl-key.json");
      await mkdir(join(dir, "directionallylocal"), { recursive: true });
      await writeFile(join(dir, "directionallylocal", "pending-source"), pending);
      const calls: Array<{ url: string; body: any }> = [];
      const answers = [
        json(200, { loginId: "L".repeat(32), userCode: "WXYZ-2345", verificationUri: "https://dl.new/cli-login?code=WXYZ-2345", interval: 2, expiresIn: 600 }),
        json(200, { key: KEY.key, keyId: "k1", accountId: "a1", plan: null, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic" }),
      ];
      const io = capture();
      const key = await browserSignIn(io, {
        env: { XDG_CONFIG_HOME: dir, ...env }, path, deviceName: "mac", headless: false, image: null,
        fetch: async (url, init) => (calls.push({ url, body: JSON.parse(String(init.body)) }), answers.shift()!),
        open: () => true, sleep: async () => {}, now: () => 0,
      });
      assert.equal(key?.key, KEY.key);
      return calls[0]!;
    };
    // The env var wins and is kept in its exact case.
    const fromEnv = await run({ DL_VISITOR_ID: VID }, "");
    assert.deepEqual(fromEnv.body, { tool: "dl", deviceName: "mac", visitorId: VID });
    // The pending-source file the install script keeps (ENG-963/988).
    const fromFile = await run({}, `utm_source=blog\nvisitor_id=${VID}\n`);
    assert.deepEqual(fromFile.body, { tool: "dl", deviceName: "mac", visitorId: VID });
    // A malformed value is left out; telemetry off sends neither id.
    assert.deepEqual((await run({ DL_VISITOR_ID: "not valid!" }, "")).body, { tool: "dl", deviceName: "mac" });
    assert.deepEqual((await run({ DL_VISITOR_ID: VID, DL_NO_TELEMETRY: "1" }, "")).body, { tool: "dl", deviceName: "mac" });
  });

  it("does not send the saved install id when telemetry is off (DL_NO_TELEMETRY, DO_NOT_TRACK, CI)", async () => {
    for (const env of [{ DL_NO_TELEMETRY: "1" }, { DO_NOT_TRACK: "1" }, { CI: "true" }] as Array<Record<string, string>>) {
      const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
      const path = join(dir, "directionallylocal", "dl-key.json");
      await mkdir(join(dir, "directionallylocal"), { recursive: true });
      await writeFile(join(dir, "directionallylocal", "install-id"), "0123456789abcdef0123456789abcdef\n");
      const calls: Array<{ url: string; body: any }> = [];
      const answers = [
        json(200, { loginId: "L".repeat(32), userCode: "WXYZ-2345", verificationUri: "https://dl.new/cli-login?code=WXYZ-2345", interval: 2, expiresIn: 600 }),
        json(200, { key: KEY.key, keyId: "k1", accountId: "a1", plan: null, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic" }),
      ];
      const io = capture();
      const key = await browserSignIn(io, {
        env: { ...env }, path, deviceName: "mac", headless: false, image: null,
        fetch: async (url, init) => (calls.push({ url, body: JSON.parse(String(init.body)) }), answers.shift()!),
        open: () => true, sleep: async () => {}, now: () => 0,
      });
      assert.equal(key?.key, KEY.key);
      assert.deepEqual(calls[0], { url: "https://api.dl.new/v1/cli-login/start", body: { tool: "dl", deviceName: "mac" } }, JSON.stringify(env));
    }
  });

  it("says why when it's denied, expires or can't reach dl.new, and saves nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    const start = () => json(200, { loginId: "L".repeat(32), userCode: "AAAA-BBBB", verificationUri: "https://dl.new/cli-login?code=AAAA-BBBB", interval: 2, expiresIn: 600 });
    const run = async (poll: Response) => {
      const io = capture();
      const answers = [start(), poll];
      const key = await browserSignIn(io, { env: {}, path, headless: false, image: null, fetch: async () => answers.shift()!, open: () => false, sleep: async () => {}, now: () => 0 });
      return { key, io };
    };
    const denied = await run(json(403, { error: { code: "access_denied" } }));
    assert.equal(denied.key, undefined);
    assert.match(denied.io.stderr(), /denied in the browser/);
    assert.match(denied.io.text(), /Open this link in a browser to sign in or sign up:/, "the link when the browser didn't open");
    const expired = await run(json(410, { error: { code: "expired_token" } }));
    assert.match(expired.io.stderr(), /expired/);
    const offline = capture();
    assert.equal(await browserSignIn(offline, { env: {}, path, image: null, fetch: async () => { throw new Error("ENOTFOUND"); }, open: () => true }), undefined);
    assert.match(offline.stderr(), /Couldn't reach dl\.new to sign in \(ENOTFOUND\)/);
    assert.equal(await readDlKey({}, path), undefined);
  });

  it("on a headless box (SSH, or Linux with no display) never says the browser is opening: the code and the link instead", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const start = () => json(200, { loginId: "L".repeat(32), userCode: "HEAD-LESS", verificationUri: "https://dl.new/cli-login?code=HEAD-LESS", interval: 2, expiresIn: 600 });
    const approved = () => json(200, { key: KEY.key, plan: "starter", email: "sina.m@example.com" });
    for (const env of [{ SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22", DISPLAY: ":0" }, ...(process.platform === "linux" ? [{}] : [])]) {
      const io = capture();
      const opened: string[] = [];
      const answers = [start(), approved()];
      const key = await browserSignIn(io, { env, path: join(dir, "k.json"), image: null, fetch: async () => answers.shift()!, open: (url) => (opened.push(url), true), sleep: async () => {}, now: () => 0 });
      assert.equal(key?.key, KEY.key);
      assert.deepEqual(opened, [], "no browser launched");
      assert.doesNotMatch(io.text(), /Opening dl\.new/);
      assert.match(io.text(), /Open this link in a browser to sign in or sign up:\n {4}Code {3}HEAD-LESS[^\n]*\n {4}Link {3}https:\/\/dl\.new\/cli-login\?code=HEAD-LESS\n/);
      assert.doesNotMatch(io.text(), /if it didn't open/);
      // No GitHub login: the email's local part.
      assert.match(io.text(), /✓ Welcome in, @sina\.m\. Starter plan/);
    }
  });

  it("at a terminal: the rocking wait redraws in place and becomes the welcome; the mascot sits beside the intro when there's an image", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const answers = [
      json(200, { loginId: "L".repeat(32), userCode: "ROCK-CHAIR", verificationUri: "https://dl.new/cli-login?code=ROCK-CHAIR", interval: 1, expiresIn: 600 }),
      json(428, { error: { code: "authorization_pending" } }),
      json(200, { key: KEY.key, plan: null }),
    ];
    let out = "";
    const io = { out: (text: string) => { out += text; }, err: (text: string) => { out += text; }, color: true };
    const png = Buffer.from("not really a png");
    const key = await browserSignIn(io, {
      env: {}, path: join(dir, "k.json"), headless: false, image: { protocol: "kitty", png }, open: () => true,
      fetch: async () => answers.shift()!, sleep: () => new Promise((resolve) => setTimeout(resolve, 150)), now: () => 0,
    });
    assert.equal(key?.key, KEY.key);
    assert.ok(out.includes(`\x1b_Ga=T,f=100,c=7,r=3,C=1,q=2,m=0;${png.toString("base64")}\x1b\\`), "the mascot, drawn with Kitty's protocol");
    assert.match(out, /dl gives your coding agent open models/);
    const frames = [...out.matchAll(/\r\x1b\[2K {2}\S*([◜◠◝◞◡◟])\S* Waiting for you in the browser/g)].map((m) => m[1]);
    assert.ok(frames.length >= 2, "redrawn while waiting");
    assert.deepEqual(frames.slice(0, 2), ["◜", "◠"]);
    const plainOut = out.replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(plainOut, /\r\x1b\[2K {2}✓ Welcome in\. Free plan\n$/, "no login or email: no handle");
  });

  it("uses the saved key without signing in again, and signs in only in a terminal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    await saveDlKey(KEY, {}, path);
    const io = capture();
    assert.equal((await dlKeyOrSignIn(io, { env: {}, path, fetch: async () => { throw new Error("no network needed"); } }))?.key, KEY.key);
    assert.equal(await dlKeyOrSignIn(io, { env: {}, path: join(dir, "none.json"), interactive: false }), undefined);
  });

  it("with no dl key, takes one made from an older Autopilot free tier sign-in before any browser sign-in", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const migrated: DlKey = { ...KEY };
    const got = await dlKeyOrSignIn(capture(), { env: {}, terminal: true, path: join(dir, "none.json"), migrate: async () => migrated, fetch: async () => { throw new Error("no browser sign-in"); } });
    assert.equal(got?.key, KEY.key);
    // A saved key comes first: nothing is made.
    const path = join(dir, "dl-key.json");
    await saveDlKey(KEY, {}, path);
    assert.equal((await dlKeyOrSignIn(capture(), { env: {}, path, migrate: async () => assert.fail("made a key") }))?.key, KEY.key);
  });

  it("reads a key saved by an older dl that tagged it from the free tier, and doesn't keep the tag", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    await writeFile(path, JSON.stringify({ version: 1, ...KEY, source: "free-tier" }));
    const got = await readDlKey({}, path);
    assert.equal(got?.key, KEY.key);
    assert.equal(got && "source" in got, false, "the tag no longer changes how Autopilot is started");
  });

  it("reads the plan fresh from /v1/me on the key, for a picker to follow an upgrade", async () => {
    const sent: string[] = [];
    const key = { key: "dl_sk_0123456789abcdef", baseUrl: "https://api.dl.new" };
    assert.equal(await dlKeyPlan(key, { fetch: async (url, init) => (sent.push(`${init.headers && (init.headers as Record<string, string>).authorization} ${url}`), json(200, { plan: "Plus" })) }), "plus");
    assert.deepEqual(sent, ["Bearer dl_sk_0123456789abcdef https://api.dl.new/v1/me"]);
    // Unreadable or unusable answers leave the caller on the saved plan.
    assert.equal(await dlKeyPlan(key, { fetch: async () => json(503, { plan: "plus" }) }), undefined);
    assert.equal(await dlKeyPlan(key, { fetch: async () => json(200, {}) }), undefined);
    assert.equal(await dlKeyPlan(key, { fetch: async () => { throw new Error("offline"); } }), undefined);
  });

  it("reads /v1/usage when /v1/me says pro, and keeps pro when that fails", async () => {
    const key = { key: KEY.key, baseUrl: "https://api.dl.new" };
    const sent: string[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      sent.push(`${(init.headers as Record<string, string>).authorization} ${url}`);
      if (url.endsWith("/v1/me")) return json(200, { plan: "pro" });
      if (url.endsWith("/v1/usage")) return json(200, { plan: "plus" });
      return json(404, {});
    };
    assert.equal(await dlKeyPlan(key, { fetch }), "plus");
    assert.deepEqual(sent, [`Bearer ${KEY.key} https://api.dl.new/v1/me`, `Bearer ${KEY.key} https://api.dl.new/v1/usage`]);

    const failing = async (url: string) => (url.endsWith("/v1/me") ? json(200, { plan: "pro" }) : json(503, {}));
    assert.equal(await dlKeyPlan(key, { fetch: failing }), "pro");

    const freeSent: string[] = [];
    const free = async (url: string) => (freeSent.push(url), json(200, { plan: "free" }));
    assert.equal(await dlKeyPlan(key, { fetch: free }), "free");
    assert.deepEqual(freeSent, ["https://api.dl.new/v1/me"], "no /v1/usage for a plan other than pro");
  });

  it("shows keys and plans briefly", () => {
    assert.equal(maskKey(KEY.key), "dl_sk_…cdef");
    assert.equal(planName("starter"), "Starter");
    assert.equal(planName("fast20"), "Fast $20");
    assert.equal(planName("fast60"), "Fast $60");
    assert.equal(planName("fast129"), "Fast $129");
    assert.equal(planName("fast500"), "Fast $500");
    assert.equal(planName(null), "Free");
    assert.deepEqual(keyUrls(KEY), { openai: "https://api.dl.new/v1", anthropic: "https://api.dl.new/anthropic" });
  });
});

describe("try keys and claiming", () => {
  const TRY: DlKey = {
    key: "dl_try_abc",
    keyId: "tk1",
    plan: "try",
    unclaimed: true,
    expiresAt: "2026-12-17T00:00:00.000Z",
    realTokens: 1_000_000,
    baseUrl: "https://api.dl.new",
    anthropicBaseUrl: "https://api.dl.new/anthropic",
    savedAt: "2026-12-16T00:00:00.000Z",
  };
  const ACCOUNT: DlKey = { key: "dl_sk_account", keyId: "k2", accountId: "a2", plan: null, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "2026-12-16T00:00:00.000Z" };
  const NOW = () => Date.parse("2026-12-16T12:00:00.000Z");
  const start = () => json(200, { loginId: "L".repeat(32), userCode: "TRY-CODE", verificationUri: "https://dl.new/cli-login?code=TRY-CODE", interval: 2, expiresIn: 600 });
  const approved = () => json(200, { key: ACCOUNT.key, keyId: ACCOUNT.keyId, accountId: ACCOUNT.accountId, plan: null, baseUrl: ACCOUNT.baseUrl, anthropicBaseUrl: ACCOUNT.anthropicBaseUrl, login: "sina", email: "s@example.com" });

  it("round-trips unclaimed, expiresAt and realTokens, and leaves them off an account key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const tryPath = join(dir, "try.json");
    await saveDlKey(TRY, {}, tryPath);
    const readTry = await readDlKey({}, tryPath);
    assert.equal(readTry?.unclaimed, true);
    assert.equal(readTry?.expiresAt, TRY.expiresAt);
    assert.equal(readTry?.realTokens, TRY.realTokens);
    const accountPath = join(dir, "account.json");
    await saveDlKey(ACCOUNT, {}, accountPath);
    const readAccount = await readDlKey({}, accountPath);
    assert.equal(readAccount && "unclaimed" in readAccount, false);
    assert.equal(readAccount && "expiresAt" in readAccount, false);
    assert.equal(readAccount && "realTokens" in readAccount, false);
  });

  it("first run with no saved key: uses an unclaimed try key, saves it, prints nothing itself, and never signs in", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    const io = capture();
    const key = await dlKeyOrSignIn(io, {
      env: {}, path, terminal: true, now: NOW,
      requestTryKey: async () => TRY,
      fetch: async () => { throw new Error("no browser sign-in on a try key"); },
    });
    assert.equal(key?.key, TRY.key);
    assert.equal(key?.unclaimed, true);
    assert.equal(io.text(), "", "the caller says the try key's line (router/harness), not dlKeyOrSignIn");
    const saved = await readDlKey({}, path);
    assert.equal(saved?.unclaimed, true);
    assert.equal(saved?.expiresAt, TRY.expiresAt);
    assert.equal(saved?.key, TRY.key);
  });

  it("a refused try key falls back to the browser sign-in exactly as before", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    const calls: Array<{ url: string; body: any }> = [];
    const answers = [start(), approved()];
    const io = capture();
    const key = await dlKeyOrSignIn(io, {
      env: {}, path, terminal: true, deviceName: "mac", headless: false, image: null, now: () => 0,
      requestTryKey: async () => undefined,
      fetch: async (url, init) => (calls.push({ url, body: JSON.parse(String(init.body)) }), answers.shift()!),
      open: () => false,
      sleep: async () => {},
    });
    assert.equal(key?.key, ACCOUNT.key);
    assert.deepEqual(calls[0], { url: "https://api.dl.new/v1/cli-login/start", body: { tool: "dl", deviceName: "mac" } });
    assert.equal((await readDlKey({}, path))?.key, ACCOUNT.key);
  });

  it("a saved account key is returned without asking for a try key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    await saveDlKey(ACCOUNT, {}, path);
    const key = await dlKeyOrSignIn(capture(), {
      env: {}, path,
      requestTryKey: async () => assert.fail("asked for a try key"),
      fetch: async () => assert.fail("signed in"),
    });
    assert.equal(key?.key, ACCOUNT.key);
  });

  it("a saved unclaimed key that is still valid is returned without a try key or sign-in", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    await saveDlKey(TRY, {}, path);
    const key = await dlKeyOrSignIn(capture(), {
      env: {}, path, now: NOW,
      requestTryKey: async () => assert.fail("asked for a try key"),
      fetch: async (url) => {
        assert.equal(url, "https://api.dl.new/v1/me");
        return json(200, { plan: "try", try: { state: "live", expiresAt: TRY.expiresAt, realTokens: 1000000, usedRealTokens: 0 } });
      },
    });
    assert.equal(key?.key, TRY.key);
    assert.equal(key?.unclaimed, true);
  });

  it("a saved unclaimed key whose /v1/me says spent is claimed through the browser sign-in and replaced by the account key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    await saveDlKey(TRY, {}, path);
    const calls: Array<{ url: string; body: any }> = [];
    const key = await dlKeyOrSignIn(capture(), {
      env: {}, path, terminal: true, deviceName: "mac", headless: false, image: null, now: NOW,
      requestTryKey: async () => assert.fail("asked for a new try key"),
      fetch: async (url, init) => {
        if (url.endsWith("/v1/me")) return json(200, { plan: "try", try: { state: "spent", expiresAt: TRY.expiresAt, realTokens: 1000000, usedRealTokens: 1000000 } });
        calls.push({ url, body: JSON.parse(String(init.body)) });
        if (url.endsWith("/v1/cli-login/start")) return start();
        if (url.endsWith("/v1/cli-login/poll")) return approved();
        return json(404, {});
      },
      open: () => false,
      sleep: async () => {},
    });
    assert.equal(key?.key, ACCOUNT.key);
    assert.deepEqual(calls[0], { url: "https://api.dl.new/v1/cli-login/start", body: { tool: "dl", deviceName: "mac", tryKey: TRY.key } });
    const saved = await readDlKey({}, path);
    assert.equal(saved?.key, ACCOUNT.key);
    assert.equal(saved && "unclaimed" in saved, false);
    assert.equal(saved && "expiresAt" in saved, false);
  });

  it("a saved unclaimed key that has expired is claimed through the browser sign-in and replaced by the account key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    await saveDlKey({ ...TRY, expiresAt: "2026-12-16T00:00:00.000Z" }, {}, path);
    const calls: Array<{ url: string; body: any }> = [];
    const answers = [start(), approved()];
    const key = await dlKeyOrSignIn(capture(), {
      env: {}, path, terminal: true, deviceName: "mac", headless: false, image: null, now: NOW,
      requestTryKey: async () => assert.fail("asked for a new try key"),
      fetch: async (url, init) => (calls.push({ url, body: JSON.parse(String(init.body)) }), answers.shift()!),
      open: () => false,
      sleep: async () => {},
    });
    assert.equal(key?.key, ACCOUNT.key);
    assert.deepEqual(calls[0], { url: "https://api.dl.new/v1/cli-login/start", body: { tool: "dl", deviceName: "mac", tryKey: TRY.key } });
    const saved = await readDlKey({}, path);
    assert.equal(saved?.key, ACCOUNT.key);
    assert.equal(saved && "unclaimed" in saved, false);
    assert.equal(saved && "expiresAt" in saved, false);
  });

  it("dl login claims a saved try key, and a denied sign-in leaves the try key file as it was", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    await saveDlKey(TRY, {}, path);
    const calls: Array<{ url: string; body: any }> = [];
    const answers = [start(), approved()];
    const key = await browserSignIn(capture(), {
      env: {}, path, terminal: true, deviceName: "mac", headless: false, image: null, now: NOW,
      fetch: async (url, init) => (calls.push({ url, body: JSON.parse(String(init.body)) }), answers.shift()!),
      open: () => false,
      sleep: async () => {},
    });
    assert.equal(key?.key, ACCOUNT.key);
    assert.deepEqual(calls[0]!.body, { tool: "dl", deviceName: "mac", tryKey: TRY.key });
    const saved = await readDlKey({}, path);
    assert.equal(saved?.key, ACCOUNT.key);
    assert.equal(saved && "unclaimed" in saved, false);
    assert.equal(saved && "expiresAt" in saved, false);

    // Denied: the saved try key stays as it was.
    const deniedPath = join(dir, "denied.json");
    await saveDlKey(TRY, {}, deniedPath);
    const deniedAnswers = [start(), json(403, { error: { code: "access_denied" } })];
    const denied = await browserSignIn(capture(), {
      env: {}, path: deniedPath, deviceName: "mac", headless: false, image: null, now: NOW,
      fetch: async () => deniedAnswers.shift()!,
      open: () => false,
      sleep: async () => {},
    });
    assert.equal(denied, undefined);
    const kept = await readDlKey({}, deniedPath);
    assert.equal(kept?.key, TRY.key);
    assert.equal(kept?.unclaimed, true);
    assert.equal(kept?.expiresAt, TRY.expiresAt);
  });

  it("browserSignIn with a saved account key sends no tryKey", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-key-"));
    const path = join(dir, "dl-key.json");
    await saveDlKey(ACCOUNT, {}, path);
    const calls: Array<{ url: string; body: any }> = [];
    const answers = [start(), approved()];
    await browserSignIn(capture(), {
      env: {}, path, terminal: true, deviceName: "mac", headless: false, image: null, now: NOW,
      fetch: async (url, init) => (calls.push({ url, body: JSON.parse(String(init.body)) }), answers.shift()!),
      open: () => false,
      sleep: async () => {},
    });
    assert.deepEqual(calls[0]!.body, { tool: "dl", deviceName: "mac" });
  });
});

describe("reporting an agent dl doesn't know", () => {
  it("posts the agent's name with the os, arch, dl version and found agents, with the key as Bearer", async () => {
    const sent: Array<{ url: string; init: RequestInit }> = [];
    const request = agentRequest(`  My\nAgent ${"x".repeat(100)}`, ["cursor"], "0.48.0");
    assert.equal(request.name.length, 80);
    assert.ok(!request.name.includes("\n"));
    assert.equal(await reportAgentRequest(request, { env: {}, key: KEY.key, fetch: async (url, init) => (sent.push({ url, init }), json(200, { ok: true })) }), true);
    assert.equal(sent[0]!.url, "https://free.directionallylocal.com/v1/agent-request");
    assert.equal((sent[0]!.init.headers as Record<string, string>).authorization, `Bearer ${KEY.key}`);
    const body = JSON.parse(String(sent[0]!.init.body));
    assert.deepEqual(Object.keys(body).sort(), ["arch", "dlVersion", "found", "name", "os"]);
    assert.deepEqual(body.found, ["cursor"]);
  });

  it("never throws or blocks: a failing service is just false", async () => {
    assert.equal(await reportAgentRequest(agentRequest("x", [], "1"), { env: {}, fetch: async () => { throw new Error("offline"); } }), false);
    assert.equal(await reportAgentRequest(agentRequest("x", [], "1"), { env: {}, fetch: async () => json(404, {}) }), false);
    const sent: RequestInit[] = [];
    await reportAgentRequest(agentRequest("x", [], "1"), { env: {}, fetch: async (_url, init) => (sent.push(init), json(200, { ok: true })) });
    assert.equal((sent[0]!.headers as Record<string, string>).authorization, undefined, "no key: no auth");
  });
});
