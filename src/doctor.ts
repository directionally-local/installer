import { detectHost, MIN_DISK_GB } from "./detect.js";
import { CODEX_TAIL, findLeftoverDlSetup, type LeftoverFinding } from "./laptop/leftover-setup.js";
import { nodeAdvisory } from "./node-advisory.js";
import { AUTOPILOT_PORT, AUTO_UPGRADES, HOTCELL_PORT, NODE_AUTO_UPDATES, PATHS, SERVICES, parseEnvFile } from "./layout.js";
import { fileMtime, modelPricesHealth } from "./model-prices.js";
import { providerFromAsterConfig } from "./provider.js";
import { describeAccess, readState } from "./state.js";
import { HTTPS_CERTS_URL } from "./tailscale.js";
import { hotcellRoutes } from "./up.js";
import { palette } from "./ui.js";
import type { System } from "./system.js";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  /** What to do when it fails (or, with `warn`, when it's worth doing something). */
  fix?: string;
  /** Works, but worth attention: shown with "!" and doesn't count as a failure. */
  warn?: boolean;
}

export interface DoctorOptions {
  env?: Record<string, string | undefined>;
  home?: string;
  cwd?: string;
}

/** `directionallylocal doctor`: every moving part, with a fix for each failure. */
export async function doctor(system: System, now = new Date(), options: DoctorOptions = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (...items: Check[]) => checks.push(...items);
  const state = await readState(system);
  add(state
    ? { name: "installed", ok: true, detail: `${state.release}, ${state.access.mode === "ssh" ? describeAccess(state.access) : `${state.access.mode} at ${state.access.url}`}` }
    : { name: "installed", ok: false, detail: "not installed", fix: "sudo dl up" });

  const facts = await detectHost(system);
  const node = nodeAdvisory(facts.nodeVersion ?? "");
  add({
    name: "node",
    ok: node.ok && node.message === undefined,
    detail: node.message ?? `${facts.nodeVersion} (patched)`,
    fix: "re-run install.sh to upgrade Node.js (apt-get install --only-upgrade nodejs for a patch)",
  });
  const periodic = /APT::Periodic::Unattended-Upgrade\s+"1"/.test((await system.readFile(AUTO_UPGRADES)) ?? "");
  const nodeUpdates = await system.exists(NODE_AUTO_UPDATES);
  add({
    name: "security updates",
    ok: periodic && nodeUpdates,
    detail: periodic && nodeUpdates ? "daily, including Node.js" : !periodic ? "unattended-upgrades is off" : "Node.js isn't included",
    fix: "sudo dl up",
  });
  add({ name: "disk", ok: facts.diskFreeGb >= MIN_DISK_GB, detail: `${facts.diskFreeGb} GB free under /var`, fix: "free space: docker system prune, or grow the disk" });
  add(facts.docker
    ? { name: "docker", ok: true, detail: "running" }
    : { name: "docker", ok: false, detail: "not running", fix: "dl up" });

  // People read these, so they're named for what they do, not their systemd units.
  for (const [service, name, logs] of [
    [SERVICES.metadataBlock, "sandbox firewall", "dl up"],
    [SERVICES.hotcell, "sandboxes", "dl logs hotcell · then dl up"],
    [SERVICES.autopilot, "agent server", "dl logs autopilot · then dl up"],
  ] as const) {
    const active = (await system.probe("systemctl", ["is-active", service])).stdout.trim();
    add({ name, ok: active === "active", detail: active === "active" ? "running" : active || "unknown", fix: logs });
  }

  const hotcell = await system.probe("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", `http://127.0.0.1:${HOTCELL_PORT}/`]);
  add({ name: "sandboxes API", ok: /^\d{3}$/.test(hotcell.stdout.trim()) && hotcell.stdout.trim() !== "000", detail: `HTTP ${hotcell.stdout.trim() || "none"}`, fix: "dl up" });

  // The provider aster.json names must have an active route in Hotcell (`hotcell keys ls --json`).
  const provider = providerFromAsterConfig(await system.readFile(PATHS.asterConfig));
  const route = (await hotcellRoutes(system)).find((entry) => entry.provider === provider.id);
  add({
    name: "model key",
    ok: route?.active === true,
    detail: route?.active ? `${provider.id} route active in Hotcell` : route ? `${provider.id} route is off in Hotcell` : `no ${provider.id} key in Hotcell`,
    fix: `sudo dl keys set ${provider.id}`,
  });

  const prices = modelPricesHealth(await system.readFile(PATHS.modelPrices), await fileMtime(system, PATHS.modelPrices), now, "dl up");
  add({ name: "model prices", ok: prices.ok, ...(prices.warn ? { warn: true } : {}), detail: prices.detail, fix: "sudo dl up (downloads them from openrouter.ai)" });

  const github = Boolean(parseEnvFile(await system.readFile(PATHS.githubEnv)).GITHUB_TOKEN);
  add({ name: "github", ok: github, detail: github ? "token configured" : "no token; runs can't push or open PRs", fix: "sudo dl up (asks for it)" });

  const autopilot = (await system.probe("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", `http://127.0.0.1:${AUTOPILOT_PORT}/api/v1/health`])).stdout.trim();
  add({ name: "agent server API", ok: autopilot === "401", detail: autopilot === "401" ? "up (refuses requests without a token)" : `HTTP ${autopilot || "none"}`, fix: "dl logs autopilot · then dl up" });

  // Only report presence: never send the password to a probe or include it in output.
  const passwordSet = Boolean(parseEnvFile(await system.readFile(PATHS.autopilotEnv)).AUTOPILOT_SERVER_PASSWORD);
  add({
    name: "agent server password",
    ok: true,
    ...(passwordSet ? {} : { warn: true }),
    detail: passwordSet ? "configured" : "missing; legacy API has no password",
    fix: "sudo dl up",
  });

  // Loopback and SSH access have nothing published to check: the tunnel is the laptop's.
  if (state?.access.mode === "tailscale") {
    const serve = await system.probe("tailscale", ["serve", "status"]);
    const serving = serve.code === 0 && serve.stdout.includes(`127.0.0.1:${AUTOPILOT_PORT}`);
    add({ name: "private access", ok: serving, detail: serving ? `on ${state.access.url}` : "not published on your tailnet", fix: "dl up" });
    const remote = await system.probe("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "10", `${state.access.url}/api/v1/health`]);
    add({ name: "reachable", ok: remote.stdout.trim() === "401", detail: `${state.access.url}: HTTP ${remote.stdout.trim() || "none"}`, fix: `turn on HTTPS certificates at ${HTTPS_CERTS_URL}` });
  }

  // Leftover by-hand setup that redirects plain claude/codex/t3 to dl: read-only, never edited.
  const findings = await findLeftoverDlSetup({
    ...(options.env ? { env: options.env } : {}),
    ...(options.home ? { home: options.home } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    readFile: (path) => system.readFile(path).catch(() => undefined),
  });
  add(...leftoverChecks(findings));
  return checks;
}

/** Each codex fix is just its specific step: dedupe them, then say the shared CODEX_TAIL once. */
function codexFix(fixes: string[]): string {
  return [...new Set(fixes), CODEX_TAIL].join(", ");
}

/** One check per source with findings; notes (breaks false) warn instead of failing. */
function leftoverChecks(findings: LeftoverFinding[]): Check[] {
  const groups: Array<{ source: LeftoverFinding["source"]; name: string }> = [
    { source: "codex", name: "codex config" },
    { source: "claude", name: "claude settings" },
    { source: "shell", name: "shell environment" },
    { source: "t3", name: "T3 Code" },
  ];
  const checks: Check[] = [];
  for (const { source, name } of groups) {
    const group = findings.filter((finding) => finding.source === source);
    if (group.length === 0) continue;
    const ok = !group.some((finding) => finding.breaks);
    checks.push({
      name,
      ok,
      warn: ok,
      detail: group.map((finding) => `${finding.where}: ${finding.what}`).join("; "),
      fix: source === "codex" ? codexFix(group.map((finding) => finding.fix)) : [...new Set(group.map((finding) => finding.fix))].join(" "),
    });
  }
  return checks;
}

export function formatChecks(checks: Check[], color = false): string {
  const c = palette(color);
  const width = Math.max(...checks.map((check) => check.name.length)) + 2;
  const rows = checks.map((check) => {
    const glyph = !check.ok ? c.red("✗") : check.warn ? c.yellow("!") : c.green("✓");
    const fix = check.fix && (!check.ok || check.warn) ? `\n     ${c.dim(`fix: ${check.fix}`)}` : "";
    return `  ${glyph} ${check.name.padEnd(width)}${!check.ok ? c.red(check.detail) : check.warn ? c.yellow(check.detail) : c.dim(check.detail)}${fix}`;
  });
  const failed = checks.filter((check) => !check.ok).length;
  const verdict = failed === 0 ? `${c.green("✓")} ${c.bold("All good")}` : `${c.red("✗")} ${c.bold(`${failed} to fix`)}`;
  return `${rows.join("\n")}\n\n  ${verdict}`;
}
