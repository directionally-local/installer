import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parsePendingSource, pendingSourcePath, resolveTrySource } from "./try-source.js";
import { requestTryKey } from "./try-key.js";

const EXPIRES = "2026-12-23T00:00:00.000Z";

async function homeWithSource(text: string): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), "dl-source-"));
  await mkdir(join(dir, "directionallylocal"), { recursive: true });
  const path = join(dir, "directionallylocal", "pending-source");
  await writeFile(path, text);
  return { dir, path };
}

test("pendingSourcePath sits next to the other pending files", () => {
  assert.equal(pendingSourcePath({ XDG_CONFIG_HOME: "/tmp/xdg" }), "/tmp/xdg/directionallylocal/pending-source");
});

test("parsePendingSource keeps the known keys and ignores anything else", () => {
  const parsed = parsePendingSource("utm_source=Blog\nutm_campaign=launch\nreferrer=luma.com\nvia=home\nreferral=octo-cat\nemail=a@b.co\nnot a line\n=empty\n");
  assert.deepEqual(parsed, {
    DL_UTM_SOURCE: "Blog",
    DL_UTM_CAMPAIGN: "launch",
    DL_REFERRER: "luma.com",
    DL_INSTALL_VIA: "home",
    DL_REFERRAL: "octo-cat",
  });
  assert.deepEqual(parsePendingSource(undefined), {});
});

test("resolveTrySource keeps the visitor id (DL_VISITOR_ID, then pending-source) in its exact case and drops a bad one (ENG-988)", async () => {
  const VID = "3f2b9C1E-7a4d-4e2a-9b6c-1d8f5a0c2e11";
  const dir = await mkdtemp(join(tmpdir(), "dl-source-"));
  assert.deepEqual(await resolveTrySource({ env: { XDG_CONFIG_HOME: dir, DL_VISITOR_ID: VID, DL_UTM_SOURCE: "blog" } }), { utmSource: "blog", visitorId: VID });
  const kept = await homeWithSource(`utm_campaign=launch\nvisitor_id=${VID}\n`);
  assert.deepEqual(await resolveTrySource({ env: { XDG_CONFIG_HOME: kept.dir } }), { utmCampaign: "launch", visitorId: VID });
  // The environment wins over the kept file, and a bad value is dropped (not replaced by the file).
  assert.deepEqual(await resolveTrySource({ env: { XDG_CONFIG_HOME: kept.dir, DL_VISITOR_ID: "not valid!" } }), { utmCampaign: "launch" });
  assert.deepEqual(await resolveTrySource({ env: { XDG_CONFIG_HOME: dir, DL_VISITOR_ID: "abc" } }), {});
});

test("resolveTrySource returns the validated first-touch campaign from the environment", async () => {
  const env = {
    XDG_CONFIG_HOME: await mkdtemp(join(tmpdir(), "dl-source-")),
    DL_UTM_SOURCE: "Blog",
    DL_UTM_MEDIUM: "Post",
    DL_UTM_CAMPAIGN: "cheapest-llm-for-coding",
    DL_UTM_CONTENT: "Hero",
    DL_REFERRER: "WWW.Luma.com",
  };
  assert.deepEqual(await resolveTrySource({ env }), {
    utmSource: "blog",
    utmMedium: "post",
    utmCampaign: "cheapest-llm-for-coding",
    utmContent: "hero",
    referrer: "luma.com",
  });
});

test("resolveTrySource reads the pending-source file the install script keeps", async () => {
  const { dir } = await homeWithSource("utm_source=luma\nutm_medium=event\nutm_campaign=sg-agents-n1-202612\nutm_content=hero\nreferrer=luma.com\n");
  assert.deepEqual(await resolveTrySource({ env: { XDG_CONFIG_HOME: dir } }), {
    utmSource: "luma",
    utmMedium: "event",
    utmCampaign: "sg-agents-n1-202612",
    utmContent: "hero",
    referrer: "luma.com",
  });
});

test("resolveTrySource lets the environment override the kept file and drops invalid values", async () => {
  const { dir } = await homeWithSource("utm_source=luma\nutm_campaign=old\ngarbage\n");
  const source = await resolveTrySource({
    env: { XDG_CONFIG_HOME: dir, DL_UTM_SOURCE: "Bad Tag!", DL_UTM_MEDIUM: "post", DL_REFERRER: "https://evil.example/path" },
  });
  // The bad env value is dropped, not replaced by the kept one: the environment is the latest word.
  assert.deepEqual(source, { utmMedium: "post", utmCampaign: "old" });
  assert.equal("utmSource" in source, false);
  assert.equal("referrer" in source, false);
});

test("DL_INSTALL_VIA is the source when there is no UTM, and an invite code is the campaign", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dl-source-"));
  assert.deepEqual(await resolveTrySource({ env: { XDG_CONFIG_HOME: dir, DL_INSTALL_VIA: "home" } }), { utmSource: "home" });
  assert.deepEqual(await resolveTrySource({ env: { XDG_CONFIG_HOME: dir, DL_INSTALL_VIA: "Continue" } }), { utmSource: "continue" });
  assert.deepEqual(await resolveTrySource({ env: { XDG_CONFIG_HOME: dir, DL_INSTALL_VIA: "invite", DL_REFERRAL: "Octo-Cat" } }), {
    utmSource: "invite",
    utmMedium: "referral",
    utmCampaign: "octo-cat",
  });
  assert.deepEqual(await resolveTrySource({ env: { XDG_CONFIG_HOME: dir, DL_INSTALL_VIA: "other", DL_REFERRAL: "-bad" } }), {});
  // An explicit UTM source wins over the install page.
  assert.deepEqual(await resolveTrySource({ env: { XDG_CONFIG_HOME: dir, DL_UTM_SOURCE: "blog", DL_INSTALL_VIA: "home" } }), { utmSource: "blog" });
});

test("requestTryKey sends the kept first touch in source on a run started without the env", async () => {
  const { dir } = await homeWithSource("utm_source=blog\nutm_medium=post\nutm_campaign=cheapest-llm-for-coding\nutm_content=hero\nreferrer=news.ycombinator.com\nvia=home\n");
  const bodies: any[] = [];
  const fetch = async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ key: "dl_try_abc", expiresAt: EXPIRES }), { status: 200 });
  };
  await requestTryKey({ env: { XDG_CONFIG_HOME: dir }, fetch, deviceId: "device-1234", deviceName: "mac", terminal: true });
  assert.deepEqual(bodies[0].source, {
    dlVersion: (await import("../versions.js")).dlVersion(),
    os: process.platform,
    utmSource: "blog",
    utmMedium: "post",
    utmCampaign: "cheapest-llm-for-coding",
    utmContent: "hero",
    referrer: "news.ycombinator.com",
  });
});

test("requestTryKey falls back to nothing extra on a plain run with no kept source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dl-source-"));
  const bodies: any[] = [];
  const fetch = async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ key: "dl_try_abc", expiresAt: EXPIRES }), { status: 200 });
  };
  await requestTryKey({ env: { XDG_CONFIG_HOME: dir }, fetch, deviceId: "device-1234", deviceName: "mac", terminal: true });
  assert.deepEqual(Object.keys(bodies[0].source).sort(), ["dlVersion", "os"]);
});
