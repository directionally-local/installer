# Directionally Local: one-line install for Windows.
#
#   irm https://dl.new/install.ps1 | iex
#
# Installs the dl CLI with npm, then points you at your coding agent. Windows 10 or 11,
# PowerShell 5.1 or 7, Node.js 22 or newer. No admin rights, no telemetry.
#
# dl is a router: it signs you in at dl.new and opens the coding agent you already use
# (dl claude, dl opencode, dl codex…) on your plan. Running agents on this computer
# (Hotcell sandboxes) is macOS and Linux only; WSL 2 is the way to that on Windows.
#
# Installs nothing else until you ask for background tasks (dl run, dl setup).

$ErrorActionPreference = "Stop"

function Write-Step([string] $Message) {
  Write-Host ""
  Write-Host "  $Message"
}

function Stop-Install([string] $Message) {
  Write-Host ""
  Write-Host "  $Message" -ForegroundColor Red
  exit 1
}

# Node.js 22 or newer, and npm, which ships with it. dl needs the new Node.
$needNode = "dl needs Node.js 22 or newer. Install it from https://nodejs.org (or run: winget install OpenJS.NodeJS.LTS), then run this again."
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Stop-Install $needNode }
$nodeVersion = ""
try { $nodeVersion = (& node -v 2>$null | Out-String).Trim() } catch { Stop-Install $needNode }
if ($nodeVersion -notmatch '^v?([0-9]+)\.[0-9]+\.[0-9]+') { Stop-Install $needNode }
if ([int]$Matches[1] -lt 22) { Stop-Install $needNode }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Stop-Install $needNode }

# --ignore-scripts, like the sh installer: dl needs no dependency install script, and its only
# dependency (yaml) has none.
Write-Step "installing the dl CLI with npm"
& npm install -g directionallylocal@latest --no-audit --no-fund --no-update-notifier --ignore-scripts --loglevel=error
if ($LASTEXITCODE -ne 0) {
  Stop-Install "npm could not install directionallylocal (it exited with code $LASTEXITCODE). Check your connection and try again."
}

# A fresh Node.js install puts npm's global bin folder on PATH for new windows, not this one.
# On Windows the shims sit in the prefix itself (dl.cmd); on PowerShell on Linux or macOS, in
# its bin folder. Either way, this window can use dl now, and the next one gets it from PATH.
$dl = Get-Command dl -ErrorAction SilentlyContinue
if (-not $dl) {
  try {
    $prefix = (& npm config get prefix | Out-String).Trim()
    $sep = [IO.Path]::PathSeparator
    foreach ($bin in @($prefix, (Join-Path $prefix "bin"))) {
      foreach ($name in @("dl.cmd", "dl")) {
        $candidate = Join-Path $bin $name
        if ($bin -and (Test-Path $candidate)) {
          $env:Path = "$bin$sep$env:Path"
          $dl = $candidate
          break
        }
      }
      if ($dl) { break }
    }
  } catch { }
}
if (-not $dl) {
  Stop-Install "dl is installed but not on this window's PATH. Close this window, open a new PowerShell, and run: dl --version"
}

$version = ""
try { $version = (& $dl --version | Out-String).Trim() } catch { }
if ($version) {
  Write-Step "dl $version installed. Next: dl claude."
} else {
  Write-Step "dl is installed. Next: dl claude."
}
Write-Host "  Claude Code, OpenCode and Codex all run natively on Windows. Git for Windows is optional (it only adds the Bash tool);"
Write-Host "  WSL 2 is only for sandboxed commands or a Linux toolchain."
Write-Host ""
