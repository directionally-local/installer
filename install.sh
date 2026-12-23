#!/bin/sh
# Directionally Local: one-line install, for a laptop or a server.
#
#   curl -fsSL https://dl.new | sh
#
# On a laptop or any Linux machine (macOS as yourself; Linux as anyone, root included):
# installs dl into ~/.directionallylocal with no sudo, and Node.js there too when this one is missing or too old, puts dl on your PATH for
# new shells (and links it into ~/.local/bin or ~/bin when one is already on this shell's
# PATH, so dl works in this terminal too), and starts dl in the folder you ran it from: it signs
# you in at dl.new and opens the coding agent you pick from the ones on this computer.
# Nothing else is set up until you ask for background tasks (dl run, dl setup).
#
# A server, only when asked (Ubuntu or Debian):
#
#   curl -fsSL https://dl.new/install.sh | sudo DL_MODE=server sh
#
# installs Node.js 24 if needed and the directionallylocal CLI (also `dl`), then runs `dl up`,
# which asks how to reach this server and for the model key, and sets up Hotcell + Autopilot
# as services. Safe to run again.
# A server adds vendors' signed apt repositories as root, with each key's fingerprint pinned and
# checked here before apt trusts it: NodeSource's (deb.nodesource.com, here, when Node.js is
# missing or unpatched), and, from `dl up`, Docker's (download.docker.com, when Docker isn't
# installed) and Tailscale's (pkgs.tailscale.com, when it's reached over Tailscale and Tailscale
# isn't installed). No vendor script is piped to a shell. None of them gets the secrets below:
# they're held back from every command but `dl up` (and its apt steps run with a scrubbed
# environment).
#
# Which one: DL_MODE=server or DL_MODE=laptop decides. Otherwise it's a server only when the
# laptop's setup runs it (DL_INSTALL_ONLY=1) or when dl up already set this Linux machine up
# as a server (so re-running it there updates that server, as before); anything else, root
# included, gets the coding agent. That's the same line `dl` itself draws.
#
# Unattended server: export DL_TAILSCALE_AUTH_KEY, DL_PROVIDER + DL_PROVIDER_API_KEY (or DL_OPENROUTER_API_KEY)
# and DL_GITHUB_TOKEN first. Only `dl up` gets those four (and DL_INSTALL_CODE); through sudo,
# root's other commands get only the non-secret variables in ROOT_ENV.
# Install only (the laptop's setup, which then runs `dl up` itself over SSH): DL_INSTALL_ONLY=1.
# Pin a version: DL_VERSION=0.1.0. Install from a local tarball: DL_PACKAGE=/path/to.tgz.
# Laptop: Autopilot isn't installed with dl: dl downloads it into $DL_HOME/autopilot only when
# it's picked. DL_HOME=DIR installs somewhere else. The install ends with how to start each
# coding agent found on this computer on dl (dl claude, dl codex…) instead of starting dl:
# DL_START=1 starts dl at the end (at a terminal); DL_NO_START=1 prints only the line to start dl;
# DL_NO_MODIFY_PATH=1 leaves your shell's startup file alone; DL_NO_BUNDLE=1 installs dl with
# npm instead of the prebuilt bundle (one download from dl.new/dl/: its list is signed with
# minisign and verified against an embedded public key before its lines are trusted, and the
# tarball is checked against the signed list's SHA-256; npm is also what's used when there's no
# bundle for this computer).
# Invite links (curl -fsSL https://dl.new/r/CODE | sh) set DL_REFERRAL=CODE, a GitHub login:
# it's passed on to dl, which passes it to Autopilot for the free tier sign-in. On a laptop it's
# also kept in ~/.config/directionallylocal/pending-referral until that sign-in, so signing in on
# a later run still credits it.
# Personal install commands from dl.new (curl -fsSL https://dl.new/i/CODE | sh) set
# DL_INSTALL_CODE=CODE, a one-time code: it's passed on to dl, which passes it to Autopilot, which
# trades it once with the free tier for a sign-in (no second GitHub sign-in). On a laptop it's
# also kept in ~/.config/directionallylocal/pending-install-code until dl's next start.
# At the end it sends one count to free.directionallylocal.com (OS, chip, laptop or server, dl version, ok or the step where it failed and, when known, a word for why, which page) with a random install id it saves in ~/.config/directionallylocal/install-id; dl sends the same id when you sign in, so the install is linked to your account and used only for sign-up funnel counts. No IP address, hostname, login or email is kept. DL_NO_TELEMETRY=1, DO_NOT_TRACK=1 or CI turns the count and the id off: no id is created or sent.
set -eu

# DL_HOME_SET: the install goes where DL_HOME says, not into $HOME.
DL_HOME_SET=${DL_HOME:+1}
DL_HOME="${DL_HOME:-${HOME:-}/.directionallylocal}"

# minisign public key for dl-bundles.txt (Ed25519; release workflow signs the list).
# DL_BUNDLES_PUBKEY overrides it (tests only).
DL_BUNDLES_PUBKEY=${DL_BUNDLES_PUBKEY:-RWTgOkd1MKGGvaFq9UKVsGk3u5JgtHEPLfdLW0rNEtXzAHEAME7rzwNn}

say() { printf '%s\n' "$*"; }
fail() { printf '\n  directionallylocal: %s\n' "$*" >&2; exit 1; }

# The same look as `dl up`: a running step has a spinner and a timer, and becomes "✓"
# when done. Without a terminal (or with NO_COLOR) it's plain lines.
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != "dumb" ]; then
  FANCY=1
else
  FANCY=""
fi
STEP=""
step() {
  STEP=$1
  if [ -n "$FANCY" ]; then printf '\r\033[2K  \033[36m⠋\033[0m %s' "$1"; else say ".. $1"; fi
}
step_done() {
  if [ -n "$FANCY" ]; then printf '\r\033[2K  \033[32m✓\033[0m %-33s\033[2m%s\033[0m\n' "$1" "${2:-}"; else say "ok ${STEP:-$1}${2:+: $2}"; fi
}

# Quiet steps: output goes to a log that's shown only if the step fails.
LOG=$(mktemp)
# NPM_CACHE: the laptop install's own npm cache, removed when it's done (see laptop_main).
NPM_CACHE=""
# On the way out: clean up, and count a failed install when it ends with an error (fail, or a
# command under set -e). The script's exit code stays what it was.
on_exit() {
  exit_code=$?
  rm -f "$LOG"
  if [ -n "$NPM_CACHE" ]; then rm -rf "$NPM_CACHE"; fi
  if [ "$exit_code" -ne 0 ]; then count_install failed; fi
}
trap on_exit EXIT

# The anonymous count at the end: the step the install is on (one of preflight, node,
# install_dl, path, dl_up), laptop or server, and dl's version once it's installed.
# REASON: what went wrong within the step, when the script knows (a word from a fixed list:
# termux, arm32, musl, tools, glibc, fetch, download, checksum, unpack, run, unpatched).
STAGE=preflight
REASON=""
COUNT_MODE=""
COUNT_VERSION=""
COUNT_INSTALL_ID=""
COUNT_VISITOR_ID=""
COUNTED=""

# Sends the one count, in the background: never waits, prints nothing, never fails the install.
# Off with DL_NO_TELEMETRY=1, DO_NOT_TRACK=1, or in CI. Every value is from a fixed list.
count_install() {
  if [ -n "$COUNTED" ] || [ -z "$COUNT_MODE" ]; then return 0; fi
  COUNTED=1
  case "${DL_NO_TELEMETRY:-}" in ""|0|false) ;; *) return 0 ;; esac
  case "${DO_NOT_TRACK:-}" in ""|0|false) ;; *) return 0 ;; esac
  if [ -n "${CI:-}" ]; then return 0; fi
  command -v curl >/dev/null 2>&1 || return 0
  case $(uname -s 2>/dev/null) in Darwin) c_os=darwin ;; Linux) c_os=linux ;; *) return 0 ;; esac
  case $(uname -m 2>/dev/null) in arm64|aarch64) c_arch=arm64 ;; x86_64|amd64) c_arch=x64 ;; *) return 0 ;; esac
  case "${DL_INSTALL_VIA:-}" in home|invite|continue) c_via=$DL_INSTALL_VIA ;; *) c_via=run ;; esac
  c_version=""
  case $COUNT_VERSION in
    *[!0-9.]*) ;;
    [0-9]*.[0-9]*.[0-9]*) c_version=$COUNT_VERSION ;;
  esac
  c_id=""
  case "${COUNT_INSTALL_ID:-}" in
    "") ;;
    *[!0-9a-f]*) ;;
    *) if [ "${#COUNT_INSTALL_ID}" -eq 32 ]; then c_id=",\"installId\":\"$COUNT_INSTALL_ID\""; fi ;;
  esac
  # ENG-988: the first-party visitor id (DL_VISITOR_ID, from a tagged dl.new page's install command), when valid.
  c_visitor=""
  case "${COUNT_VISITOR_ID:-}" in
    "") ;;
    *) c_visitor=",\"visitorId\":\"$COUNT_VISITOR_ID\"" ;;
  esac
  c_body=$(printf '{"os":"%s","arch":"%s","mode":"%s","dlVersion":"%s","result":"%s",' "$c_os" "$c_arch" "$COUNT_MODE" "$c_version" "$1")
  if [ "$1" = failed ]; then
    c_body="$c_body\"failedStep\":\"$STAGE\","
    case $REASON in
      termux|arm32|musl|tools|glibc|fetch|download|checksum|unpack|run|unpatched) c_body="$c_body\"failedReason\":\"$REASON\"," ;;
    esac
  fi
  c_body="$c_body\"via\":\"$c_via\"$c_id$c_visitor}"
  (curl -fsS --proto '=https' --tlsv1.2 -m 3 -X POST -H 'Content-Type: application/json' -d "$c_body" https://free.directionallylocal.com/v1/telemetry/install >/dev/null 2>&1 &) 2>/dev/null || true
}
# What root's commands keep from this environment when this runs through sudo (which starts
# them with a clean one): the non-secret answers dl up reads, and what apt and the downloads
# need. Never the secrets (SECRET_VARS): only dl up gets those, see hold_secrets and dl_up.
ROOT_ENV="DEBIAN_FRONTEND DL_MODE DL_VERSION DL_INSTALL_ONLY DL_TITLE_SHOWN DL_ACCESS DL_PROVIDER DL_PROVIDER_BASE_URL DL_SKIP_CREDENTIAL_CHECK DL_REFERRAL DL_AUTOPILOT_SPEC DL_HOTCELL_SPEC DL_PREVIEWS_BUCKET DL_NO_TELEMETRY DO_NOT_TRACK CI NO_COLOR http_proxy https_proxy no_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY"
# The answers that are secrets: dl up's alone, never in the environment of the apt steps, npm
# (whose packages' install scripts run as root) or a vendor's script.
SECRET_VARS="DL_TAILSCALE_AUTH_KEY DL_PROVIDER_API_KEY DL_OPENROUTER_API_KEY DL_GITHUB_TOKEN DL_INSTALL_CODE"
# Names (comma-separated) sudo also passes through by name, set only for dl up (see dl_up).
SUDO_KEEP=""

# Vendors' apt repositories, signed: each key's fingerprint is pinned here and checked before apt
# trusts it, and the deb line names the key with signed-by. No vendor script is piped to a shell.
# DL_APT_KEYRINGS and DL_APT_SOURCES stand in for apt's directories in tests.
APT_KEYRINGS="${DL_APT_KEYRINGS:-/etc/apt/keyrings}"
APT_SOURCES="${DL_APT_SOURCES:-/etc/apt/sources.list.d}"
NODESOURCE_KEY_URL="https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key"
NODESOURCE_FINGERPRINT="6F71F525282841EEDAF851B42F59B5F99B1BE0B4"
NODESOURCE_KEYRING="$APT_KEYRINGS/nodesource.asc"
NODESOURCE_LIST="$APT_SOURCES/nodesource.list"

# Runs a command as root: as it is when this is root; otherwise `sudo env NAME=VALUE… COMMAND`
# with the ROOT_ENV variables that are set (an explicit list, not sudo -E).
as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
    return
  fi
  ar_n=$#
  for ar_name in $ROOT_ENV; do
    eval "ar_set=\${$ar_name+1}"
    if [ -n "$ar_set" ]; then eval "set -- \"\$@\" \"$ar_name=\${$ar_name}\""; fi
  done
  # The command first, the variables after it: move the command (the first ar_n) to the end.
  while [ "$ar_n" -gt 0 ]; do
    set -- "$@" "$1"
    shift
    ar_n=$((ar_n - 1))
  done
  if [ -n "$SUDO_KEEP" ]; then
    sudo --preserve-env="$SUDO_KEEP" env "$@"
  else
    sudo env "$@"
  fi
}

# Adds a vendor's signed apt repository as root: downloads its key, checks the key's fingerprint
# against the pinned one before apt trusts it, then writes the deb line with signed-by. Fails,
# changing nothing, when the key isn't the pinned one. $1: name, $2: key URL, $3: keyring path,
# $4: pinned fingerprint (hex), $5: the deb line (without "deb "), $6: the .list path.
add_signed_repo() {
  asr_name=$1
  asr_url=$2
  asr_keyring=$3
  asr_fingerprint=$4
  asr_line=$5
  asr_list=$6
  asr_download="$asr_keyring.download"
  if ! command -v gpg >/dev/null 2>&1; then
    quietly "installing gnupg" as_root apt-get update -qq
    quietly "installing gnupg" as_root apt-get install -y -qq gnupg
  fi
  quietly "preparing apt's keyring directory" as_root mkdir -p "$APT_KEYRINGS"
  quietly "preparing apt's keyring directory" as_root chmod 755 "$APT_KEYRINGS"
  quietly "downloading $asr_name's signing key" as_root curl -fsSL --proto '=https' --tlsv1.2 "$asr_url" -o "$asr_download"
  # Exactly one primary key, and its own fpr: a second pub record would get apt to trust another key.
  asr_got=$(as_root gpg --show-keys --with-colons --with-fingerprint "$asr_download" 2>/dev/null | awk -F: '
    $1 == "pub" { pubs++; want = 1; next }
    $1 == "fpr" && want { if (pubs == 1) fpr = $10; want = 0 }
    END { if (pubs == 1) print fpr }
  ')
  if [ "$asr_got" != "$asr_fingerprint" ]; then
    as_root rm -f "$asr_download"
    fail "the signing key from $asr_url isn't $asr_name's (fingerprint ${asr_got:-unknown}, expected $asr_fingerprint); nothing was added"
  fi
  # The inner shell expands $1 and $2; this one must not.
  # shellcheck disable=SC2016
  quietly "adding $asr_name's apt repository" as_root sh -c 'mkdir -p "$(dirname "$2")" && chmod 755 "$(dirname "$2")" && mv "$1" "$2" && chmod 644 "$2"' sh "$asr_download" "$asr_keyring"
  # shellcheck disable=SC2016
  quietly "adding $asr_name's apt repository" as_root sh -c 'mkdir -p "$(dirname "$2")" && printf "deb %s\n" "$1" > "$2"' sh "$asr_line" "$asr_list"
  quietly "updating apt" as_root apt-get update -qq
}

# Server mode, first thing: the secrets set in the environment go into shell variables of this
# script (HELD_NAME, not exported) and out of the environment, so nothing started from here
# (apt, npm and its packages' install scripts) sees them. HELD lists them.
HELD=""
hold_secrets() {
  for hs_name in $SECRET_VARS; do
    eval "hs_set=\${$hs_name+1}"
    [ -n "$hs_set" ] || continue
    eval "HELD_$hs_name=\$$hs_name"
    unset "$hs_name"
    HELD="$HELD $hs_name"
  done
}

# dl up as root, the one command that gets the held secrets back: exported in a subshell, for
# it alone. Through sudo they go by name (--preserve-env), so their values are never on a
# command line other users could see.
dl_up() {
  (
    for du_name in $HELD; do
      eval "$du_name=\$HELD_$du_name"
      export "${du_name?}"
      SUDO_KEEP="$SUDO_KEEP${SUDO_KEEP:+,}$du_name"
    done
    as_root directionallylocal up
  )
}

# The spinner frame for tick $1 (POSIX sh has no arrays, and multibyte cut isn't portable).
frame() {
  case $(($1 % 10)) in
    0) printf '⠋' ;; 1) printf '⠙' ;; 2) printf '⠹' ;; 3) printf '⠸' ;; 4) printf '⠼' ;;
    5) printf '⠴' ;; 6) printf '⠦' ;; 7) printf '⠧' ;; 8) printf '⠇' ;; *) printf '⠏' ;;
  esac
}

# On failure, show only this step's own output, not the earlier steps' in the same log.
show_step_log() {
  # Without npm's progress lines (http, info, timing): the error is in what's left.
  tail -n "+$(($1 + 1))" "$LOG" | grep -v '^npm \(http\|info\|timing\) ' | tail -n 15 | while IFS= read -r line; do
    if [ -n "$FANCY" ]; then printf '    \033[2m%s\033[0m\n' "$line" >&2; else printf '    %s\n' "$line" >&2; fi
  done
}

# SOFT=1 before quietly: a failure returns 1 (for the caller to try another way) instead of
# ending the install. Cleared when the step ends, as WATCH is.
SOFT=""

# A step's live progress: when WATCH names a function, quietly calls it about once a second
# with the log line the step's output starts after. It sets LABEL (what's happening now, in
# place of the step's name), DETAIL (how far along) and SLOW_MB (the download's size, for the
# slow-network hint; empty once the download is done). WATCH is cleared when the step ends.
WATCH=""
LABEL=""
DETAIL=""
SLOW_MB=""
# What the spinner says while a download runs, at a terminal (the size and time follow it).
CHAIR="Pulling up a chair…"

# m:ss
clock() {
  printf '%d:%02d' $(($1 / 60)) $(($1 % 60))
}

# A line under the running step, once: it scrolls up with the steps and stays readable.
hint() {
  if [ -n "$FANCY" ]; then printf '\r\033[2K    \033[33m%s\033[0m\n' "$*"; else say "   $*"; fi
}

quietly() {
  what=$1
  shift
  soft=$SOFT
  SOFT=""
  from=$(wc -l <"$LOG")
  if [ -z "$FANCY" ] && [ -z "$WATCH" ]; then
    if "$@" >>"$LOG" 2>&1; then return 0; fi
    if [ -n "$soft" ]; then return 1; fi
    show_step_log "$from"
    fail "$what failed"
  fi
  # Run in the background and show the current step until it finishes: animated at a
  # terminal; otherwise a plain line when the step moves on, and its progress every 15 s.
  "$@" >>"$LOG" 2>&1 &
  pid=$!
  started=$(date +%s)
  tick=0
  LABEL=$STEP
  DETAIL=""
  SLOW_MB=""
  hinted=""
  printed="$STEP"
  printed_at=0
  while kill -0 "$pid" 2>/dev/null; do
    elapsed=$(($(date +%s) - started))
    if [ -n "$WATCH" ] && [ $((tick % 10)) -eq 0 ]; then
      "$WATCH" "$from"
      # After 90 s still downloading: probably a slow connection, so say what to expect.
      # (DL_SLOW_AFTER shortens the wait in tests.)
      if [ -z "$hinted" ] && [ -n "$SLOW_MB" ] && [ "$elapsed" -ge "${DL_SLOW_AFTER:-90}" ]; then
        hinted=1
        hint "Slow network? This downloads about $SLOW_MB MB. It keeps going; press Ctrl+C to stop."
      fi
    fi
    if [ -n "$FANCY" ]; then
      printf '\r\033[2K  \033[36m%s\033[0m %-33s\033[2m%s%s\033[0m' "$(frame "$tick")" "$LABEL" "${DETAIL:+$DETAIL · }" "$(clock "$elapsed")"
    elif [ "$LABEL" != "$printed" ] || { [ -n "$DETAIL" ] && [ $((elapsed - printed_at)) -ge 15 ]; }; then
      say "   $LABEL${DETAIL:+: $DETAIL} ($(clock "$elapsed"))"
      printed=$LABEL
      printed_at=$elapsed
    fi
    tick=$((tick + 1))
    sleep 0.1
  done
  WATCH=""
  if ! wait "$pid"; then
    if [ -n "$soft" ]; then return 1; fi
    # A failed download names what it was downloading, not the spinner's words.
    if [ "$LABEL" = "$CHAIR" ]; then LABEL=$STEP; fi
    if [ -n "$FANCY" ]; then printf '\r\033[2K  \033[31m✗\033[0m %s\n\n' "$LABEL"; fi
    show_step_log "$from"
    fail "$what failed"
  fi
}

# The size of a file in bytes, 0 while it doesn't exist.
file_bytes() {
  if [ -f "$1" ]; then wc -c <"$1" | tr -d ' '; else echo 0; fi
}

# Megabytes, for people: 37 (rounded; at least 1).
mb() {
  echo $((($1 + 999999) / 1000000))
}

# The size a URL will download, from its Content-Length (after redirects); empty when unknown.
remote_bytes() {
  curl -fsSIL --proto '=https' --tlsv1.2 "$1" 2>/dev/null | tr -d '\r' | awk 'tolower($1) == "content-length:" { n = $2 } END { if (n > 0) print n }'
}

# WATCH for a curl download (DOWNLOAD_TO, DOWNLOAD_BYTES): "45% · 14 of 31 MB".
watch_download() {
  if [ -n "$FANCY" ]; then LABEL=$CHAIR; fi
  got=$(file_bytes "$DOWNLOAD_TO")
  if [ -n "$DOWNLOAD_BYTES" ] && [ "$DOWNLOAD_BYTES" -gt 0 ]; then
    DETAIL="$((got * 100 / DOWNLOAD_BYTES))% · $((got / 1000000)) of $(mb "$DOWNLOAD_BYTES") MB"
    SLOW_MB=$(mb "$DOWNLOAD_BYTES")
  else
    DETAIL="$((got / 1000000)) MB so far"
  fi
}

# Downloads URL $1 to $2 as step $3 (the label shown while it runs), with its progress.
# $4: its size in bytes, when known already; otherwise it's asked for. At a terminal the spinner
# says CHAIR instead, with the size and time after it; plain lines keep the step's own name.
download() {
  DOWNLOAD_TO=$2
  DOWNLOAD_BYTES=${4:-}
  if [ -z "$DOWNLOAD_BYTES" ]; then DOWNLOAD_BYTES=$(remote_bytes "$1") || DOWNLOAD_BYTES=""; fi
  if [ -n "$FANCY" ]; then step "$CHAIR"; fi
  STEP="$3${DOWNLOAD_BYTES:+ ($(mb "$DOWNLOAD_BYTES") MB)}"
  if [ -z "$FANCY" ]; then step "$STEP"; fi
  WATCH=watch_download
  quietly "downloading $1" curl -fsSL --proto '=https' --tlsv1.2 "$1" -o "$2"
}

# About how much the npm install downloads (dl and its packages; Autopilot is optional and
# downloaded by dl only when it's picked), for the slow-network hint; npm doesn't say in advance.
NPM_DOWNLOAD_MB=5

# WATCH for `npm install --loglevel=info`: which phase it's in, read from its log.
watch_npm() {
  steplog=$(tail -n "+$(($1 + 1))" "$LOG")
  if printf '%s\n' "$steplog" | grep -q '^gyp info it worked'; then
    # node-gyp compiling a native module: no prebuilt one for this computer.
    LABEL="Building native parts (one time, ~1 min)"
    DETAIL=""
    SLOW_MB=""
  elif printf '%s\n' "$steplog" | grep -q '^npm info run '; then
    LABEL="Setting up dl"
    DETAIL=""
    SLOW_MB=""
  else
    if [ -n "$FANCY" ]; then LABEL=$CHAIR; else LABEL="Downloading dl"; fi
    SLOW_MB=$NPM_DOWNLOAD_MB
    # First npm looks up each package (one request apiece), then downloads them: about as
    # many as it looked up, so that's the total.
    packages=$(printf '%s\n' "$steplog" | grep -c '^npm http fetch GET 200 [^ ]*\.tgz ') || packages=0
    fetched=$(printf '%s\n' "$steplog" | grep -c '^npm http fetch GET 200 ') || fetched=0
    looked=$((fetched - packages))
    if [ "$packages" -gt 0 ] && [ "$packages" -lt "$looked" ]; then
      DETAIL="$packages of ~$looked packages"
    elif [ "$packages" -gt 0 ]; then
      DETAIL="$packages packages"
    elif [ "$looked" -gt 0 ]; then
      DETAIL="looking up packages ($looked)"
    else
      DETAIL=""
    fi
  fi
}

node_major() {
  node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

# Whether a Node ($1, else the one on PATH) has the fix: the same floor as dl's engines.
node_is_patched() {
  command -v "${1:-node}" >/dev/null 2>&1 || return 1
  "${1:-node}" -e '
    const [major, minor, patch] = process.versions.node.split(".").map(Number);
    const fixed = { 22: [23, 4], 24: [22, 1], 26: [15, 1] }[major];
    const ok = major > 26 || (fixed && (minor > fixed[0] || (minor === fixed[0] && patch >= fixed[1])));
    process.exit(ok ? 0 : 1);
  ' 2>/dev/null
}

# Server or laptop (see the top of this file). Being root doesn't make it a server: only
# asking for one, or one dl up already set up. DL_SERVER_STATE stands in for dl up's state
# file in tests.
install_mode() {
  if [ -n "${DL_MODE:-}" ]; then
    echo "$DL_MODE"
  elif [ "${DL_INSTALL_ONLY:-}" = "1" ]; then
    echo server
  elif [ "$(uname -s)" = "Linux" ] && [ -e "${DL_SERVER_STATE:-/etc/directionallylocal/state.json}" ]; then
    echo server
  else
    echo laptop
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

# Whether this computer's tar can unpack .tar.xz: macOS's always can; GNU tar needs xz.
can_unxz() {
  [ "$1" = darwin ] || command -v xz >/dev/null 2>&1
}

# Android's Termux: its own variables, or Android's uname (Termux's coreutils says Android).
is_termux() {
  [ -n "${TERMUX_VERSION:-}" ] && return 0
  case ${PREFIX:-} in */com.termux/*) return 0 ;; esac
  [ "$(uname -o 2>/dev/null)" = Android ]
}

# nodejs.org's Linux builds of Node.js 24 need glibc 2.28 or newer. Fails before the download
# when this system's glibc is older (Ubuntu 18.04, Amazon Linux 2, CentOS 7); says nothing
# when it can't tell.
check_glibc() {
  version=$(getconf GNU_LIBC_VERSION 2>/dev/null) || return 0
  version=${version#glibc }
  major=${version%%.*}
  minor=${version#*.}
  minor=${minor%%[!0-9]*}
  case $major$minor in ""|*[!0-9]*) return 0 ;; esac
  if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 28 ]; }; then
    REASON=glibc
    fail "Node.js 24 needs glibc 2.28 or newer, and this system has $version (Ubuntu 18.04, Amazon Linux 2 and CentOS 7 are too old). Use a newer Linux (Ubuntu 20.04+, Debian 10+, Fedora, Amazon Linux 2023), or install Node.js 22.23.4+ or 24.22.1+ for it yourself and run this again; it's used from your PATH"
  fi
}

# Node.js 24 LTS from nodejs.org into $DL_HOME, checked against its published SHA-256.
# The .tar.xz when tar can unpack it: half the download of the .tar.gz (28 MB, not 53).
install_own_node() {
  base="${DL_NODE_DIST:-https://nodejs.org/dist/latest-v24.x}"
  if [ "$1" = linux ]; then check_glibc; fi
  step "Installing Node.js 24"
  REASON=fetch
  sums=$(curl -fsSL --proto '=https' --tlsv1.2 "$base/SHASUMS256.txt") || fail "couldn't reach nodejs.org to download Node.js (check this computer's internet connection or proxy, then run this again)"
  ext=tar.gz
  if can_unxz "$1"; then ext=tar.xz; fi
  want="-$1-$2.$ext"
  file=$(printf '%s\n' "$sums" | awk -v want="$want" 'substr($2, length($2) - length(want) + 1) == want { print $2; exit }')
  expected=$(printf '%s\n' "$sums" | awk -v file="$file" '$2 == file { print $1; exit }')
  if [ -z "$file" ] || [ -z "$expected" ]; then fail "nodejs.org has no Node.js 24 for $1-$2"; fi
  download="$DL_HOME/$file.download"
  REASON=download
  download "$base/$file" "$download" "Downloading Node.js 24"
  STEP="Installing Node.js 24"
  REASON=checksum
  if [ "$(sha256_of "$download")" != "$expected" ]; then
    rm -f "$download"
    fail "the Node.js download didn't match its checksum; try again"
  fi
  dir="${file%."$ext"}"
  # Unpacked aside, then moved into place as $DL_HOME/node itself: one copy of Node, with no
  # versioned directory (or link to one) beside it.
  staging="$DL_HOME/node.unpacking"
  rm -rf "$staging"
  mkdir -p "$staging"
  if [ "$ext" = tar.xz ]; then unpack=-xJf; else unpack=-xzf; fi
  REASON=unpack
  quietly "unpacking Node.js" tar "$unpack" "$download" -C "$staging"
  rm -f "$download"
  [ -x "$staging/$dir/bin/node" ] || fail "the Node.js download has no $dir/bin/node"
  # What dl never uses: the C headers for building native addons (node-gyp downloads its own
  # when it needs them; 67 MB) and the docs.
  rm -rf "$staging/$dir/include" "$staging/$dir/share/doc" "$staging/$dir/share/man" "$staging/$dir/CHANGELOG.md" "$staging/$dir/README.md"
  # The one before: a directory, or (from earlier versions of this script) a link to a
  # node-v* directory beside it. A dl still running keeps its open files.
  rm -rf "${DL_HOME:?}/node"
  mv "$staging/$dir" "$DL_HOME/node"
  rm -rf "$staging"
  for old in "$DL_HOME"/node-v*; do
    if [ -e "$old" ]; then rm -rf "$old"; fi
  done
  # It has to run here before anything else is asked of it: a Node that can't start (a 32-bit
  # system, an old or missing glibc, a folder mounted noexec) used to fail as "missing the fix".
  REASON=run
  if ! own_version=$("$DL_HOME/node/bin/node" -v 2>"$LOG.node"); then
    # The first line of what it said, without the shell's "sh: 1: " in front.
    why=$(grep -v '^[[:space:]]*$' "$LOG.node" 2>/dev/null | head -n 1 | sed 's/^[^ ]*sh: [0-9]*: //')
    rm -f "$LOG.node"
    rm -rf "${DL_HOME:?}/node"
    case $why in
      *GLIBC_*) REASON=glibc; fail "Node.js 24 doesn't run on this system: it needs glibc 2.28 or newer (${why}). Use a newer Linux (Ubuntu 20.04+, Debian 10+, Fedora, Amazon Linux 2023), or install Node.js 22.23.4+ or 24.22.1+ from your package manager and run this again" ;;
    esac
    fail "Node.js 24 from nodejs.org doesn't run on this computer ($(uname -s) $(uname -m)${why:+: $why}). Install Node.js 22.23.4+ or 24.22.1+ yourself (https://nodejs.org/en/download) and run this again; it's used from your PATH"
  fi
  rm -f "$LOG.node"
  REASON=unpatched
  node_is_patched "$DL_HOME/node/bin/node" || fail "the Node.js from nodejs.org ($own_version) is missing the Node.js security fix"
  step_done "Installed Node.js" "$("$DL_HOME/node/bin/node" -v) · in $(tilde "$DL_HOME/node")"
}

# The startup file of the user's shell ($1: darwin or linux).
shell_rc() {
  case $(basename "${SHELL:-sh}") in
    zsh) echo "${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash) if [ "$1" = darwin ]; then echo "$HOME/.bash_profile"; else echo "$HOME/.bashrc"; fi ;;
    fish) echo "$HOME/.config/fish/conf.d/directionallylocal.fish" ;;
    *) echo "$HOME/.profile" ;;
  esac
}

# A path as the person would type it, with ~ for the home directory.
tilde() {
  case ${HOME:-/}:$1 in
    /:*) printf '%s' "$1" ;;
    *:"$HOME"/*) printf '~%s' "${1#"$HOME"}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# The same for a command to paste: $HOME, as ~ isn't expanded inside the command's quotes.
# shellcheck disable=SC2016
home_var() {
  case ${HOME:-/}:$1 in
    /:*) printf '%s' "$1" ;;
    *:"$HOME"/*) printf '$HOME%s' "${1#"$HOME"}" ;;
    *) printf '%s' "$1" ;;
  esac
}

on_path() {
  case ":$PATH:" in *":$1:"*) return 0 ;; esac
  return 1
}

# A piped install can't change the PATH of the shell it was started from, so the line
# add_to_path writes only reaches new shells. For dl to work in this terminal as well, link it
# into a directory of the user's own that this shell already has on PATH: ~/.local/bin (which
# Ubuntu's ~/.profile adds when it exists) or ~/bin. Never replaces a dl that isn't ours.
link_on_path() {
  # Homebrew's folders too, which are on PATH on most developers' Macs when ~/.local/bin isn't:
  # only when they're the user's own to write to (Homebrew's), never as root.
  linkdirs="$HOME/.local/bin $HOME/bin"
  if [ "$(id -u)" != 0 ]; then linkdirs="$linkdirs /opt/homebrew/bin /usr/local/bin"; fi
  for linkdir in $linkdirs; do
    if ! { on_path "$linkdir" && [ -d "$linkdir" ] && [ -w "$linkdir" ]; }; then continue; fi
    linked=""
    for name in dl directionallylocal; do
      if [ -e "$linkdir/$name" ] || [ -L "$linkdir/$name" ]; then
        [ "$(readlink "$linkdir/$name" 2>/dev/null)" = "$DL_HOME/bin/$name" ] || continue
      fi
      ln -sfn "$DL_HOME/bin/$name" "$linkdir/$name"
      if [ "$name" = dl ]; then linked=1; fi
    done
    if [ -n "$linked" ]; then
      step "Linking dl into $(tilde "$linkdir")"
      step_done "Linked dl into $(tilde "$linkdir")" "works in this terminal too"
      return 0
    fi
  done
  return 1
}

# The line that puts $DL_HOME/bin on PATH, in the startup file of the user's shell.
add_to_path() {
  rc=$(shell_rc "$1")
  if [ -f "$rc" ] && grep -qF "$DL_HOME/bin" "$rc"; then
    return 0
  fi
  step "Adding dl to your PATH"
  # The $PATH in these lines is for the shell to expand when it starts, not now. `dl uninstall`
  # takes out exactly these two lines (and the blank one before them).
  # shellcheck disable=SC2016
  case $rc in
    *.fish) line=$(printf 'set -gx PATH "%s" $PATH' "$DL_HOME/bin") ;;
    *) line=$(printf 'export PATH="%s:$PATH"' "$DL_HOME/bin") ;;
  esac
  if { mkdir -p "$(dirname "$rc")" && printf '\n# Directionally Local (dl)\n%s\n' "$line" >>"$rc"; } 2>/dev/null; then
    step_done "Added dl to your PATH" "in $(tilde "$rc")"
    return 0
  fi
  # A startup file that can't be written (read-only, or managed by Nix or home-manager) doesn't
  # fail the install: dl is installed, the person adds the line. From here on it's as with
  # DL_NO_MODIFY_PATH=1, so the end says how to use dl in this terminal too.
  if [ -n "$FANCY" ]; then printf '\r\033[2K'; fi
  say "  Couldn't write to $(tilde "$rc"), so dl isn't on your PATH in new terminals yet."
  # shellcheck disable=SC2016
  case $rc in
    *.fish) shown=$(printf 'set -gx PATH "%s" $PATH' "$(home_var "$DL_HOME/bin")") ;;
    *) shown=$(printf 'export PATH="%s:$PATH"' "$(home_var "$DL_HOME/bin")") ;;
  esac
  remind "Add this to your shell startup file yourself: $shown"
  DL_NO_MODIFY_PATH=1
}

# DL_REFERRAL as the free tier service takes it: a GitHub login, lowercased. Fails for anything else.
normalize_referral() {
  code=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  case $code in
    ""|-*|*-|*[!a-z0-9-]*) return 1 ;;
  esac
  [ "${#code}" -le 39 ] || return 1
  printf '%s' "$code"
}

# The referral, kept for dl until the free tier sign-in (dl deletes it then). The first one
# stays: a second link before signing in doesn't replace it. Never fails the install.
keep_referral() {
  config="${XDG_CONFIG_HOME:-$HOME/.config}"
  file="$config/directionallylocal/pending-referral"
  if [ -e "$file" ]; then return 0; fi
  (umask 077 && mkdir -p "$config/directionallylocal" && printf '%s\n' "$DL_REFERRAL" >"$file") 2>/dev/null || true
}

# ENG-963: a normalized campaign tag (lowercase, [a-z0-9][a-z0-9._-]{0,63}) or nothing.
source_tag() {
  tag=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  case $tag in ""|*[!a-z0-9._-]*) return 1 ;; esac
  case $tag in [a-z0-9]*) ;; *) return 1 ;; esac
  [ "${#tag}" -le 64 ] || return 1
  printf '%s' "$tag"
}

# ENG-988: a valid first-party visitor id (dl_vid): 8 to 64 letters, digits, "-" or "_", starting alnum, or nothing.
source_visitor() {
  visitor=$(printf '%s' "$1" | tr -d '[:space:]')
  case $visitor in ""|*[!A-Za-z0-9_-]*) return 1 ;; esac
  case $visitor in [A-Za-z0-9]*) ;; *) return 1 ;; esac
  [ "${#visitor}" -ge 8 ] && [ "${#visitor}" -le 64 ] || return 1
  printf '%s' "$visitor"
}

# A referring host as the service takes it (lowercase, no www., no scheme or path), or nothing.
source_host() {
  host=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  case $host in www.*) host=${host#www.} ;; esac
  case $host in ""|*[!a-z0-9.-]*|.*|*.|-*|*-) return 1 ;; esac
  [ "${#host}" -le 100 ] || return 1
  printf '%s' "$host"
}

# Where this install started, kept for dl's first try-key source (ENG-963): the dl.new install
# command's first-touch campaign (DL_UTM_SOURCE/MEDIUM/CAMPAIGN/CONTENT, DL_REFERRER), the page
# (DL_INSTALL_VIA: home, invite, continue) and an invite link's code (DL_REFERRAL). One key=value
# line each in ~/.config/directionallylocal/pending-source, only valid values, and the first file
# kept stays (first touch is first). dl reads it when it asks for a try key. Never fails the install.
keep_source() {
  config="${XDG_CONFIG_HOME:-$HOME/.config}"
  file="$config/directionallylocal/pending-source"
  if [ -e "$file" ]; then return 0; fi
  body=""
  value=$(source_tag "${DL_UTM_SOURCE:-}") || value=""
  if [ -n "$value" ]; then body="${body}utm_source=$value
"; fi
  value=$(source_tag "${DL_UTM_MEDIUM:-}") || value=""
  if [ -n "$value" ]; then body="${body}utm_medium=$value
"; fi
  value=$(source_tag "${DL_UTM_CAMPAIGN:-}") || value=""
  if [ -n "$value" ]; then body="${body}utm_campaign=$value
"; fi
  value=$(source_tag "${DL_UTM_CONTENT:-}") || value=""
  if [ -n "$value" ]; then body="${body}utm_content=$value
"; fi
  value=$(source_host "${DL_REFERRER:-}") || value=""
  if [ -n "$value" ]; then body="${body}referrer=$value
"; fi
  via=$(printf '%s' "${DL_INSTALL_VIA:-}" | tr '[:upper:]' '[:lower:]')
  case $via in home|invite|continue) body="${body}via=$via
" ;; esac
  value=$(normalize_referral "${DL_REFERRAL:-}") || value=""
  if [ -n "$value" ]; then body="${body}referral=$value
"; fi
  # ENG-988: the first-party visitor id (dl_vid) the install command carried, kept for dl's
  # try-key and sign-in requests; also reported on the install count.
  value=$(source_visitor "${DL_VISITOR_ID:-}") || value=""
  if [ -n "$value" ]; then body="${body}visitor_id=$value
"; COUNT_VISITOR_ID=$value; fi
  if [ -z "$body" ]; then return 0; fi
  (umask 077 && mkdir -p "$config/directionallylocal" && printf '%s' "$body" >"$file") 2>/dev/null || true
  return 0
}

# DL_INSTALL_CODE as dl.new issues it: 22 to 64 base64url characters. Fails for anything else.
valid_install_code() {
  case $1 in
    ""|*[!A-Za-z0-9_-]*) return 1 ;;
  esac
  [ "${#1}" -ge 22 ] && [ "${#1}" -le 64 ]
}

# The install code, kept for dl's next start (dl deletes it then): when dl isn't started here,
# the first dl run still signs in with it. The newest one replaces an older one. Never fails the install.
keep_install_code() {
  config="${XDG_CONFIG_HOME:-$HOME/.config}"
  file="$config/directionallylocal/pending-install-code"
  (umask 077 && mkdir -p "$config/directionallylocal" && printf '%s\n' "$DL_INSTALL_CODE" >"$file") 2>/dev/null || true
}

# ENG-889: this install's random id, kept in dl's config dir. The install count and dl's sign-in
# (dl-key.ts) carry the same id, so the funnel can join install → login → account → key → first
# request for one person. 16 random bytes as 32 hex characters; it names the install, never the
# person. An earlier id is reused; a read-only home just sends no id. Off with DL_NO_TELEMETRY,
# DO_NOT_TRACK or CI: no id is created or sent. Never fails the install.
keep_install_id() {
  COUNT_INSTALL_ID=""
  case "${DL_NO_TELEMETRY:-}" in ""|0|false) ;; *) return 0 ;; esac
  case "${DO_NOT_TRACK:-}" in ""|0|false) ;; *) return 0 ;; esac
  if [ -n "${CI:-}" ]; then return 0; fi
  if [ -z "${XDG_CONFIG_HOME:-}" ] && [ -z "${HOME:-}" ]; then return 0; fi
  config="${XDG_CONFIG_HOME:-$HOME/.config}"
  dir="$config/directionallylocal"
  file="$dir/install-id"
  id=""
  if [ -f "$file" ]; then
    id=$(head -n 1 "$file" 2>/dev/null | tr -d ' \r\n')
  fi
  case $id in
    *[!0-9a-f]*) id="" ;;
  esac
  if [ "${#id}" -ne 32 ]; then
    id=$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')
    case $id in
      ""|*[!0-9a-f]*) return 0 ;;
    esac
    if [ "${#id}" -ne 32 ]; then return 0; fi
    (umask 077 && mkdir -p "$dir" && printf '%s\n' "$id" >"$file") 2>/dev/null || true
  fi
  COUNT_INSTALL_ID=$id
}

# dl's prebuilt bundle for this computer (scripts/build-bundle.sh, built by the release
# workflow from the same npm package): one download with a known size, instead of npm looking
# up and fetching ~170 packages one at a time. Unpacks to the same $DL_HOME/dl that npm
# makes. Returns 1, and the install uses npm instead, when there's none for this computer,
# its Node.js or this version, or when anything about it goes wrong. Uses $os, $arch and
# $node from laptop_main. DL_NO_BUNDLE=1 skips it; DL_BUNDLES names another place to get it.
install_bundle() {
  if [ -n "${DL_PACKAGE:-}" ] || [ "${DL_NO_BUNDLE:-}" = "1" ]; then return 1; fi
  # Built against glibc: Alpine and other musl Linux use npm.
  if [ "$os" = linux ] && ls /lib/ld-musl-* >/dev/null 2>&1; then return 1; fi
  bundles="${DL_BUNDLES:-https://dl.new/dl}"
  list=$(curl -fsSL --proto '=https' --tlsv1.2 "$bundles/${DL_VERSION:-latest}/dl-bundles.txt" 2>/dev/null) || return 1
  # The list is signed with minisign: verify it against the embedded public key before trusting
  # any line. Node's crypto checks Ed25519 over BLAKE2b-512 ("ED", minisign's default) or the
  # raw file ("Ed", legacy -l), so no minisign binary is needed on this computer.
  sig=$(curl -fsSL --proto '=https' --tlsv1.2 "$bundles/${DL_VERSION:-latest}/dl-bundles.txt.minisig" 2>/dev/null) || sig=""
  if [ -z "$sig" ]; then
    fail "The prebuilt bundle list has no signature, so the install stopped. To install with npm instead, run: DL_NO_BUNDLE=1 curl -fsSL https://dl.new | sh"
  fi
  if ! printf '%s\n' "$list" | "$node" -e '
const crypto=require("node:crypto"),fs=require("node:fs");
const [pubB64,sigText]=process.argv.slice(1);
const pub=Buffer.from(String(pubB64||"").trim(),"base64");
if(pub.length!==42||pub.subarray(0,2).toString("latin1")!=="Ed")process.exit(2);
const raw=pub.subarray(10,42);
const sigLine=String(sigText||"").split(/\r?\n/).find(l=>l.trim()&&!l.startsWith("untrusted comment:"));
const blob=Buffer.from((sigLine||"").trim(),"base64");
if(blob.length!==74)process.exit(3);
const alg=blob.subarray(0,2).toString("latin1");
const sig=blob.subarray(10,74);
const msg=fs.readFileSync(0);
let data=msg;
if(alg==="ED")data=crypto.createHash("blake2b512").update(msg).digest();
else if(alg!=="Ed")process.exit(4);
const key=crypto.createPublicKey({key:Buffer.concat([Buffer.from("302a300506032b6570032100","hex"),raw]),format:"der",type:"spki"});
process.exit(crypto.verify(null,data,key,sig)?0:1);
' "$DL_BUNDLES_PUBKEY" "$sig" >/dev/null 2>&1; then
    fail "The prebuilt bundle list failed its signature check, so the install stopped. To install with npm instead, run: DL_NO_BUNDLE=1 curl -fsSL https://dl.new | sh"
  fi
  # Lines of PLATFORM FILE SHA256 BYTES NODE_MAJOR; a bundle's native parts are built for one
  # major version of Node.js, so it's used only with that one.
  major=$("$node" -v 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/')
  line=$(printf '%s\n' "$list" | awk -v p="$os-$arch" -v m="$major" '$1 == p && $5 == m && $2 ~ /^dl-[0-9A-Za-z.+-]+\.tar\.gz$/ && length($3) == 64 && $3 ~ /^[0-9a-f]+$/ && $4 ~ /^[0-9]+$/ { print $2, $3, $4; exit }')
  [ -n "$line" ] || return 1
  file=${line%% *}
  rest=${line#* }
  sum=${rest%% *}
  bytes=${rest#* }
  version=${file#dl-}
  version=${version%-"$os-$arch".tar.gz}
  archive="$DL_HOME/$file.download"
  SOFT=1
  if ! download "$bundles/$version/$file" "$archive" "Downloading dl" "$bytes"; then
    bundle_failed "the download didn't finish"
    return 1
  fi
  if [ "$(sha256_of "$archive")" != "$sum" ]; then
    rm -f "$archive"
    fail "The prebuilt download didn't match the signed list (checksum mismatch), so the install stopped. To install with npm instead, run: DL_NO_BUNDLE=1 curl -fsSL https://dl.new | sh"
  fi
  step "Unpacking dl"
  staging="$DL_HOME/dl.unpacking"
  rm -rf "$staging"
  mkdir -p "$staging"
  SOFT=1
  if ! quietly "unpacking dl" tar -xzf "$archive" -C "$staging" || [ ! -f "$staging/lib/node_modules/directionallylocal/bin/directionallylocal.mjs" ]; then
    rm -rf "$staging"
    bundle_failed "it didn't unpack"
    return 1
  fi
  rm -f "$archive"
  rm -rf "${DL_HOME:?}/dl"
  mv "$staging" "$DL_HOME/dl"
}

# The bundle was there but didn't work: say so, once, before npm takes over.
bundle_failed() {
  rm -f "$archive"
  hint "The prebuilt download didn't work ($1); installing with npm instead."
}

# A laptop (or any Linux machine, as root too): everything under $DL_HOME, as this user; no
# sudo, no services.
laptop_main() {
  case $(uname -s) in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "this works on macOS and Linux (found $(uname -s)); on Windows, run it inside WSL 2" ;;
  esac
  # Android (Termux): Linux to uname, but not glibc Linux, so neither nodejs.org's Node nor
  # Autopilot's terminal renderer runs there (Termux's own nodejs reports itself as android, which
  # the renderer isn't built for). An Ubuntu inside Termux (proot-distro) is regular arm64 Linux.
  if [ "$os" = linux ] && is_termux; then
    REASON=termux
    fail "Android (Termux) can't run dl directly: Node.js from nodejs.org and Autopilot's terminal renderer are built for regular Linux, not Android. Run it in Ubuntu inside Termux instead:
    pkg install proot-distro && proot-distro install ubuntu && proot-distro login ubuntu
  then, in that Ubuntu: apt update && apt install -y curl && curl -fsSL https://dl.new | sh"
  fi
  case $(uname -m) in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64) arch=x64 ;;
    armv6*|armv7*|armv8l|arm|armhf)
      REASON=arm32
      fail "this is 32-bit ARM ($(uname -m)), and Node.js 24 and Autopilot need 64-bit: on a Raspberry Pi 3, 4 or 5 install the 64-bit Raspberry Pi OS (or another arm64 Linux) and run this again" ;;
    *) fail "Node.js has no build for this CPU ($(uname -m)); dl runs on 64-bit Intel/AMD (x86_64) and ARM (arm64)" ;;
  esac
  # A 64-bit kernel with a 32-bit system on it (32-bit Raspberry Pi OS on a Pi 4 or 5 says
  # aarch64): an arm64 Node can't start there, and there's no 32-bit Node.js 24.
  if [ "$os" = linux ] && [ "$(getconf LONG_BIT 2>/dev/null)" = 32 ]; then
    REASON=arm32
    fail "this is a 64-bit processor running a 32-bit system ($(uname -m) kernel, 32-bit programs; e.g. 32-bit Raspberry Pi OS), and Node.js 24 and Autopilot need a 64-bit one: install the 64-bit Raspberry Pi OS (or another arm64 Linux) and run this again"
  fi
  # On a Mac, root is sudo by mistake. On Linux root is a user like any other (HOME=/root), but
  # not with someone else's home: a sudo that kept HOME would leave root's files in it.
  if [ "$(id -u)" -eq 0 ]; then
    [ "$os" = linux ] || fail "on a laptop, run it as yourself, without sudo: it installs into your home directory"
    # shellcheck disable=SC3067 # test -O works in dash, bash and busybox sh, the shells this runs under
    if [ -z "${DL_HOME_SET:-}" ] && [ -d "${HOME:-/}" ] && [ ! -O "${HOME:-/}" ]; then
      fail "$HOME isn't root's home; run it as yourself, without sudo (or as root: sudo -H sh)"
    fi
  fi
  [ -n "${HOME:-}" ] || [ "$DL_HOME" != "/.directionallylocal" ] || fail "HOME isn't set; set it, or DL_HOME=DIR"
  command -v curl >/dev/null 2>&1 || fail "curl is needed; install it with your package manager (e.g. apt install curl) and run this again"
  # Minimal images (Amazon Linux's container, for one) can lack them; the downloads are tarballs.
  REASON=tools
  { command -v tar && command -v gzip; } >/dev/null 2>&1 || fail "tar and gzip are needed; install them with your package manager (e.g. dnf install tar gzip) and run this again"
  # Alpine and other musl Linux: Autopilot's terminal renderer, nodejs.org's Node and dl's
  # bundle are all built for glibc, so the agent can't start there even with the system's Node.
  if [ "$os" = linux ] && ls /lib/ld-musl-* >/dev/null 2>&1; then
    REASON=musl
    fail "Alpine and other musl Linux can't run Autopilot (its terminal renderer is built for glibc); use a glibc distribution such as Ubuntu, Debian, Fedora or Amazon Linux"
  fi
  mkdir -p "$DL_HOME/bin"
  chmod 700 "$DL_HOME"

  # A Node that's new enough is used where it is; otherwise dl gets its own, which goes on
  # PATH only for dl and what it starts (Autopilot, npm), not for your shell.
  STAGE=node
  REASON=""
  own=""
  if node_is_patched; then
    node=$(command -v node)
  else
    if ! node_is_patched "$DL_HOME/node/bin/node"; then
      install_own_node "$os" "$arch"
    fi
    node="$DL_HOME/node/bin/node"
    own=1
  fi
  node_dir=$(dirname "$node")
  npm="$node_dir/npm"
  [ -x "$npm" ] || npm=npm

  STAGE=install_dl
  REASON=""
  package="${DL_PACKAGE:-directionallylocal@${DL_VERSION:-latest}}"
  step "Installing dl"
  dl_started=$(date +%s)
  if ! install_bundle; then
    install_with_npm
  fi
  STEP="Installing dl"
  entry="$DL_HOME/dl/lib/node_modules/directionallylocal/bin/directionallylocal.mjs"
  [ -f "$entry" ] || fail "npm installed $package, but $entry is missing"
  # $PATH and $@ in the wrappers are theirs to expand when dl runs.
  # shellcheck disable=SC2016
  for name in dl directionallylocal; do
    if [ -n "$own" ]; then
      printf '#!/bin/sh\n# Written by the Directionally Local install script.\nexport PATH="%s:$PATH"\nexec "%s" "%s" "$@"\n' "$node_dir" "$node" "$entry" >"$DL_HOME/bin/$name"
    else
      printf '#!/bin/sh\n# Written by the Directionally Local install script.\nexec "%s" "%s" "$@"\n' "$node" "$entry" >"$DL_HOME/bin/$name"
    fi
    chmod 755 "$DL_HOME/bin/$name"
  done
  COUNT_VERSION=$("$DL_HOME/bin/dl" --version 2>/dev/null || echo "")
  step_done "Installed dl" "dl $COUNT_VERSION · in $(tilde "$DL_HOME") · $(clock $(($(date +%s) - dl_started)))"

  STAGE=path
  REASON=""
  if [ "${DL_NO_MODIFY_PATH:-}" != "1" ]; then
    add_to_path "$os"
  fi
  # Whether typing dl in this terminal finds it; when it doesn't, the one line that fixes it.
  fix=""
  if ! on_path "$DL_HOME/bin" && ! link_on_path; then
    if [ "${DL_NO_MODIFY_PATH:-}" = "1" ]; then
      fix="export PATH=\"$(home_var "$DL_HOME/bin"):\$PATH\""
    else
      rc=$(shell_rc "$os")
      # sh and dash have no `source`.
      case $rc in */.profile) fix=". $(tilde "$rc")" ;; *) fix="source $(tilde "$rc")" ;; esac
    fi
  fi
  # dl isn't started here: the install ends with `dl claude`, `dl codex`… for the coding agents
  # found on this computer (start_lines), so the first thing typed is what starts it every time.
  # DL_START=1, at a terminal: straight into dl in this folder as before (sign in at dl.new,
  # then pick the agent). (DL_TTY stands in for the terminal in tests.)
  tty="${DL_TTY:-/dev/tty}"
  start=""
  if [ "${DL_START:-}" = "1" ] && [ "${DL_NO_START:-}" != "1" ] && (exec <"$tty") 2>/dev/null; then start=1; fi
  # When dl isn't started here, the "Then run: … && dl" line at the end says the same as
  # "Next time, …", so only one of the two is printed.
  if [ -n "$fix" ]; then
    say ""
    if [ "${DL_NO_MODIFY_PATH:-}" = "1" ]; then
      remind "dl isn't on your PATH. To use it, run: $fix"
    elif [ -n "$start" ]; then
      remind "Next time, open a new terminal or run: $fix"
    fi
  fi

  keep_source
  if [ -n "${DL_REFERRAL:-}" ]; then keep_referral; fi
  if [ -n "${DL_INSTALL_CODE:-}" ]; then keep_install_code; fi
  # Installed: counted now, before dl starts (what dl does after is dl's, not the install's).
  count_install ok

  if [ -n "$start" ]; then
    say ""
    code=0
    # DL_REFERRAL and DL_INSTALL_CODE (exported in main) go with it: dl passes them to Autopilot.
    "$DL_HOME/bin/dl" <"$tty" || code=$?
    # Back at the shell this script was piped from, where dl isn't on PATH yet: say so now,
    # when it's needed, as the lines above have scrolled away.
    if [ -n "$fix" ]; then remind "To use dl in this terminal, run: $fix"; fi
    return "$code"
  fi
  # DL_NO_START=1 (dl.new/continue, which starts dl itself next): just the one line.
  if [ "${DL_NO_START:-}" != "1" ] && start_lines "$fix"; then return 0; fi
  if [ -n "$fix" ]; then remind "Then run: $fix && dl"; else say "  Then type: dl"; fi
  tip "dl signs you in at dl.new, then opens your own coding agent (Claude Code, OpenCode, Cursor…) on your plan."
}

# The install's last lines: `dl claude`, `dl codex`… for each coding agent found here, from
# `dl agents --plain` ("dl claude<TAB>use your tokens in Claude Code"). $1 is the line that puts dl
# on this terminal's PATH, if one's needed. Fails (prints nothing) when dl lists nothing.
start_lines() {
  lines=$("$DL_HOME/bin/dl" agents --plain </dev/null 2>/dev/null) || lines=""
  case $lines in "dl"*) ;; *) return 1 ;; esac
  say ""
  if [ -n "$1" ] && [ "${DL_NO_MODIFY_PATH:-}" != "1" ]; then
    remind "First, in this terminal: $1"
    tip "New terminals don't need it."
    say ""
  fi
  say "  To start, type:"
  tab=$(printf '\t')
  printf '%s\n' "$lines" | while IFS="$tab" read -r cmd label; do
    [ -n "$cmd" ] || continue
    if [ -n "$FANCY" ]; then printf '    \033[1m%-15s\033[0m%s\n' "$cmd" "$label"; else printf '    %-15s%s\n' "$cmd" "$label"; fi
  done
  tip "The first one signs you in at dl.new."
}

# dl from npm (no bundle for this computer, or it didn't work). Uses $package, $npm, $node and
# $node_dir from laptop_main.
install_with_npm() {
  STEP="Installing dl"
  # npm's download cache, and the Node.js headers node-gyp fetches to build a native module,
  # go in a folder of their own that's removed afterwards: dl's packages are installed once,
  # and kept in ~/.npm and ~/.cache/node-gyp they'd take another 190 MB.
  # --loglevel=info puts each download in the log, which is where watch_npm reads the progress from.
  # --ignore-scripts: no dependency's install script runs. dl needs none of them but
  # isolated-vm's, and that one only without a prebuilt binary (build_isolated_vm).
  NPM_CACHE="$DL_HOME/npm-cache"
  rm -rf "$NPM_CACHE"
  WATCH=watch_npm
  quietly "installing $package" env PATH="$node_dir:$PATH" npm_config_devdir="$NPM_CACHE/node-gyp" "$npm" install -g --prefix "$DL_HOME/dl" --cache "$NPM_CACHE" --no-audit --no-fund --no-update-notifier --loglevel=info --ignore-scripts "$package"
  build_isolated_vm
  rm -rf "$NPM_CACHE"
}

# isolated-vm, Autopilot's sandbox for Code Mode (an optional dependency), loads a prebuilt
# binary for Linux x64 and arm64 and Apple Silicon on Node.js 22 and 24. Anywhere else (an
# Intel Mac, another Node.js) it has to be compiled: then its own install script runs, and no
# other package's. When that fails, dl still installs: Autopilot calls tools directly instead.
build_isolated_vm() {
  ivm=$(find "$DL_HOME/dl/lib/node_modules/directionallylocal" -type d -path '*/node_modules/isolated-vm' 2>/dev/null | head -n 1)
  [ -n "$ivm" ] || return 0
  if "$node" -e 'require(require("path").resolve(process.argv[1]))' "$ivm" >/dev/null 2>&1; then return 0; fi
  step "Building native parts (one time, ~1 min)"
  SOFT=1
  # shellcheck disable=SC2016 # $1 and $@ are for that sh -c to expand
  if ! quietly "building isolated-vm" sh -c 'cd "$1" && shift && exec "$@"' sh "$ivm" env PATH="$node_dir:$PATH" npm_config_devdir="$NPM_CACHE/node-gyp" "$npm" run install --cache "$NPM_CACHE" --no-update-notifier --foreground-scripts; then
    hint "Couldn't build isolated-vm for Code Mode; Autopilot calls tools directly instead."
  fi
  STEP="Installing dl"
  step "$STEP"
}

# A line the person needs to act on: bold, so it stands out from the steps above.
remind() {
  if [ -n "$FANCY" ]; then printf '  \033[1m%s\033[0m\n' "$*"; else say "  $*"; fi
}

# A tip after the line to act on: dim, so it doesn't compete with it.
tip() {
  if [ -n "$FANCY" ]; then printf '  \033[2m%s\033[0m\n' "$*"; else say "  $*"; fi
}

# Wrapped in a function so a truncated download never runs half a script.
main() {
  if [ -n "$FANCY" ]; then printf '\n  \033[1mDirectionally Local\033[0m\n\n'; else say "Directionally Local"; fi
  case "${DL_MODE:-}" in
    ""|server|laptop) ;;
    *) fail "DL_MODE is server or laptop (got ${DL_MODE})" ;;
  esac
  keep_install_id
  # An invite link's code stays in the environment of dl (and of dl up, through sudo: ROOT_ENV).
  if [ -n "${DL_REFERRAL:-}" ]; then
    if DL_REFERRAL=$(normalize_referral "$DL_REFERRAL"); then
      export DL_REFERRAL
    else
      say "  Ignoring DL_REFERRAL: an invite code is a GitHub username."
      unset DL_REFERRAL
    fi
  fi
  # A personal install command's one-time code (dl.new/i/CODE) goes the same way.
  if [ -n "${DL_INSTALL_CODE:-}" ]; then
    if valid_install_code "$DL_INSTALL_CODE"; then
      export DL_INSTALL_CODE
    else
      say "  Ignoring DL_INSTALL_CODE: it isn't a code from dl.new."
      unset DL_INSTALL_CODE
    fi
  fi
  COUNT_MODE=$(install_mode)
  if [ "$COUNT_MODE" = laptop ] && sudo_without_mode && wants_server; then
    COUNT_MODE=server
    DL_MODE=server
    export DL_MODE
  fi
  if [ "$COUNT_MODE" = laptop ]; then
    laptop_main
    return
  fi

  # Before anything else runs: the secrets go to dl up alone.
  hold_secrets

  if [ "$(id -u)" -ne 0 ] && ! command -v sudo >/dev/null 2>&1; then
    fail "run as root (or install sudo)"
  fi

  [ "$(uname -s)" = "Linux" ] || fail "only Linux servers are supported (found $(uname -s))"
  [ -r /etc/os-release ] || fail "can't identify this Linux distribution (/etc/os-release missing)"
  # shellcheck disable=SC1091
  . /etc/os-release
  case "${ID:-}" in
    ubuntu|debian) ;;
    *) fail "${PRETTY_NAME:-this distribution} isn't supported yet; use Ubuntu 24.04 or 22.04, or Debian 12" ;;
  esac
  export DEBIAN_FRONTEND=noninteractive
  if ! command -v curl >/dev/null 2>&1; then
    quietly "apt-get update" as_root apt-get update -qq
    quietly "installing curl" as_root apt-get install -y -qq curl ca-certificates
  fi

  # Node must have the fixes for CVE-2026-111497 (Brotli RCE via fetch) and CVE-2026-143945
  # (JSON.parse memory corruption in Node 26): 22.23.4+, 24.22.1+ or 26.15.1+, the same rule
  # as this package's engines. A missing or unsupported Node gets 24 LTS
  # (security fixes until April 2028); an unpatched 22, 24 or 26 is upgraded on its own line.
  STAGE=node
  REASON=""
  if ! node_is_patched; then
    line=24
    case "$(node_major)" in 24|26) line=$(node_major) ;; esac
    step "Installing Node.js ${line}"
    add_signed_repo "NodeSource" "$NODESOURCE_KEY_URL" "$NODESOURCE_KEYRING" "$NODESOURCE_FINGERPRINT" \
      "[signed-by=$NODESOURCE_KEYRING] https://deb.nodesource.com/node_${line}.x nodistro main" "$NODESOURCE_LIST"
    quietly "installing Node.js ${line}" as_root apt-get install -y -qq nodejs
    node_is_patched || fail "Node.js $(node -v 2>/dev/null || echo '?') is still missing the Node.js security fix; install 22.23.4+, 24.22.1+ or 26.15.1+ and re-run"
    step_done "Installed Node.js" "$(node -v)"
  fi

  STAGE=install_dl
  REASON=""
  step "Getting the installer"
  if [ -n "${DL_PACKAGE:-}" ]; then
    package=$DL_PACKAGE
  else
    tag=${DL_VERSION:-latest}
    # The exact version behind the tag, from the registry: what's installed is recorded, and
    # `@latest` can't move under the install between the lookup and the download.
    resolved=$(as_root npm view "directionallylocal@$tag" version 2>>"$LOG") || fail "couldn't look up directionallylocal@$tag on npm (check this server's internet connection or proxy, then run this again)"
    resolved=$(printf '%s\n' "$resolved" | tail -n 1 | tr -d '[:space:]')
    case $resolved in
      ""|*[!0-9A-Za-z.+-]*) fail "npm returned no usable version for directionallylocal@$tag (got \"$resolved\")" ;;
    esac
    package="directionallylocal@$resolved"
  fi
  # --ignore-scripts: dl needs no install script on a server. Its only dependency (yaml) has none,
  # and isolated-vm (Autopilot's optional sandbox) isn't installed with dl here: `dl up` installs
  # Autopilot into its own release directory, where it builds isolated-vm if it has no prebuilt one.
  quietly "installing $package" as_root npm install -g --no-audit --no-fund --loglevel=error --ignore-scripts "$package"
  COUNT_VERSION=$(dl --version 2>/dev/null || echo "")
  step_done "Got the installer" "dl $COUNT_VERSION"

  # The laptop's setup stops here: it asks for the keys itself and runs `dl up` next,
  # with its own progress display.
  if [ "${DL_INSTALL_ONLY:-}" = "1" ]; then
    count_install ok
    return 0
  fi

  # Prompts read the terminal, not this piped script. Test by opening it: the device
  # node exists even when there's no controlling terminal.
  # dl up continues the same screen, so it skips its own title.
  export DL_TITLE_SHOWN=1
  STAGE=dl_up
  REASON=""
  if (exec </dev/tty) 2>/dev/null; then
    dl_up </dev/tty
  else
    dl_up
  fi
  count_install ok
}

# Root through sudo on Linux (`curl … | sudo sh`) with no DL_MODE: that's the coding agent for
# root, which is what this does, but often the server line without its DL_MODE=server.
sudo_without_mode() {
  [ -z "${DL_MODE:-}" ] && [ "$(id -u)" -eq 0 ] && [ "$(uname -s)" = Linux ] || return 1
  case ${SUDO_USER:-root} in root) return 1 ;; esac
}

# Says what this install is and how to get a server instead; at a terminal, asks whether to set
# up a server (no by default). Without one (piped, unattended), it's only the warning and the
# install goes on. (DL_TTY stands in for the terminal in tests.)
wants_server() {
  ws_tty="${DL_TTY:-/dev/tty}"
  say "  Running as root through sudo: this installs the coding agent for root, in $(tilde "$DL_HOME"), not a server."
  say "  For a server, run: curl -fsSL https://dl.new/install.sh | sudo DL_MODE=server sh"
  if ! (exec <"$ws_tty") 2>/dev/null; then
    say ""
    return 1
  fi
  printf '  Set up this machine as a server instead? [y/N] '
  ws_answer=""
  read -r ws_answer <"$ws_tty" || ws_answer=""
  say ""
  case $ws_answer in y|Y|yes|Yes|YES) return 0 ;; esac
  return 1
}

main "$@"
