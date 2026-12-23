import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseOsRelease } from "./detect.js";
import { assertConfined, createScriptSandbox, fakeNpm } from "./test-support/script-sandbox.js";

const SCRIPT = new URL("../install.sh", import.meta.url).pathname;

/**
 * A test minisign keypair: an Ed25519 key and a minisign public key line (base64 of "Ed", an
 * 8-byte key id and the 32-byte raw public key). Signs a list's bytes the way minisign's
 * default "ED" signature does: Ed25519 over BLAKE2b-512 of the file.
 */
const testKeys = (() => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x?: string };
  const rawPub = Buffer.from(jwk.x!, "base64url");
  const keyId = Buffer.from("0102030405060708", "hex");
  const publicKeyLine = Buffer.concat([Buffer.from("Ed"), keyId, rawPub]).toString("base64");
  const signList = (list: Buffer | string): string => {
    const bytes = typeof list === "string" ? Buffer.from(list) : list;
    const hash = createHash("blake2b512").update(bytes).digest();
    const sig = sign(null, hash, privateKey);
    return `untrusted comment: test\n${Buffer.concat([Buffer.from("ED"), keyId, sig]).toString("base64")}\ntrusted comment: test\n${Buffer.alloc(64).toString("base64")}\n`;
  };
  return { publicKeyLine, signList };
})();

/** install.sh only runs on Ubuntu or Debian: it reads the real /etc/os-release. */
function supportedHost(): boolean {
  if (process.platform !== "linux" || !existsSync("/etc/os-release")) return false;
  return ["ubuntu", "debian"].includes(parseOsRelease(readFileSync("/etc/os-release", "utf8")).id);
}

/**
 * Runs install.sh with every command it calls stubbed on PATH: root, a patched Node, curl
 * present, npm recording its arguments, and `directionallylocal` noting that `up` ran. No
 * server state file: being root alone isn't a server, so the server path needs DL_MODE=server
 * or DL_INSTALL_ONLY=1 (or DL_SERVER_STATE naming a file that's there).
 * It runs in a script sandbox (test-support/script-sandbox.ts): nothing outside its temp root
 * is on PATH or under any directory it may write to, checked before it starts.
 */
function install(env: Record<string, string>, options: { npmFails?: boolean; npmViewFails?: boolean; dlUpFails?: boolean; counts?: boolean; uid?: number; nodePatched?: boolean; gpgTwoKeys?: boolean } = {}) {
  const box = createScriptSandbox("dl-install-");
  const dir = box.root;
  const stub = box.stub;
  stub("id", `echo ${options.uid ?? 0}`);
  stub("uname", 'case "$1" in -m) echo x86_64 ;; *) echo Linux ;; esac');
  // sudo: notes its arguments and runs the command, as root would (id says 0 inside it).
  stub("sudo", `echo "sudo $*" >> "${dir}/sudo.log"; [ "\${1#--preserve-env=}" != "$1" ] && shift; exec env PATH="${dir}/root:$PATH" "$@"`);
  mkdirSync(join(dir, "root"));
  writeFileSync(join(dir, "root", "id"), "#!/bin/sh\necho 0\n");
  chmodSync(join(dir, "root", "id"), 0o755);
  // A Node that is patched (the marker) or not; installing nodejs from apt patches it.
  if (options.nodePatched ?? true) writeFileSync(join(dir, "node-patched"), "");
  stub("node", `case "$1" in
  -p) echo 24 ;;
  -e) [ -f "${dir}/node-patched" ] ;;
  -v) echo v24.22.1 ;;
  *) exit 0 ;;
esac`);
  // curl: records its arguments, and creates the file it downloads to (-o).
  stub("curl", `echo "$*" >> "${dir}/curl.log"
out=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done
[ -z "$out" ] || : > "$out"`);
  // gpg: the NodeSource key's pinned fingerprint, as --with-colons --with-fingerprint prints it.
  stub("gpg", options.gpgTwoKeys
    ? `echo "pub:-:2048:1:2F59B5F99B1BE0B4:1464022864:::-:::scESC::::::23::0:"
echo "fpr:::::::::6F71F525282841EEDAF851B42F59B5F99B1BE0B4:"
echo "pub:-:2048:1:AAAAAAAAAAAAAAAA:1464022864:::-:::scESC::::::23::0:"
echo "fpr:::::::::AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA:"`
    : `echo "pub:-:2048:1:2F59B5F99B1BE0B4:1464022864:::-:::scESC::::::23::0:"
echo "fpr:::::::::6F71F525282841EEDAF851B42F59B5F99B1BE0B4:"`);
  stub("apt-get", `echo "$*" >> "${dir}/apt.log"
case "$*" in *nodejs*) : > "${dir}/node-patched" ;; esac`);
  // npm: `view` answers the exact version behind the tag; `install` records its arguments.
  stub("npm", fakeNpm(dir, { before: `echo "$*" >> "${dir}/npm.log"
case "$1" in
  view) ${options.npmViewFails ? 'echo "npm ERR! 404 Not Found"; exit 1' : "echo 0.49.1; exit 0"} ;;
  install) ${options.npmFails ? 'echo "npm ERR! 404 Not Found"; exit 1' : ""} ;;
esac
env | grep '^DL_' | sort >> "${dir}/npm.env"` }));
  stub("dl", 'echo 0.1.2');
  stub("directionallylocal", `echo "$*" >> "${dir}/up.log"; env | grep '^DL_' | sort >> "${dir}/up.env"${options.dlUpFails ? "; exit 3" : ""}`);
  try {
    // The anonymous count is off unless a test turns it on (DL_NO_TELEMETRY: "").
    const runEnv = { ...box.env, DL_HOME: join(box.home, ".directionallylocal"), DL_NO_TELEMETRY: "1", DL_SERVER_STATE: join(dir, "no-server-state"), DL_APT_KEYRINGS: join(dir, "keyrings"), DL_APT_SOURCES: join(dir, "sources"), ...env };
    assertConfined(dir, runEnv, box.home);
    const result = spawnSync("sh", [SCRIPT], { cwd: box.home, env: runEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const read = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : undefined;
    return { ...result, npm: read("npm.log"), apt: read("apt.log"), curl: read("curl.log"), up: read("up.log"), npmEnv: read("npm.env"), upEnv: read("up.env"), sudo: read("sudo.log"), counts: options.counts ? installCounts(join(dir, "curl.log")) : [] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const COUNT_URL = "https://free.directionallylocal.com/v1/telemetry/install";

/**
 * The install counts the script sent through the curl stub (its arguments, one call a line).
 * The count runs in the background after the script exits, so this waits briefly for it.
 */
function installCounts(log: string, waitMs = 1500): Array<{ args: string; body: Record<string, unknown> }> {
  const read = () =>
    (existsSync(log) ? readFileSync(log, "utf8") : "")
      .replace(/[^\n]*$/, "")
      .split("\n")
      .filter((line) => line.includes(COUNT_URL));
  const deadline = Date.now() + waitMs;
  // Only wait when a count may be on its way: the opt-out tests expect none and pay the full wait.
  while (read().length === 0 && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  return read().map((args) => ({ args, body: JSON.parse(/-d (\{.*\}) https:/.exec(args)![1]!) as Record<string, unknown> }));
}

describe("install.sh", () => {
  it("is valid sh", () => {
    const result = spawnSync("sh", ["-n", SCRIPT], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  });

  it("with DL_INSTALL_ONLY=1 installs the CLI and stops before dl up", { skip: !supportedHost() && "needs Ubuntu or Debian" }, () => {
    const only = install({ DL_INSTALL_ONLY: "1" });
    assert.equal(only.status, 0, only.stderr);
    assert.equal(only.stdout, "Directionally Local\n.. Getting the installer\nok Getting the installer: dl 0.1.2\n", "plain lines without a terminal");
    assert.match(only.npm ?? "", /^view directionallylocal@latest version$/m, "the exact version behind the tag, from the registry");
    assert.match(only.npm ?? "", /^install -g --no-audit --no-fund --loglevel=error --ignore-scripts directionallylocal@0\.49\.1$/m, "no dependency's install script runs");
    assert.equal(only.up, undefined, "dl up didn't run");

    // Without it, the same install goes on to dl up (so the stubs above are what it calls).
    const full = install({ DL_MODE: "server" });
    assert.equal(full.status, 0, full.stderr);
    assert.equal(full.up, "up\n");
  });

  it("adds NodeSource's signed apt repository, with its key's fingerprint checked", { skip: !supportedHost() && "needs Ubuntu or Debian" }, () => {
    const only = install({ DL_INSTALL_ONLY: "1" }, { nodePatched: false });
    assert.equal(only.status, 0, only.stderr);
    assert.match(only.curl ?? "", /^-fsSL --proto =https --tlsv1\.2 https:\/\/deb\.nodesource\.com\/gpgkey\/nodesource-repo\.gpg\.key -o .*\/keyrings\/nodesource\.asc\.download$/m, "the armored key is saved as .asc");
    assert.match(only.apt ?? "", /^update -qq$/m);
    assert.ok(!only.curl?.includes("setup_24.x"), "never NodeSource's setup script");
    assert.ok(!only.sudo?.includes("bash"), "never a script piped to a shell");
  });

  it("refuses a key file with more than one primary key", { skip: !supportedHost() && "needs Ubuntu or Debian" }, () => {
    const two = install({ DL_INSTALL_ONLY: "1" }, { nodePatched: false, gpgTwoKeys: true });
    assert.equal(two.status, 1);
    assert.match(two.stderr, /isn't NodeSource's \(fingerprint unknown, expected 6F71F525282841EEDAF851B42F59B5F99B1BE0B4\)/);
    assert.ok(!two.apt?.includes("install -y -qq nodejs"), "nothing installed");
  });

  it("installs the exact DL_VERSION, and DL_PACKAGE as given", { skip: !supportedHost() && "needs Ubuntu or Debian" }, () => {
    const pinned = install({ DL_INSTALL_ONLY: "1", DL_VERSION: "0.48.0" });
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.match(pinned.npm ?? "", /^view directionallylocal@0\.48\.0 version$/m);
    assert.match(pinned.npm ?? "", /^install -g --no-audit --no-fund --loglevel=error --ignore-scripts directionallylocal@0\.49\.1$/m);

    const tarball = install({ DL_INSTALL_ONLY: "1", DL_PACKAGE: "/tmp/dl.tgz" });
    assert.equal(tarball.status, 0, tarball.stderr);
    assert.doesNotMatch(tarball.npm ?? "", /^view /m, "a local package isn't looked up");
    assert.match(tarball.npm ?? "", /^install -g --no-audit --no-fund --loglevel=error --ignore-scripts \/tmp\/dl\.tgz$/m);
  });

  it("reports a failed step on stderr and exits 1", { skip: !supportedHost() && "needs Ubuntu or Debian" }, () => {
    const failed = install({ DL_INSTALL_ONLY: "1" }, { npmFails: true });
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "Directionally Local\n.. Getting the installer\n");
    assert.match(failed.stderr, /npm ERR! 404 Not Found[\s\S]*directionallylocal: installing directionallylocal@0\.49\.1 failed/);
    assert.equal(failed.up, undefined);

    const unlooked = install({ DL_INSTALL_ONLY: "1" }, { npmViewFails: true });
    assert.equal(unlooked.status, 1);
    assert.match(unlooked.stderr, /directionallylocal: couldn't look up directionallylocal@latest on npm/);
  });
});

/**
 * Runs install.sh as a laptop user would, with every command it calls stubbed on PATH: a
 * Node that is patched or not, npm installing a fake dl into --prefix, and curl serving a
 * Node.js download from `dist`. DL_TTY names a missing file, so there's no terminal to start dl in.
 * It runs in a script sandbox (test-support/script-sandbox.ts): nothing outside its temp root
 * is on PATH or under any directory it may write to, checked before it starts. `envIn` gives
 * variables that name paths inside that root (it isn't known before the run).
 */
function laptopInstall(options: { os?: "Darwin" | "Linux"; machine?: string; android?: boolean; getconf?: { LONG_BIT?: string; GNU_LIBC_VERSION?: string }; uid?: number; nodePatched?: boolean; shell?: string; env?: Record<string, string>; envIn?: (root: string) => Record<string, string>; dist?: (dir: string) => void; npmFails?: boolean; npmOutput?: string; terminal?: boolean; ttyInput?: string; ivm?: "loads" | "builds"; agents?: string; extraPath?: string | ((home: string) => string); home?: (home: string) => void; dlExit?: number } = {}) {
  const box = createScriptSandbox("dl-install-laptop-");
  const dir = box.root;
  const bin = box.stubs;
  const home = box.home;
  const dist = join(dir, "dist");
  mkdirSync(dist);
  const stub = box.stub;
  stub("id", `echo ${options.uid ?? 501}`);
  stub("uname", `case "$1" in -m) echo ${options.machine ?? "arm64"} ;; -o) echo ${options.android ? "Android" : "GNU/Linux"} ;; *) echo ${options.os ?? "Darwin"} ;; esac`);
  // What this system's libc says: a 64-bit one with a new enough glibc unless a test says otherwise.
  const getconf = { LONG_BIT: "64", GNU_LIBC_VERSION: "glibc 2.39", ...options.getconf };
  stub("getconf", `case "$1" in LONG_BIT) echo ${getconf.LONG_BIT} ;; GNU_LIBC_VERSION) echo "${getconf.GNU_LIBC_VERSION}" ;; *) exit 1 ;; esac`);
  // A Node: -e is the CVE check, except the bundle list's signature check (blake2b512), which
  // runs the real Node; anything else runs dl's entry, which answers --version.
  // With options.ivm, npm installs an isolated-vm that loads only after its own install script ran.
  const node = (patched: boolean) => `case "$1" in -e) case "$2" in *blake2b512*) exec ${JSON.stringify(process.execPath)} "$@" ;; esac; case "$3" in *isolated-vm) [ -f "$3/built" ] || ${options.ivm === "loads" ? "true" : "false"}; exit $? ;; esac; exit ${patched ? 0 : 1} ;; -v) echo v24.22.1 ;; *) if [ "$2" = --version ]; then echo 0.10.0; elif [ "$2 $3" = "agents --plain" ]; then echo "$*" >> "${dir}/agents.log"; printf '${(options.agents ?? "").replace(/\t/g, "\\t").replace(/\n/g, "\\n")}'; else echo "dl $* in $(pwd)" >> "${dir}/started.log"; echo "\${DL_REFERRAL-unset}" >> "${dir}/referral.log"; echo "\${DL_INSTALL_CODE-unset}" >> "${dir}/install-code.log"; exit ${options.dlExit ?? 0}; fi ;; esac`;
  stub("node", node(options.nodePatched ?? true));
  // npm: records its arguments and installs a dl entry point under --prefix (or npm_config_prefix,
  // as the server path's `npm install -g` uses), refusing a prefix that's empty or outside `dir`.
  const npm = options.npmFails ? 'echo "npm http fetch GET 404 https://registry.npmjs.org/directionallylocal 80ms"; echo "npm ERR! 404"; exit 1' : fakeNpm(dir, {
    before: `echo "$*" >> "${dir}/npm.log"
[ "$1" = view ] && { echo 0.49.1; exit 0; }
${options.npmOutput ?? ""}
[ "$1 $2" = "run install" ] && { echo "in $(pwd)" >> "${dir}/npm.log"; touch built; exit 0; }`,
    after: options.ivm ? 'mkdir -p "$prefix/lib/node_modules/directionallylocal/node_modules/isolated-vm"' : "",
  });
  stub("npm", npm);
  // The server path (root saying yes, DL_MODE=server) ends with dl --version and dl up: fakes, never the real ones.
  stub("dl", "echo 0.10.0");
  stub("directionallylocal", `echo "$*" >> "${dir}/up.log"`);
  stub("curl", `echo "$*" >> "${dir}/curl.log"
out=""; url=""; head=""; while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; -*I*) head=1 ;; -*) ;; *) url=$1 ;; esac; shift; done
file="${dist}/$(basename "$url")"; [ -f "$file" ] || exit 22
if [ -n "$head" ]; then printf 'HTTP/2 200\\r\\ncontent-length: %s\\r\\n\\r\\n' "$(wc -c < "$file" | tr -d ' ')"; elif [ -n "$out" ]; then cp "$file" "$out"; else cat "$file"; fi`);
  stub("sudo", `echo "sudo $*" >> "${dir}/sudo.log"; exit 1`);
  options.dist?.(dist);
  options.home?.(home);
  const extraPath = typeof options.extraPath === "function" ? options.extraPath(home) : options.extraPath;
  // An empty file stands in for the terminal: opening it works, as /dev/tty does at one.
  const tty = join(dir, "terminal");
  if (options.terminal) writeFileSync(tty, options.ttyInput ?? "");
  {
    const env = { ...box.env, DL_NO_TELEMETRY: "1", SHELL: options.shell ?? "/bin/zsh", DL_NODE_DIST: "https://nodejs.example/dist", DL_TTY: options.terminal ? tty : join(dir, "no-terminal"), ...(options.terminal ? { DL_START: "1" } : {}), DL_SERVER_STATE: join(dir, "no-server-state"), DL_BUNDLES_PUBKEY: testKeys.publicKeyLine, ...options.env, ...options.envIn?.(dir), ...(extraPath ? { PATH: `${extraPath}:${box.env.PATH}` } : {}) };
    assertConfined(dir, env, home);
    const result = spawnSync("sh", [SCRIPT], { cwd: home, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const read = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : undefined;
    // The caller removes `dir` once it has read what it needs.
    const counts = () => installCounts(join(dir, "curl.log"));
    return { ...result, dir, home, env, read, counts, refused: box.refused(), npm: read(join(dir, "npm.log")), curl: read(join(dir, "curl.log")), sudo: read(join(dir, "sudo.log")) };
  }
}

/** A Node.js 24 download and its SHASUMS256.txt, as nodejs.org lays them out. */
function nodeDist(dist: string, options: { corrupt?: boolean; platform?: string; cantRun?: string } = {}): void {
  const name = `node-v24.22.1-${options.platform ?? "darwin-arm64"}`;
  const build = join(dist, "build");
  mkdirSync(join(build, name, "bin"), { recursive: true });
  const write = (file: string, body: string) => {
    writeFileSync(join(build, name, "bin", file), `#!/bin/sh\n${body}\n`);
    chmodSync(join(build, name, "bin", file), 0o755);
  };
  // cantRun: a Node that can't start here, saying so the way the system does.
  write("node", options.cantRun ? `echo "${options.cantRun}" >&2; exit 127` : 'case "$1" in -e) exit 0 ;; -v) echo v24.22.1 ;; *) echo 0.10.0 ;; esac');
  // What dl never uses, which the install drops: C headers and docs.
  mkdirSync(join(build, name, "include", "node"), { recursive: true });
  writeFileSync(join(build, name, "include", "node", "node.h"), "");
  writeFileSync(join(build, name, "CHANGELOG.md"), "");
  writeFileSync(join(build, name, "LICENSE"), "");
  write("npm", fakeNpm(dirname(dist), { before: `echo "own $*" >> "${dirname(dist)}/npm.log"` }));
  // Both archives nodejs.org has; the install takes the .tar.xz (half the size) when tar can unpack it.
  const sums = [`${"0".repeat(64)}  node-v24.22.1-linux-x64.tar.gz`];
  for (const [ext, flag] of [["tar.gz", "-czf"], ["tar.xz", "-cJf"]] as const) {
    const tarball = join(dist, `${name}.${ext}`);
    execFileSync("tar", [flag, tarball, "-C", build, name]);
    const sum = createHash("sha256").update(readFileSync(tarball)).digest("hex");
    sums.push(`${options.corrupt ? "f".repeat(64) : sum}  ${name}.${ext}`);
  }
  writeFileSync(join(dist, "SHASUMS256.txt"), `${sums.join("\n")}\n`);
}

/**
 * dl's prebuilt bundles as the release publishes them: dl-bundles.txt and one .tar.gz per
 * platform, holding lib/node_modules/directionallylocal as npm lays it out under --prefix.
 */
function bundleDist(dist: string, options: { platform?: string; node?: number; corrupt?: boolean; missing?: boolean; noSignature?: boolean; tamperList?: boolean } = {}): void {
  const platform = options.platform ?? "darwin-arm64";
  const file = `dl-0.14.0-${platform}.tar.gz`;
  const build = join(dist, "bundle-build");
  mkdirSync(join(build, "lib", "node_modules", "directionallylocal", "bin"), { recursive: true });
  writeFileSync(join(build, "lib", "node_modules", "directionallylocal", "bin", "directionallylocal.mjs"), "// dl from the bundle\n");
  const tarball = join(dist, file);
  execFileSync("tar", ["-czf", tarball, "-C", build, "lib"]);
  const sum = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  const bytes = statSync(tarball).size;
  if (options.missing) rmSync(tarball);
  const list = `# dl 0.14.0\nlinux-x64 dl-0.14.0-linux-x64.tar.gz ${"0".repeat(64)} 123 24\n${platform} ${file} ${options.corrupt ? "f".repeat(64) : sum} ${bytes} ${options.node ?? 24}\n`;
  writeFileSync(join(dist, "dl-bundles.txt"), list);
  if (!options.noSignature) {
    writeFileSync(join(dist, "dl-bundles.txt.minisig"), testKeys.signList(list));
    // A valid signature for the original list, then the list changed after signing.
    if (options.tamperList) writeFileSync(join(dist, "dl-bundles.txt"), list.replace("# dl 0.14.0", "# dl 0.14.0 tampered"));
  }
}

describe("install.sh on a laptop", () => {
  const cleanup: string[] = [];
  const run = (options: Parameters<typeof laptopInstall>[0] = {}) => {
    const result = laptopInstall(options);
    cleanup.push(result.dir);
    return result;
  };
  after(() => { for (const dir of cleanup) rmSync(dir, { recursive: true, force: true }); });

  it("on macOS, with a patched Node, installs dl into ~/.directionallylocal with no sudo and puts it on PATH", () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const root = join(result.home, ".directionallylocal");
    assert.match(result.npm ?? "", new RegExp(`^install -g --prefix ${root}/dl --cache ${root}/npm-cache --no-audit --no-fund --no-update-notifier --loglevel=info --ignore-scripts directionallylocal@latest$`, "m"), "no dependency's install script runs");
    assert.ok(!existsSync(join(root, "npm-cache")), "npm's cache for the install is removed afterwards");
    assert.equal(result.sudo, undefined, "no sudo");
    assert.doesNotMatch(result.curl ?? "", /nodejs/, "no Node download");
    assert.match(result.curl ?? "", /^-fsSL --proto =https --tlsv1\.2 https:\/\/dl\.new\/dl\/latest\/dl-bundles\.txt$/m, "it looked for a prebuilt bundle; there's none, so npm");
    const wrapper = result.read(join(root, "bin", "dl"))!;
    assert.match(wrapper, new RegExp(`exec "[^"]*/stubs/node" "${root}/dl/lib/node_modules/directionallylocal/bin/directionallylocal\\.mjs" "\\$@"`));
    assert.doesNotMatch(wrapper, /export PATH/, "the user's own Node: nothing added to PATH");
    assert.ok(existsSync(join(root, "bin", "directionallylocal")));
    assert.equal(result.read(join(result.home, ".zshrc")), `\n# Directionally Local (dl)\nexport PATH="${root}/bin:$PATH"\n`);
    assert.match(result.stdout, /ok Installing dl: dl 0\.10\.0 · in ~\/\.directionallylocal · 0:0\d\n\.\. Adding dl to your PATH\nok Adding dl to your PATH: in ~\/\.zshrc\n/);
    assert.match(result.stdout, /\n\n {2}Then run: source ~\/\.zshrc && dl\n {2}dl signs you in at dl\.new, then opens your own coding agent \(Claude Code, OpenCode, Cursor…\) on your plan\.\n$/, "no terminal: dl isn't started; this shell's PATH can't change: the one line that fixes it");
    assert.doesNotMatch(result.stdout, /Next time/, "not also the same advice a second way");
    assert.doesNotMatch(result.stdout, /sudo sh/, "the server hint is for Linux");
  });

  it("with npm, runs isolated-vm's install script alone, and only when its prebuilt binary doesn't load", () => {
    const prebuilt = run({ ivm: "loads" });
    assert.equal(prebuilt.status, 0, prebuilt.stderr);
    assert.doesNotMatch(prebuilt.npm ?? "", /run install|^in /m, "a prebuilt binary: nothing to build");
    assert.doesNotMatch(prebuilt.stdout, /Building native parts/);
    const built = run({ ivm: "builds" });
    assert.equal(built.status, 0, built.stderr);
    const root = join(built.home, ".directionallylocal");
    assert.match(built.npm ?? "", new RegExp(`^run install --cache ${root}/npm-cache --no-update-notifier --foreground-scripts\nin ${root}/dl/lib/node_modules/directionallylocal/node_modules/isolated-vm$`, "m"), "its own script, in its own folder");
    assert.match(built.stdout, /\.\. Building native parts \(one time, ~1 min\)\n/);
    assert.match(built.stdout, /ok Installing dl: dl 0\.10\.0/);
    assert.ok(!existsSync(join(root, "npm-cache")));
  });

  it("is safe to run again: one PATH line, DL_VERSION pins the version", () => {
    const first = laptopInstall({ env: { DL_VERSION: "0.10.0" } });
    cleanup.push(first.dir);
    assert.equal(first.status, 0, first.stderr);
    const againEnv = { ...first.env, DL_VERSION: "0.10.0", DL_TTY: join(first.dir, "no-terminal") };
    assertConfined(first.dir, againEnv, first.home);
    const again = spawnSync("sh", [SCRIPT], { cwd: first.home, env: againEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(again.status, 0, again.stderr);
    const rc = first.read(join(first.home, ".zshrc"))!;
    assert.equal(rc.match(/Directionally Local/g)?.length, 1);
    assert.match(first.read(join(first.dir, "npm.log"))!, /directionallylocal@0\.10\.0\n.*directionallylocal@0\.10\.0\n$/);
  });

  it("without a patched Node, installs Node.js 24 from nodejs.org into ~/.directionallylocal, checked against SHASUMS256.txt", () => {
    const result = run({ nodePatched: false, shell: "/bin/bash", dist: (dist) => nodeDist(dist) });
    assert.equal(result.status, 0, result.stderr);
    const root = join(result.home, ".directionallylocal");
    assert.match(result.curl ?? "", /nodejs\.example\/dist\/SHASUMS256\.txt[\s\S]*-o \S*\.directionallylocal\/node-v24\.22\.1-darwin-arm64\.tar\.xz\.download nodejs\.example\/dist\/node-v24\.22\.1-darwin-arm64\.tar\.xz|nodejs\.example\/dist\/node-v24\.22\.1-darwin-arm64\.tar\.xz -o/, "the .tar.xz, half the download");
    assert.doesNotMatch(result.curl ?? "", /\.tar\.gz/);
    assert.match(result.stdout, /\.\. Downloading Node\.js 24 \(1 MB\)\n/, "its size, from the download's Content-Length");
    assert.match(result.stdout, /ok Installing Node\.js 24: v24\.22\.1 · in ~\/\.directionallylocal\/node\n/);
    assert.match(result.npm ?? "", /^own install -g --prefix .*\.directionallylocal\/dl /m, "dl installed with its own Node's npm");
    const wrapper = result.read(join(root, "bin", "dl"))!;
    assert.match(wrapper, new RegExp(`export PATH="${root}/node/bin:\\$PATH"\nexec "${root}/node/bin/node" `), "its own Node, on PATH for dl only");
    assert.ok(existsSync(join(root, "node", "bin", "node")));
    assert.ok(!lstatSync(join(root, "node")).isSymbolicLink(), "one copy of Node, in node itself");
    assert.deepEqual(readdirSync(root).sort(), ["bin", "dl", "node"], "no versioned Node directory, download or npm cache beside it");
    assert.deepEqual(readdirSync(join(root, "node")).sort(), ["LICENSE", "bin"], "no C headers or docs");
    assert.match(result.read(join(result.home, ".bash_profile")) ?? "", /export PATH=".*\.directionallylocal\/bin:\$PATH"/, "bash on macOS reads .bash_profile");
  });

  it("refuses a Node.js download whose checksum doesn't match", () => {
    const result = run({ nodePatched: false, dist: (dist) => nodeDist(dist, { corrupt: true }) });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /the Node\.js download didn't match its checksum/);
    assert.ok(!existsSync(join(result.home, ".directionallylocal", "node")));
    assert.equal(result.npm, undefined);
  });

  it("on Linux as a user is a laptop too, with no server pitch", () => {
    const result = run({ os: "Linux", shell: "/usr/bin/fish" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.sudo, undefined);
    assert.doesNotMatch(result.stdout, /For a server instead|sudo sh/);
    assert.match(result.read(join(result.home, ".config", "fish", "conf.d", "directionallylocal.fish")) ?? "", /set -gx PATH ".*\.directionallylocal\/bin" \$PATH/);
  });

  it("with dl already on PATH and DL_NO_MODIFY_PATH=1, touches no startup file and prints no fallback", () => {
    // DL_HOME elsewhere, but still inside the test's temp root.
    const result = run({ envIn: (root) => ({ DL_NO_MODIFY_PATH: "1", DL_HOME: join(root, "dl-here") }) });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!existsSync(join(result.home, ".zshrc")));
    assert.ok(existsSync(join(result.dir, "dl-here", "bin", "dl")));
    assert.match(result.stdout, new RegExp(`dl isn't on your PATH\\. To use it, run: export PATH="${result.dir}/dl-here/bin:\\$PATH"\n`), "not on PATH yet, and no startup file says so");
    const onPath = run({ envIn: (root) => ({ DL_NO_MODIFY_PATH: "1", DL_HOME: join(root, "dl-there") }), extraPath: (home) => join(home, "..", "dl-there", "bin") });
    assert.equal(onPath.status, 0, onPath.stderr);
    assert.doesNotMatch(onPath.stdout, /new terminal|PATH|source/);
    assert.match(onPath.stdout, /Then type: dl\n {2}dl signs you in at dl\.new, then opens your own coding agent \(Claude Code, OpenCode, Cursor…\) on your plan\.\n$/);
  });

  it("with a startup file it can't write (read-only, Nix, home-manager), still installs and says the line to add", () => {
    // ZDOTDIR naming a file (in the test's temp root): no .zshrc can be made under it, for root as well.
    const blocked = run({ envIn: (root) => ({ ZDOTDIR: join(root, "not-a-directory") }), home: (home) => writeFileSync(join(home, "..", "not-a-directory"), "") });
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.ok(existsSync(join(blocked.home, ".directionallylocal", "bin", "dl")), "dl is installed");
    // The lines to paste say $HOME, not the home directory itself (~ isn't expanded in quotes).
    const line = 'export PATH="$HOME/.directionallylocal/bin:$PATH"';
    assert.ok(blocked.stdout.includes(`Couldn't write to ${join(blocked.dir, "not-a-directory", ".zshrc")}`), blocked.stdout);
    assert.ok(blocked.stdout.includes(`Add this to your shell startup file yourself: ${line}\n`), blocked.stdout);
    assert.ok(blocked.stdout.includes(`dl isn't on your PATH. To use it, run: ${line}\n`), "and how to use it in this terminal, not a source of a file it never wrote");
    assert.doesNotMatch(blocked.stdout, /source ~\/\.zshrc|Added dl to your PATH/);
    assert.equal(blocked.stderr, "");

    const readOnly = run({ home: (home) => { writeFileSync(join(home, ".zshrc"), "# managed elsewhere\n"); chmodSync(join(home, ".zshrc"), 0o444); } });
    assert.equal(readOnly.status, 0, readOnly.stderr);
    if (process.getuid?.() !== 0) {
      assert.equal(readOnly.read(join(readOnly.home, ".zshrc")), "# managed elsewhere\n");
      assert.match(readOnly.stdout, /Add this to your shell startup file yourself: export PATH=/);
    }
  });

  it("ends with dl claude, dl codex… for the agents found, without starting dl", () => {
    const agents = "dl claude\tuse your tokens in Claude Code\ndl autopilot\tuse your tokens in Autopilot, our own coding agent\n";
    const result = laptopInstall({ terminal: true, agents, env: { DL_START: "" } });
    cleanup.push(result.dir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.read(join(result.dir, "started.log")), undefined, "dl isn't started");
    assert.match(result.read(join(result.dir, "agents.log")) ?? "", /agents --plain\n$/);
    assert.match(result.stdout, /\n\n {2}First, in this terminal: source ~\/\.zshrc\n {2}New terminals don't need it\.\n\n {2}To start, type:\n {4}dl claude {6}use your tokens in Claude Code\n {4}dl autopilot {3}use your tokens in Autopilot, our own coding agent\n {2}The first one signs you in at dl\.new\.\n$/);
    assert.doesNotMatch(result.stdout, /Then run:|Then type:|Next time/);
    // Already on PATH: no extra line first.
    const onPath = laptopInstall({ agents, env: { DL_START: "" }, extraPath: (home) => join(home, ".directionallylocal", "bin") });
    cleanup.push(onPath.dir);
    assert.match(onPath.stdout, /\n\n {2}To start, type:\n {4}dl claude/);
    assert.doesNotMatch(onPath.stdout, /First, in this terminal/);
    // DL_NO_START=1 (dl.new/continue starts dl itself): the one line, not the list.
    const continued = laptopInstall({ agents, env: { DL_NO_START: "1" } });
    cleanup.push(continued.dir);
    assert.equal(continued.read(join(continued.dir, "agents.log")), undefined);
    assert.match(continued.stdout, /Then run: source ~\/\.zshrc && dl\n/);
  });

  it("with DL_START=1 at a terminal, ends by starting dl in the folder it ran from", () => {
    const result = laptopInstall({ terminal: true });
    cleanup.push(result.dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.read(join(result.dir, "started.log")) ?? "", new RegExp(`^dl .*directionallylocal\\.mjs in ${result.home}\n$`));
    assert.doesNotMatch(result.stdout, /Then type: dl/);
    assert.doesNotMatch(result.stdout, /opens your own coding agent/, "dl starts here and says it itself");
    // Back at the shell it was piped from, whose PATH it couldn't change: the line that fixes it, last.
    assert.match(result.stdout, /To use dl in this terminal, run: source ~\/\.zshrc\n$/);
    assert.match(result.stdout, /\n {2}Next time, open a new terminal or run: source ~\/\.zshrc\n/, "for later terminals, before dl starts");
    assert.doesNotMatch(result.stdout, /Then run:/);
    const skipped = laptopInstall({ terminal: true, env: { DL_NO_START: "1" } });
    cleanup.push(skipped.dir);
    assert.equal(skipped.read(join(skipped.dir, "started.log")), undefined);
    // DL_NO_START=1 (as dl.new/continue does before starting dl itself): one line, not two saying the same.
    assert.match(skipped.stdout, /\n\n {2}Then run: source ~\/\.zshrc && dl\n {2}dl signs you in at dl\.new, then opens your own coding agent \(Claude Code, OpenCode, Cursor…\) on your plan\.\n$/);
    assert.doesNotMatch(skipped.stdout, /Next time/);
  });

  it("keeps where the install started for dl's first try-key source (ENG-963)", () => {
    const result = run({ env: { DL_UTM_SOURCE: "Blog", DL_UTM_MEDIUM: "Post", DL_UTM_CAMPAIGN: "cheapest-llm-for-coding", DL_UTM_CONTENT: "Hero", DL_REFERRER: "WWW.Luma.com", DL_INSTALL_VIA: "home", DL_REFERRAL: "Octo-Cat" } });
    assert.equal(result.status, 0, result.stderr);
    const kept = join(result.home, ".config", "directionallylocal", "pending-source");
    assert.equal(result.read(kept), "utm_source=blog\nutm_medium=post\nutm_campaign=cheapest-llm-for-coding\nutm_content=hero\nreferrer=luma.com\nvia=home\nreferral=octo-cat\n");
    assert.equal(statSync(kept).mode & 0o777, 0o600);

    // Invalid values are dropped; when nothing valid is left no file is written.
    const bad = run({ env: { DL_UTM_SOURCE: "Bad Tag!", DL_UTM_CAMPAIGN: "a".repeat(65), DL_REFERRER: "https://evil.example/path", DL_INSTALL_VIA: "other", DL_REFERRAL: "-octo" } });
    assert.equal(bad.status, 0, bad.stderr);
    assert.ok(!existsSync(join(bad.home, ".config", "directionallylocal", "pending-source")));
    const plain = run();
    assert.equal(plain.status, 0, plain.stderr);
    assert.ok(!existsSync(join(plain.home, ".config", "directionallylocal", "pending-source")));

    // What is kept first stays: an earlier first touch is not replaced by a later install.
    const second = run({ env: { DL_UTM_SOURCE: "blog", DL_UTM_CAMPAIGN: "new" }, home: (home) => { mkdirSync(join(home, ".config", "directionallylocal"), { recursive: true }); writeFileSync(join(home, ".config", "directionallylocal", "pending-source"), "utm_source=luma\n"); } });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.read(join(second.home, ".config", "directionallylocal", "pending-source")), "utm_source=luma\n");
  });

  it("from an invite link, starts dl with DL_REFERRAL and keeps the code for a later sign-in", () => {
    const result = run({ terminal: true, env: { DL_REFERRAL: "Octo-Cat" } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.read(join(result.dir, "referral.log")), "octo-cat\n", "dl gets the code, lowercased");
    const kept = join(result.home, ".config", "directionallylocal", "pending-referral");
    assert.equal(result.read(kept), "octo-cat\n");
    assert.equal(statSync(kept).mode & 0o777, 0o600);

    // Without a terminal dl isn't started; the kept code is what credits the sign-in later.
    const later = run({ env: { DL_REFERRAL: "octo" } });
    assert.equal(later.status, 0, later.stderr);
    assert.equal(later.read(join(later.dir, "referral.log")), undefined);
    assert.equal(later.read(join(later.home, ".config", "directionallylocal", "pending-referral")), "octo\n");

    // A code kept already stays: the first link is the one credited.
    const second = run({ terminal: true, env: { DL_REFERRAL: "other" }, home: (home) => { mkdirSync(join(home, ".config", "directionallylocal"), { recursive: true }); writeFileSync(join(home, ".config", "directionallylocal", "pending-referral"), "octo\n"); } });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.read(join(second.home, ".config", "directionallylocal", "pending-referral")), "octo\n");
    assert.equal(second.read(join(second.dir, "referral.log")), "other\n", "this run still passes its own code on");
  });

  it("ignores a DL_REFERRAL that isn't a GitHub username, and passes nothing on without one", () => {
    for (const bad of ["-octo", "octo cat", "a".repeat(40), "$(id)"]) {
      const result = run({ terminal: true, env: { DL_REFERRAL: bad } });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Ignoring DL_REFERRAL: an invite code is a GitHub username\./);
      assert.equal(result.read(join(result.dir, "referral.log")), "unset\n", bad);
      assert.ok(!existsSync(join(result.home, ".config", "directionallylocal", "pending-referral")));
    }
    const plain = run({ terminal: true });
    assert.equal(plain.read(join(plain.dir, "referral.log")), "unset\n");
    assert.doesNotMatch(plain.stdout, /DL_REFERRAL/);
    assert.ok(!existsSync(join(plain.home, ".config", "directionallylocal", "pending-referral")));
  });

  it("from a personal install command (dl.new/i/CODE), starts dl with DL_INSTALL_CODE and keeps it for dl's next start", () => {
    const code = "AbCdEfGhIjKlMnOpQrStUvWxYz0";
    const result = run({ terminal: true, env: { DL_INSTALL_CODE: code } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.read(join(result.dir, "install-code.log")), `${code}\n`);
    const kept = join(result.home, ".config", "directionallylocal", "pending-install-code");
    assert.equal(result.read(kept), `${code}\n`);
    assert.equal(statSync(kept).mode & 0o777, 0o600);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(code), "never printed");
    // Not a code from dl.new: ignored, with one line, and nothing kept or passed on.
    for (const bad of ["short", "$(id)aaaaaaaaaaaaaaaaaaaaaaa", "a".repeat(65)]) {
      const ignored = run({ terminal: true, env: { DL_INSTALL_CODE: bad } });
      assert.equal(ignored.status, 0, ignored.stderr);
      assert.match(ignored.stdout, /Ignoring DL_INSTALL_CODE: it isn't a code from dl\.new\./);
      assert.equal(ignored.read(join(ignored.dir, "install-code.log")), "unset\n", bad);
      assert.ok(!existsSync(join(ignored.home, ".config", "directionallylocal", "pending-install-code")));
    }
  });

  it("links dl into ~/.local/bin when this shell has it on PATH, so dl works in the same terminal", () => {
    const localBin = (home: string) => join(home, ".local", "bin");
    const result = run({ os: "Linux", shell: "/bin/bash", terminal: true, home: (home) => mkdirSync(localBin(home), { recursive: true }), extraPath: localBin });
    assert.equal(result.status, 0, result.stderr);
    const root = join(result.home, ".directionallylocal");
    assert.equal(readlinkSync(join(localBin(result.home), "dl")), join(root, "bin", "dl"));
    assert.equal(readlinkSync(join(localBin(result.home), "directionallylocal")), join(root, "bin", "directionallylocal"));
    assert.match(result.stdout, /ok Linking dl into ~\/\.local\/bin: works in this terminal too\n/);
    assert.doesNotMatch(result.stdout, /source|new terminal/, "nothing to do");
    assert.match(result.read(join(result.home, ".bashrc")) ?? "", /export PATH=".*\.directionallylocal\/bin:\$PATH"/, "new shells get it from .bashrc as before");

    // Not on PATH (Ubuntu adds ~/.local/bin only when it exists at login): no link, the reminder instead.
    const notOnPath = run({ os: "Linux", shell: "/bin/bash", terminal: true, home: (home) => mkdirSync(localBin(home), { recursive: true }) });
    assert.equal(notOnPath.status, 0, notOnPath.stderr);
    assert.ok(!existsSync(join(localBin(notOnPath.home), "dl")));
    assert.match(notOnPath.stdout, /Next time, open a new terminal or run: source ~\/\.bashrc\n/);
    assert.match(notOnPath.stdout, /To use dl in this terminal, run: source ~\/\.bashrc\n$/);

    // Someone else's dl there stays; the reminder instead.
    const taken = run({ os: "Linux", shell: "/bin/bash", home: (home) => { mkdirSync(localBin(home), { recursive: true }); writeFileSync(join(localBin(home), "dl"), "#!/bin/sh\n"); }, extraPath: localBin });
    assert.equal(taken.status, 0, taken.stderr);
    assert.equal(readFileSync(join(localBin(taken.home), "dl"), "utf8"), "#!/bin/sh\n");
    assert.match(taken.stdout, /Then run: source ~\/\.bashrc && dl\n {2}dl signs you in at dl\.new, then opens your own coding agent \(Claude Code, OpenCode, Cursor…\) on your plan\.\n$/);
  });

  it("for sh, says . ~/.profile (sh has no source)", () => {
    const result = run({ os: "Linux", shell: "/bin/sh" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Then run: \. ~\/\.profile && dl\n {2}dl signs you in at dl\.new, then opens your own coding agent \(Claude Code, OpenCode, Cursor…\) on your plan\.\n$/);
  });

  it("only ever adds the PATH line to a startup file: no provider or dl keys", () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const candidates = [".zshrc", ".bashrc", ".bash_profile", ".profile", join(".config", "fish", "conf.d", "directionallylocal.fish")];
    const forbidden = ["ANTHROPIC_", "OPENAI_", "DL_API_KEY", "dl_ak_", "export ANTHROPIC", "set -gx ANTHROPIC", "set -gx OPENAI"];
    for (const rel of candidates) {
      const text = result.read(join(result.home, rel));
      if (text === undefined) continue;
      for (const needle of forbidden) assert.ok(!text.includes(needle), `${rel} must not contain ${needle}`);
      const lines = text.split("\n").filter((line) => line.trim() !== "");
      assert.equal(lines.length, 2, `${rel}: only the marker and one PATH line`);
      assert.equal(lines[0], "# Directionally Local (dl)", `${rel}: the marker first`);
      assert.match(lines[1]!, /^(export PATH=".*\.directionallylocal\/bin:\$PATH"|set -gx PATH ".*\.directionallylocal\/bin" \$PATH)$/, `${rel}: one PATH line`);
    }
    // The sandbox home starts empty, so the only startup file is the one install.sh made.
    assert.equal(result.read(join(result.home, ".zshrc")), `\n# Directionally Local (dl)\nexport PATH="${join(result.home, ".directionallylocal", "bin")}:$PATH"\n`);
  });

  it("for sh, writes the one marker+PATH pair into ~/.profile", () => {
    const result = run({ os: "Linux", shell: "/bin/sh" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.read(join(result.home, ".profile")), `\n# Directionally Local (dl)\nexport PATH="${join(result.home, ".directionallylocal", "bin")}:$PATH"\n`);
    assert.ok(!existsSync(join(result.home, ".zshrc")), "sh reads .profile, not .zshrc");
  });

  it("honours a valid ZDOTDIR: writes .zshrc there, not in $HOME", () => {
    const result = run({ envIn: (root) => ({ ZDOTDIR: join(root, "zdot") }), home: (home) => mkdirSync(join(home, "..", "zdot"), { recursive: true }) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.read(join(result.dir, "zdot", ".zshrc")), `\n# Directionally Local (dl)\nexport PATH="${join(result.home, ".directionallylocal", "bin")}:$PATH"\n`);
    assert.ok(!existsSync(join(result.home, ".zshrc")), "ZDOTDIR moves .zshrc out of $HOME");
  });

  it("passes on dl's exit code, after the reminder", () => {
    const result = run({ terminal: true, dlExit: 3 });
    assert.equal(result.status, 3);
    assert.match(result.stdout, /To use dl in this terminal, run: source ~\/\.zshrc\n$/);
  });

  it("replaces an earlier install's Node link and versioned directory with one node directory", () => {
    const result = run({
      nodePatched: false,
      dist: (dist) => nodeDist(dist),
      home: (home) => {
        // As earlier versions of this script left it, with a Node that's now too old.
        const root = join(home, ".directionallylocal");
        mkdirSync(join(root, "node-v24.10.0-darwin-arm64", "bin"), { recursive: true });
        writeFileSync(join(root, "node-v24.10.0-darwin-arm64", "bin", "node"), "#!/bin/sh\nexit 1\n");
        chmodSync(join(root, "node-v24.10.0-darwin-arm64", "bin", "node"), 0o755);
        symlinkSync(join(root, "node-v24.10.0-darwin-arm64"), join(root, "node"));
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const root = join(result.home, ".directionallylocal");
    assert.ok(!lstatSync(join(root, "node")).isSymbolicLink());
    assert.deepEqual(readdirSync(root).sort(), ["bin", "dl", "node"]);
  });

  it("at a terminal, a download's spinner says \"Pulling up a chair…\" with the size and time after it; plain lines keep the step's name", () => {
    const script = readFileSync(SCRIPT, "utf8");
    assert.match(script, /^CHAIR="Pulling up a chair…"$/m);
    // Both kinds of download: a curl download (Node.js, the dl bundle) and npm's.
    assert.match(script, /watch_download\(\) \{\n {2}if \[ -n "\$FANCY" \]; then LABEL=\$CHAIR; fi\n/);
    assert.match(script, /if \[ -n "\$FANCY" \]; then LABEL=\$CHAIR; else LABEL="Downloading dl"; fi/);
    // The spinner's line: the label, then the detail ("45% · 14 of 31 MB") and the clock.
    assert.ok(script.includes(`printf '\\r\\033[2K  \\033[36m%s\\033[0m %-33s\\033[2m%s%s\\033[0m' "$(frame "$tick")" "$LABEL" "\${DETAIL:+$DETAIL · }" "$(clock "$elapsed")"`));
    // A failure names the download, not the spinner's words.
    assert.match(script, /if \[ "\$LABEL" = "\$CHAIR" \]; then LABEL=\$STEP; fi/);
  });

  it("shows what the install is doing: downloading, setting up dl, building native parts, and a hint on a slow network", () => {
    // npm's --loglevel=info lines, as the install reads them; a phase lasts long enough to be seen.
    const npmOutput = [
      'echo "npm http fetch GET 200 https://registry.npmjs.org/autopilot-ai 80ms (cache miss)" >&2',
      'echo "npm http fetch GET 200 https://registry.npmjs.org/autopilot-ai/-/autopilot-ai-3.7.0.tgz 90ms (cache miss)" >&2',
      'echo "npm http fetch GET 200 https://registry.npmjs.org/ink/-/ink-7.1.1.tgz 90ms (cache miss)" >&2',
      "sleep 2",
      'echo "npm info run isolated-vm@6.2.0 install node_modules/isolated-vm node-gyp-build || node-gyp rebuild" >&2',
      "sleep 1.5",
      'echo "gyp info it worked if it ends with ok" >&2',
      "sleep 1.5",
    ].join("\n");
    const result = run({ npmOutput, env: { DL_SLOW_AFTER: "1" } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\.\. Installing dl\n {3}Downloading dl(: \S.*)? \(0:00\)\n {3}Slow network\? This downloads about 5 MB\. It keeps going; press Ctrl\+C to stop\.\n {3}Setting up dl \(0:0\d\)\n {3}Building native parts \(one time, ~1 min\) \(0:0\d\)\nok Installing dl: /);
    assert.equal(result.stdout.match(/Slow network/g)?.length, 1, "the hint once");

    // A quick install: no hint, and no build step when nothing is compiled.
    const quick = run({ npmOutput: npmOutput.replace(/^echo "gyp.*$/m, "").replace(/sleep \S+/g, "sleep 1.1") });
    assert.equal(quick.status, 0, quick.stderr);
    assert.doesNotMatch(quick.stdout, /Slow network|Building native parts/);
    assert.match(quick.stdout, /Setting up dl/);
  });

  it("installs dl from the prebuilt bundle for this computer: one download, its size shown, checked against its SHA-256", () => {
    const result = run({ dist: (dist) => bundleDist(dist) });
    assert.equal(result.status, 0, result.stderr);
    const root = join(result.home, ".directionallylocal");
    assert.equal(result.npm, undefined, "no npm");
    assert.match(result.curl ?? "", /^-fsSL --proto =https --tlsv1\.2 https:\/\/dl\.new\/dl\/latest\/dl-bundles\.txt\n-fsSL --proto =https --tlsv1\.2 https:\/\/dl\.new\/dl\/latest\/dl-bundles\.txt\.minisig\n-fsSL --proto =https --tlsv1\.2 https:\/\/dl\.new\/dl\/0\.14\.0\/dl-0\.14\.0-darwin-arm64\.tar\.gz -o /m, "the list, its signature, then this computer's bundle (its size is in the list)");
    assert.equal(result.read(join(root, "dl", "lib", "node_modules", "directionallylocal", "bin", "directionallylocal.mjs")), "// dl from the bundle\n");
    assert.match(result.read(join(root, "bin", "dl")) ?? "", /directionallylocal\.mjs" "\$@"/);
    assert.deepEqual(readdirSync(root).sort(), ["bin", "dl"], "no download or unpacking directory left");
    assert.match(result.stdout, /\.\. Installing dl\n\.\. Downloading dl \(1 MB\)\n(.*\n)*\.\. Unpacking dl\nok Installing dl: dl 0\.10\.0 · in ~\/\.directionallylocal · 0:0\d\n/);

    // DL_VERSION picks that version's list.
    const pinned = run({ dist: (dist) => bundleDist(dist), env: { DL_VERSION: "0.14.0" } });
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.match(pinned.curl ?? "", /^-fsSL --proto =https --tlsv1\.2 https:\/\/dl\.new\/dl\/0\.14\.0\/dl-bundles\.txt$/m);
    assert.equal(pinned.npm, undefined);
  });

  it("falls back to npm with a warning when the tarball doesn't match the signed list, the list's signature is missing or doesn't verify", () => {
    const entry = (result: ReturnType<typeof run>) => result.read(join(result.home, ".directionallylocal", "dl", "lib", "node_modules", "directionallylocal", "bin", "directionallylocal.mjs"));
    const corrupt = run({ dist: (dist) => bundleDist(dist, { corrupt: true }) });
    assert.equal(corrupt.status, 0, corrupt.stderr);
    assert.match(corrupt.stdout, /The prebuilt download didn't work \(it didn't match the signed list's checksum\); installing with npm instead\./);
    assert.match(corrupt.npm ?? "", /^install -g /m, "npm install ran");
    assert.ok(!existsSync(join(corrupt.home, ".directionallylocal", "dl-0.14.0-darwin-arm64.tar.gz.download")), "the bad download is removed");
    assert.equal(entry(corrupt), "// dl\n", "dl came from npm, never the unverified tarball");

    const tampered = run({ dist: (dist) => bundleDist(dist, { tamperList: true }) });
    assert.equal(tampered.status, 0, tampered.stderr);
    assert.match(tampered.stdout, /The prebuilt download didn't work \(its signature didn't verify\); installing with npm instead\./);
    assert.match(tampered.npm ?? "", /^install -g /m, "npm install ran");
    assert.doesNotMatch(tampered.curl ?? "", /\.tar\.gz/, "no tarball downloaded");
    assert.equal(entry(tampered), "// dl\n", "dl came from npm");

    const unsigned = run({ dist: (dist) => bundleDist(dist, { noSignature: true }) });
    assert.equal(unsigned.status, 0, unsigned.stderr);
    assert.match(unsigned.stdout, /The prebuilt download didn't work \(its signature is missing\); installing with npm instead\./);
    assert.match(unsigned.npm ?? "", /^install -g /m, "npm install ran");
    assert.doesNotMatch(unsigned.curl ?? "", /\.tar\.gz/, "no tarball downloaded");
    assert.equal(entry(unsigned), "// dl\n", "dl came from npm");
  });

  it("falls back to npm when the bundle isn't there or isn't for this computer", () => {
    const missing = run({ dist: (dist) => bundleDist(dist, { missing: true }) });
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stdout, /The prebuilt download didn't work \(the download didn't finish\); installing with npm instead\./);
    assert.match(missing.npm ?? "", /^install -g /m);

    // Quietly npm: no bundle for this platform, or one built for another Node.js major version.
    for (const bundle of [{ platform: "darwin-x64" }, { node: 22 }]) {
      const other = run({ dist: (dist) => bundleDist(dist, bundle) });
      assert.equal(other.status, 0, other.stderr);
      assert.match(other.npm ?? "", /^install -g /m, JSON.stringify(bundle));
      assert.doesNotMatch(other.stdout, /prebuilt/);
      assert.doesNotMatch(other.curl ?? "", /\.tar\.gz/);
    }

    // DL_PACKAGE (a local build) and DL_NO_BUNDLE=1 don't look for one.
    for (const env of [{ DL_PACKAGE: "/tmp/directionallylocal-0.14.0.tgz" }, { DL_NO_BUNDLE: "1" }] as Record<string, string>[]) {
      const skipped = run({ dist: (dist) => bundleDist(dist), env });
      assert.equal(skipped.status, 0, skipped.stderr);
      assert.equal(skipped.curl, undefined, JSON.stringify(env));
      assert.match(skipped.npm ?? "", /^install -g /m);
    }
  });

  it("refuses root on macOS, and fails clearly when npm does", () => {
    const root = run({ uid: 0 });
    assert.equal(root.status, 1);
    assert.match(root.stderr, /run it as yourself, without sudo/);
    const failed = run({ npmFails: true });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /npm ERR! 404[\s\S]*directionallylocal: installing directionallylocal@latest failed/);
    assert.doesNotMatch(failed.stderr, /npm http fetch/, "the error, without npm's progress lines");
  });

  it("on Linux without a patched Node, gets nodejs.org's Linux build for this CPU", () => {
    const result = run({ os: "Linux", machine: "aarch64", nodePatched: false, dist: (dist) => nodeDist(dist, { platform: "linux-arm64" }) });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.curl ?? "", /nodejs\.example\/dist\/node-v24\.22\.1-linux-arm64\.tar\.(xz|gz)/);
    assert.match(result.stdout, /ok Installing Node\.js 24: v24\.22\.1/);
  });

  it("stops before any download on Android (Termux), 32-bit ARM, or a glibc too old for Node.js 24, saying what to do", () => {
    const dist = (d: string) => nodeDist(d, { platform: "linux-arm64" });
    const termux = run({ os: "Linux", machine: "aarch64", nodePatched: false, dist, env: { TERMUX_VERSION: "0.118.1" }, envIn: (root) => ({ PREFIX: join(root, "data/data/com.termux/files/usr") }) });
    assert.equal(termux.status, 1);
    assert.match(termux.stderr, /Android \(Termux\) can't run dl directly[\s\S]*pkg install proot-distro && proot-distro install ubuntu && proot-distro login ubuntu/);
    assert.equal(run({ os: "Linux", machine: "aarch64", android: true, dist }).status, 1, "Termux's uname says Android");
    // A Raspberry Pi 4 or 5 on 32-bit Raspberry Pi OS: a 64-bit kernel, so uname says aarch64.
    const pi = run({ os: "Linux", machine: "aarch64", nodePatched: false, dist, getconf: { LONG_BIT: "32" } });
    assert.equal(pi.status, 1);
    assert.match(pi.stderr, /64-bit processor running a 32-bit system[\s\S]*64-bit Raspberry Pi OS/);
    for (const machine of ["armv7l", "armv6l", "armv8l"]) {
      const arm = run({ os: "Linux", machine, nodePatched: false, dist });
      assert.equal(arm.status, 1);
      assert.match(arm.stderr, new RegExp(`32-bit ARM \\(${machine}\\)[\\s\\S]*64-bit Raspberry Pi OS`));
    }
    const old = run({ os: "Linux", machine: "aarch64", nodePatched: false, dist, getconf: { GNU_LIBC_VERSION: "glibc 2.27" } });
    assert.equal(old.status, 1);
    assert.match(old.stderr, /Node\.js 24 needs glibc 2\.28 or newer, and this system has 2\.27/);
    for (const result of [termux, pi, old]) {
      assert.doesNotMatch(result.curl ?? "", /nodejs\.example/, "nothing downloaded");
      assert.ok(!existsSync(join(result.home, ".directionallylocal", "node")));
    }
    // A patched Node already on PATH is used as before: the glibc check is only for the download.
    assert.equal(run({ os: "Linux", machine: "aarch64", getconf: { GNU_LIBC_VERSION: "glibc 2.27" } }).status, 0);
  });

  it("when the Node.js download can't start here, says why and how to fix it, and doesn't keep it", () => {
    const glibc = run({ os: "Linux", machine: "aarch64", nodePatched: false, dist: (d) => nodeDist(d, { platform: "linux-arm64", cantRun: "node: /lib/aarch64-linux-gnu/libc.so.6: version GLIBC_2.28 not found (required by node)" }) });
    assert.equal(glibc.status, 1);
    assert.match(glibc.stderr, /Node\.js 24 doesn't run on this system: it needs glibc 2\.28 or newer/);
    const other = run({ os: "Linux", machine: "aarch64", nodePatched: false, dist: (d) => nodeDist(d, { platform: "linux-arm64", cantRun: "sh: 1: node: not found" }) });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /Node\.js 24 from nodejs\.org doesn't run on this computer \(Linux aarch64: node: not found\)\. Install Node\.js 22\.23\.4\+ or 24\.22\.1\+ yourself/);
    assert.doesNotMatch(other.stderr, /CVE/, "not mistaken for a Node without the fix");
    for (const result of [glibc, other]) assert.ok(!existsSync(join(result.home, ".directionallylocal", "node")), "the Node that can't run is removed");
  });

  it("DL_MODE must be server or laptop", () => {
    const result = run({ env: { DL_MODE: "desktop" } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /DL_MODE is server or laptop \(got desktop\)/);
  });
});

describe("install.sh: the anonymous install count", () => {
  const cleanup: string[] = [];
  const run = (options: Parameters<typeof laptopInstall>[0] = {}) => {
    const result = laptopInstall({ ...options, env: { DL_NO_TELEMETRY: "", ...options.env } });
    cleanup.push(result.dir);
    return result;
  };
  after(() => { for (const dir of cleanup) rmSync(dir, { recursive: true, force: true }); });

  it("sends one count when a laptop install finishes: only allowlisted values, in the background, printing nothing", () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const counts = result.counts();
    assert.equal(counts.length, 1);
    const { installId, ...rest } = counts[0]!.body;
    assert.match(String(installId), /^[0-9a-f]{32}$/);
    assert.deepEqual(rest, { os: "darwin", arch: "arm64", mode: "laptop", dlVersion: "0.10.0", result: "ok", via: "run" });
    assert.equal(result.read(join(result.home, ".config", "directionallylocal", "install-id")), `${installId}\n`);
    assert.equal(statSync(join(result.home, ".config", "directionallylocal", "install-id")).mode & 0o777, 0o600);
    assert.match(counts[0]!.args, /^-fsS --proto =https --tlsv1\.2 -m 3 -X POST -H Content-Type: application\/json -d \{/);
    assert.doesNotMatch(result.stdout + result.stderr, /telemetry|free\.directionallylocal|anonymous|count/i);
  });

  it("says which page it came from (DL_INSTALL_VIA from dl.new), and run for anything else", () => {
    assert.equal(run({ env: { DL_INSTALL_VIA: "invite" } }).counts()[0]!.body.via, "invite");
    assert.equal(run({ env: { DL_INSTALL_VIA: "continue" } }).counts()[0]!.body.via, "continue");
    assert.equal(run({ env: { DL_INSTALL_VIA: "evil\",\"x\":\"1" } }).counts()[0]!.body.via, "run");
  });

  it("counts a failed install with the step it failed at, and still fails the same way", () => {
    const npm = run({ npmFails: true });
    assert.equal(npm.status, 1);
    const { installId, ...rest } = npm.counts()[0]!.body;
    assert.match(String(installId), /^[0-9a-f]{32}$/);
    assert.deepEqual(rest, { os: "darwin", arch: "arm64", mode: "laptop", dlVersion: "", result: "failed", failedStep: "install_dl", via: "run" });
    const node = run({ nodePatched: false, dist: (dist) => nodeDist(dist, { corrupt: true }) });
    assert.equal(node.status, 1);
    assert.equal(node.counts()[0]!.body.failedStep, "node");
    const root = run({ uid: 0 });
    assert.equal(root.status, 1);
    assert.equal(root.counts()[0]!.body.failedStep, "preflight");
  });

  it("says why a step failed, when it knows, as one word from a fixed list", () => {
    const why = (options: Parameters<typeof laptopInstall>[0]) => {
      const result = run({ os: "Linux", machine: "aarch64", nodePatched: false, ...options });
      assert.equal(result.status, 1);
      const body = result.counts()[0]!.body;
      return [body.failedStep, body.failedReason];
    };
    const dist = (d: string) => nodeDist(d, { platform: "linux-arm64" });
    assert.deepEqual(why({ dist, env: { TERMUX_VERSION: "0.118.1" } }), ["preflight", "termux"]);
    assert.deepEqual(why({ dist, getconf: { LONG_BIT: "32" } }), ["preflight", "arm32"]);
    assert.deepEqual(why({ dist, getconf: { GNU_LIBC_VERSION: "glibc 2.17" } }), ["node", "glibc"]);
    assert.deepEqual(why({ dist: (d) => nodeDist(d, { platform: "linux-arm64", corrupt: true }) }), ["node", "checksum"]);
    assert.deepEqual(why({ dist: (d) => nodeDist(d, { platform: "linux-arm64", cantRun: "cannot execute binary file" }) }), ["node", "run"]);
    assert.deepEqual(why({}), ["node", "fetch"], "nodejs.org not reachable");
    // A failure it has no word for sends the step alone.
    const npm = run({ npmFails: true });
    assert.equal(npm.counts()[0]!.body.failedReason, undefined);
  });

  it("maps the progress phases onto the same steps: the Node.js download is node, npm's phases are install_dl", () => {
    // The Node.js download itself fails (shown as "Downloading Node.js 24"): node.
    const download = run({ nodePatched: false, dist: (dist) => { nodeDist(dist); rmSync(join(dist, "node-v24.22.1-darwin-arm64.tar.xz")); } });
    assert.equal(download.status, 1);
    assert.match(download.stderr, /downloading https:\/\/nodejs\.example\/dist\/node-v24\.22\.1-darwin-arm64\.tar\.xz failed/);
    assert.deepEqual(download.counts().map((count) => [count.body.result, count.body.failedStep]), [["failed", "node"]]);
    // npm failing after it got to "Setting up Autopilot" and "Building native parts": still install_dl.
    const npmOutput = 'echo "npm info run isolated-vm@6.2.0 install node_modules/isolated-vm node-gyp-build" >&2; echo "gyp info it worked if it ends with ok" >&2; sleep 1.2; exit 1';
    const build = run({ npmOutput });
    assert.equal(build.status, 1);
    assert.match(build.stdout, /Building native parts/);
    assert.deepEqual(build.counts().map((count) => [count.body.result, count.body.failedStep]), [["failed", "install_dl"]]);
    // A slow install that finishes is one ok count; the hint doesn't change it.
    const slow = run({ npmOutput: 'echo "npm http fetch GET 200 https://registry.npmjs.org/x 5ms" >&2; sleep 1.5', env: { DL_SLOW_AFTER: "1" } });
    assert.equal(slow.status, 0, slow.stderr);
    assert.match(slow.stdout, /Slow network\?/);
    assert.deepEqual(slow.counts().map((count) => count.body.result), ["ok"]);
  });

  it("is sent the same way when dl comes from the prebuilt bundle, or npm after a bundle that didn't work", () => {
    const bundled = run({ dist: (dist) => bundleDist(dist) });
    assert.equal(bundled.status, 0, bundled.stderr);
    assert.equal(bundled.npm, undefined, "from the bundle");
    const { installId, ...rest } = bundled.counts()[0]!.body;
    assert.match(String(installId), /^[0-9a-f]{32}$/);
    assert.deepEqual(rest, { os: "darwin", arch: "arm64", mode: "laptop", dlVersion: "0.10.0", result: "ok", via: "run" });
    const fellBack = run({ dist: (dist) => bundleDist(dist, { corrupt: true }) });
    assert.equal(fellBack.status, 0, fellBack.stderr);
    assert.match(fellBack.stdout, /installing with npm instead/);
    assert.deepEqual(fellBack.counts().map((count) => count.body.result), ["ok"], "a bundle that didn't work isn't a failed install");
    const failed = run({ dist: (dist) => bundleDist(dist, { corrupt: true }), npmFails: true });
    assert.equal(failed.status, 1);
    assert.deepEqual(failed.counts().map((count) => [count.body.result, count.body.failedStep]), [["failed", "install_dl"]]);
  });

  it("reuses one install id from the config dir for the computer's later runs, and on a failed install", () => {
    const home = (home: string) => {
      mkdirSync(join(home, ".config", "directionallylocal"), { recursive: true, mode: 0o700 });
      writeFileSync(join(home, ".config", "directionallylocal", "install-id"), "a".repeat(32) + "\n", { mode: 0o600 });
    };
    const ok = run({ home });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.counts()[0]!.body.installId, "a".repeat(32));
    const failed = run({ home, npmFails: true });
    assert.equal(failed.status, 1);
    assert.equal(failed.counts()[0]!.body.installId, "a".repeat(32));
  });

  it("is sent before dl starts, once, whatever dl does after", () => {
    const result = run({ terminal: true, dlExit: 4 });
    assert.equal(result.status, 4);
    assert.deepEqual(result.counts().map((count) => count.body.result), ["ok"]);
  });

  it("is skipped with DL_NO_TELEMETRY=1, DO_NOT_TRACK=1 or in CI", () => {
    for (const env of [{ DL_NO_TELEMETRY: "1" }, { DO_NOT_TRACK: "1" }, { CI: "true" }] as Array<Record<string, string>>) {
      const result = run({ env });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.counts(), [], JSON.stringify(env));
      assert.ok(!existsSync(join(result.home, ".config", "directionallylocal", "install-id")), "no install id when telemetry is off");
    }
  });

  it("on a server, counts the install after dl up, or the step that failed", { skip: !supportedHost() && "needs Ubuntu or Debian" }, () => {
    const only = install({ DL_NO_TELEMETRY: "", DL_INSTALL_ONLY: "1" }, { counts: true });
    assert.equal(only.status, 0, only.stderr);
    const { installId, ...rest } = only.counts[0]!.body;
    assert.match(String(installId), /^[0-9a-f]{32}$/);
    assert.deepEqual(rest, { os: "linux", arch: "x64", mode: "server", dlVersion: "0.1.2", result: "ok", via: "run" });
    const full = install({ DL_NO_TELEMETRY: "", DL_MODE: "server", DL_INSTALL_VIA: "home" }, { counts: true });
    assert.equal(full.up, "up\n");
    assert.deepEqual(full.counts.map((count) => [count.body.result, count.body.via]), [["ok", "home"]]);
    const up = install({ DL_NO_TELEMETRY: "", DL_MODE: "server" }, { dlUpFails: true, counts: true });
    assert.equal(up.status, 3);
    assert.deepEqual(up.counts.map((count) => [count.body.result, count.body.failedStep]), [["failed", "dl_up"]]);
    const npm = install({ DL_NO_TELEMETRY: "", DL_MODE: "server" }, { npmFails: true, counts: true });
    assert.deepEqual(npm.counts.map((count) => [count.body.result, count.body.failedStep, count.body.dlVersion]), [["failed", "install_dl", ""]]);
    assert.deepEqual(install({ DO_NOT_TRACK: "1", DL_MODE: "server" }, { counts: true }).counts, []);
  });
});

describe("install.sh: a server's secrets", () => {
  const SECRETS = { DL_TAILSCALE_AUTH_KEY: "tskey-auth-s3cret", DL_PROVIDER_API_KEY: "sk-s3cret", DL_OPENROUTER_API_KEY: "sk-or-s3cret", DL_GITHUB_TOKEN: "ghp_s3cret" };

  it("as root: only dl up gets the keys; npm (and NodeSource's script and apt) never do", { skip: !supportedHost() && "needs Ubuntu or Debian" }, () => {
    const result = install({ DL_MODE: "server", DL_PROVIDER: "openrouter", ...SECRETS });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.npmEnv ?? "", /s3cret/, "npm install -g, whose packages' scripts run as root");
    assert.match(result.npmEnv ?? "", /^DL_PROVIDER=openrouter$/m, "the non-secret answers stay");
    for (const [name, value] of Object.entries(SECRETS)) assert.match(result.upEnv ?? "", new RegExp(`^${name}=${value}$`, "m"), `dl up gets ${name}`);
  });

  it("through sudo: an explicit list of non-secret variables, and the keys only to dl up, by name", { skip: !supportedHost() && "needs Ubuntu or Debian" }, () => {
    const result = install({ DL_MODE: "server", DL_PROVIDER: "openrouter", OTHER: "kept-out", ...SECRETS }, { uid: 501 });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.sudo ?? "", /s3cret/, "no secret value on a command line");
    assert.doesNotMatch(result.sudo ?? "", /OTHER|-E /);
    assert.match(result.sudo ?? "", /^sudo env DEBIAN_FRONTEND=noninteractive DL_MODE=server DL_PROVIDER=openrouter DL_NO_TELEMETRY=1 npm install -g /m);
    assert.match(result.sudo ?? "", /^sudo --preserve-env=DL_TAILSCALE_AUTH_KEY,DL_PROVIDER_API_KEY,DL_OPENROUTER_API_KEY,DL_GITHUB_TOKEN env DEBIAN_FRONTEND=noninteractive DL_MODE=server DL_TITLE_SHOWN=1 DL_PROVIDER=openrouter DL_NO_TELEMETRY=1 directionallylocal up$/m);
    assert.doesNotMatch(result.npmEnv ?? "", /s3cret/);
    for (const [name, value] of Object.entries(SECRETS)) assert.match(result.upEnv ?? "", new RegExp(`^${name}=${value}$`, "m"), `dl up gets ${name}`);
  });
});

describe("install.sh: server or laptop", () => {
  it("root through sudo without DL_MODE: says it's the coding agent, not a server, and goes on without a terminal", () => {
    const result = laptopInstall({ os: "Linux", uid: 0, env: { SUDO_USER: "alice" } });
    try {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Running as root through sudo: this installs the coding agent for root, in ~\/\.directionallylocal, not a server\.\n {2}For a server, run: curl -fsSL https:\/\/dl\.new\/install\.sh \| sudo DL_MODE=server sh\n/);
      assert.doesNotMatch(result.stdout, /\[y\/N\]/, "no terminal: no question");
      assert.match(result.npm ?? "", /^install -g --prefix /m, "the laptop install");
    } finally {
      rmSync(result.dir, { recursive: true, force: true });
    }
  });

  it("root through sudo without DL_MODE, at a terminal: asks, and no (the default) is the coding agent", () => {
    const result = laptopInstall({ os: "Linux", uid: 0, terminal: true, ttyInput: "\n", env: { SUDO_USER: "alice", DL_NO_START: "1" } });
    try {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Set up this machine as a server instead\? \[y\/N\] /);
      assert.match(result.npm ?? "", /^install -g --prefix /m);
      assert.equal(result.sudo, undefined);
    } finally {
      rmSync(result.dir, { recursive: true, force: true });
    }
    // Asked for, or not under sudo: no warning.
    for (const env of [{ SUDO_USER: "alice", DL_MODE: "laptop" }, {}] as Array<Record<string, string>>) {
      const quiet = laptopInstall({ os: "Linux", uid: 0, env });
      try {
        assert.equal(quiet.status, 0, quiet.stderr);
        assert.doesNotMatch(quiet.stdout, /Running as root through sudo/);
      } finally {
        rmSync(quiet.dir, { recursive: true, force: true });
      }
    }
  });

  it("root through sudo without DL_MODE, at a terminal: yes sets up a server", { skip: !supportedHost() && "needs Ubuntu or Debian" }, () => {
    const result = laptopInstall({ os: "Linux", uid: 0, terminal: true, ttyInput: "y\n", env: { SUDO_USER: "alice" } });
    try {
      assert.match(result.stdout, /Set up this machine as a server instead\? \[y\/N\] /);
      assert.match(result.npm ?? "", /^install -g --no-audit/m, "the server's global install");
      // npm install -g has no --prefix here: the fake npm used npm_config_prefix in the temp root,
      // never $prefix-less /lib (which once replaced a real server's dl with a stub).
      assert.ok(existsSync(join(result.dir, "npm-global", "lib", "node_modules", "directionallylocal", "bin", "directionallylocal.mjs")));
      assert.equal(result.read(join(result.dir, "up.log")), "up\n", "the fake dl up, not the real one");
      assert.equal(result.refused, "", "nothing reached a real system command");
    } finally {
      rmSync(result.dir, { recursive: true, force: true });
    }
  });

  it("root on Linux with no server install gets the coding agent like anyone: into its home, no sudo, counted as a laptop", () => {
    const result = laptopInstall({ os: "Linux", uid: 0, shell: "/bin/bash", terminal: true, env: { DL_NO_TELEMETRY: "" } });
    try {
      assert.equal(result.status, 0, result.stderr);
      const home = join(result.home, ".directionallylocal");
      assert.match(result.npm ?? "", new RegExp(`^install -g --prefix ${home}/dl `, "m"), "the plain install, not a global one");
      assert.equal(result.sudo, undefined, "no sudo");
      assert.match(result.read(join(result.home, ".bashrc")) ?? "", /export PATH=".*\.directionallylocal\/bin:\$PATH"/);
      assert.match(result.read(join(result.dir, "started.log")) ?? "", /directionallylocal\.mjs in /, "and starts dl, which opens plain Autopilot");
      assert.doesNotMatch(result.stdout + result.stderr, /Tailscale|without sudo|For a server instead/);
      assert.deepEqual(result.counts().map((count) => [count.body.os, count.body.mode, count.body.result]), [["linux", "laptop", "ok"]]);
    } finally {
      rmSync(result.dir, { recursive: true, force: true });
    }
  });

  it("is a server only with DL_MODE=server, DL_INSTALL_ONLY=1 (the laptop's setup over SSH), or on a machine dl up set up", { skip: !supportedHost() && "needs Ubuntu or Debian" }, () => {
    // Root asking for a server: the server path, as before (install() stubs id as 0).
    const asked = install({ DL_MODE: "server" });
    assert.equal(asked.status, 0, asked.stderr);
    assert.match(asked.npm ?? "", /^install -g --no-audit/m, "a global install, not into a home directory");
    assert.equal(asked.up, "up\n", "and dl up, which asks for Tailscale and the keys");
    const rooted = install({ DL_INSTALL_ONLY: "1" });
    assert.equal(rooted.status, 0, rooted.stderr);
    assert.match(rooted.npm ?? "", /^install -g --no-audit/m);
    // Root on a machine dl up already set up: re-running the plain line updates that server.
    const state = mkdtempSync(join(tmpdir(), "dl-state-"));
    writeFileSync(join(state, "state.json"), "{}");
    try {
      const existing = install({ DL_SERVER_STATE: join(state, "state.json") });
      assert.equal(existing.status, 0, existing.stderr);
      assert.match(existing.npm ?? "", /^install -g --no-audit/m);
      assert.equal(existing.up, "up\n");
      // DL_MODE=server as a user: the server path, through sudo.
      const user = laptopInstall({ os: "Linux", env: { DL_MODE: "server" } });
      try {
        assert.equal(user.status, 1, "the stub sudo fails");
        assert.match(user.sudo ?? "", /^sudo env DEBIAN_FRONTEND=noninteractive DL_MODE=server DL_NO_TELEMETRY=1 npm view directionallylocal@latest version$/m, "the server path, through sudo, with the non-secret variables by name");
      } finally {
        rmSync(user.dir, { recursive: true, force: true });
      }
      const viaSetup = laptopInstall({ os: "Linux", env: { DL_INSTALL_ONLY: "1" } });
      try {
        assert.match(viaSetup.sudo ?? "", /^sudo env DEBIAN_FRONTEND=noninteractive DL_INSTALL_ONLY=1 DL_NO_TELEMETRY=1 npm view directionallylocal@latest version$/m, "DL_INSTALL_ONLY=1 (the laptop's setup, over SSH) is always a server");
      } finally {
        rmSync(viaSetup.dir, { recursive: true, force: true });
      }
      // A user on a Linux machine dl up already set up as a server: the server path too.
      const serverUser = laptopInstall({ os: "Linux", env: { DL_SERVER_STATE: join(state, "state.json") } });
      try {
        assert.match(serverUser.sudo ?? "", /^sudo env DEBIAN_FRONTEND=noninteractive DL_NO_TELEMETRY=1 npm view directionallylocal@latest version$/m);
      } finally {
        rmSync(serverUser.dir, { recursive: true, force: true });
      }
      // DL_MODE=laptop still wins over the state file.
      const forced = laptopInstall({ os: "Linux", uid: 0, env: { DL_MODE: "laptop", DL_SERVER_STATE: join(state, "state.json") } });
      try {
        assert.equal(forced.status, 0, forced.stderr);
        assert.equal(forced.sudo, undefined);
      } finally {
        rmSync(forced.dir, { recursive: true, force: true });
      }
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });
});

describe("install.sh tests: the script sandbox keeps every run inside its temp root", () => {
  // What a machine-wide dl looks like before and after, to show nothing here touched it.
  const globalDl = ["/lib", "/usr/lib", "/usr/local/lib"].map((dir) => join(dir, "node_modules", "directionallylocal", "bin", "directionallylocal.mjs"));
  const snapshot = () => globalDl.map((path) => (existsSync(path) ? `${path} ${statSync(path).mtimeMs} ${createHash("sha256").update(readFileSync(path)).digest("hex")}` : `${path} missing`));
  const npmIn = (box: ReturnType<typeof createScriptSandbox>, env: Record<string, string>, args: string[]) => {
    box.stub("npm", fakeNpm(box.root));
    return spawnSync(join(box.stubs, "npm"), args, { cwd: box.home, env, encoding: "utf8" });
  };

  it("the fake npm refuses an empty prefix (npm install -g with no --prefix and no npm_config_prefix) and writes nothing", () => {
    const box = createScriptSandbox("dl-sandbox-");
    try {
      const before = snapshot();
      const { npm_config_prefix: _prefix, ...noPrefix } = box.env;
      const empty = npmIn(box, noPrefix, ["install", "-g", "--no-audit", "directionallylocal@latest"]);
      assert.equal(empty.status, 1, "refused");
      assert.match(empty.stderr, /fake npm: refusing prefix '': empty or outside the test's temp root/);
      for (const [env, args] of [
        [box.env, ["install", "-g", "--prefix", "/usr", "directionallylocal"]],
        [box.env, ["install", "-g", "--prefix", "", "directionallylocal"]],
        [box.env, ["install", "-g", "--prefix", `${box.root}/../escape`, "directionallylocal"]],
        [{ ...box.env, npm_config_prefix: "/usr/local" }, ["install", "-g", "directionallylocal"]],
      ] as Array<[Record<string, string>, string[]]>) {
        assert.equal(npmIn(box, env, args).status, 1, args.join(" "));
      }
      assert.deepEqual(snapshot(), before, "no machine-wide dl was written");
      assert.ok(!existsSync(join(box.root, "..", "escape")));
      // Inside the root it installs, under npm_config_prefix without --prefix, as npm does.
      assert.equal(npmIn(box, box.env, ["install", "-g", "directionallylocal"]).status, 0);
      assert.equal(readFileSync(join(box.root, "npm-global", "lib", "node_modules", "directionallylocal", "bin", "directionallylocal.mjs"), "utf8"), "// dl\n");
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  it("refuses to start a script whose writable paths, PATH or working directory reach outside the root", () => {
    const box = createScriptSandbox("dl-sandbox-");
    try {
      assert.doesNotThrow(() => assertConfined(box.root, box.env, box.home));
      const outside: Array<Record<string, string>> = [
        { HOME: "/root" },
        { HOME: "" },
        { HOME: "home" },
        { DL_HOME: "/usr/lib/directionallylocal" },
        { npm_config_prefix: "/usr" },
        { npm_config_prefix: "" },
        { PREFIX: "/usr/local" },
        { XDG_CONFIG_HOME: join(box.root, "..", "elsewhere") },
        { TMPDIR: "/tmp" },
        { ZDOTDIR: "/dev/null" },
        { PATH: `${box.stubs}:/usr/bin:/bin` },
        { PATH: "" },
      ];
      for (const change of outside) assert.throws(() => assertConfined(box.root, { ...box.env, ...change }, box.home), /test sandbox/, JSON.stringify(change));
      // DL_HOME's default follows HOME: HOME outside means DL_HOME outside too.
      assert.throws(() => assertConfined(box.root, { ...box.env, HOME: "/home/someone" }), /test sandbox/);
      assert.throws(() => assertConfined(box.root, box.env, "/"), /working directory/);
      // A link inside the root that points out of it is outside.
      symlinkSync("/usr", join(box.root, "link-out"));
      assert.throws(() => assertConfined(box.root, { ...box.env, npm_config_prefix: join(box.root, "link-out", "local") }, box.home), /outside/);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  it("refuses any machine-changing command a test doesn't fake, and has no system directory on PATH", () => {
    const box = createScriptSandbox("dl-sandbox-");
    try {
      const result = spawnSync("sh", ["-c", "apt-get update; systemctl restart hotcell; directionallylocal up; npm install -g x; sudo true; echo done"], { cwd: box.home, env: box.env, encoding: "utf8" });
      assert.equal(result.stdout, "done\n");
      assert.equal(box.refused(), "apt-get update\nsystemctl restart hotcell\ndirectionallylocal up\nnpm install -g x\nsudo true\n");
      assert.doesNotMatch(box.env.PATH!, /(^|:)\/(usr\/)?(s?bin|local)/);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
});
