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
# Installs nothing else without asking: Node.js via winget if it is missing, and background
# tasks when you run dl run or dl setup.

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
$wingetNode = "winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements"
$needWinget = "dl needs Node.js 22 or newer. Run: $wingetNode, then run this again."

function Test-Node {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return $false }
  $nodeVersion = ""
  try { $nodeVersion = (& node -v 2>$null | Out-String).Trim() } catch { return $false }
  if ($nodeVersion -notmatch '^v?([0-9]+)\.[0-9]+\.[0-9]+') { return $false }
  if ([int]$Matches[1] -lt 22) { return $false }
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { return $false }
  return $true
}

# A fresh Windows has no Node.js, and winget is the least surprising way to get it. Ask first:
# nothing is installed without a yes, and a piped `iex` has nobody to answer.
function Install-Node {
  # A piped `iex` has nobody to answer, so point at the winget command to run by hand.
  if ([Console]::IsInputRedirected) {
    Stop-Install $needWinget
  }
  # Without winget, that command is useless: point at nodejs.org instead.
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Stop-Install $needNode
  }
  $answer = Read-Host "  Node.js 22 or newer is missing. Install it with winget now? [y/N]"
  if ("$answer".Trim() -notmatch '^(y|yes)$') { Stop-Install $needWinget }
  Write-Step "installing Node.js LTS with winget (this can take a minute)"
  & winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  if ($LASTEXITCODE -ne 0) {
    Stop-Install "winget could not install Node.js (it exited with code $LASTEXITCODE). $needNode"
  }
  # winget updates the registry, not this window. Rebuild PATH from it, then look again.
  $sep = [IO.Path]::PathSeparator
  $parts = @([Environment]::GetEnvironmentVariable("Path", "Machine"), [Environment]::GetEnvironmentVariable("Path", "User")) | Where-Object { $_ }
  if ($parts) { $env:Path = $parts -join $sep }
  if ((-not (Get-Command node -ErrorAction SilentlyContinue)) -and $env:ProgramFiles) {
    $nodeDir = Join-Path $env:ProgramFiles "nodejs"
    if (Test-Path (Join-Path $nodeDir "node.exe")) { $env:Path = "$nodeDir$sep$env:Path" }
  }
  if (-not (Test-Node)) {
    Stop-Install "Node.js is installed but this window cannot see it yet. Open a new PowerShell window and run: irm https://dl.new/install.ps1 | iex"
  }
}

if (-not (Test-Node)) { Install-Node }

# npm's Windows shim for dl is dl.ps1, and a Restricted policy blocks running it. Windows'
# default is Restricted, so a fresh machine needs this user's policy to allow local scripts.
function Enable-ScriptExecution {
  $effective = Get-ExecutionPolicy
  if ($effective -notin @("Restricted", "AllSigned", "Undefined")) { return }
  # A Group Policy owns the setting, and CurrentUser cannot override it. A machine-wide policy
  # is just as binding: the effective policy is the most restrictive one, so CurrentUser
  # RemoteSigned cannot beat a LocalMachine Restricted.
  foreach ($entry in (Get-ExecutionPolicy -List)) {
    if ($entry.Scope -eq "LocalMachine") {
      if ($entry.ExecutionPolicy -notin @("Undefined", "Bypass", "Unrestricted", "RemoteSigned")) {
        Write-Step "a machine-wide policy sets PowerShell's execution policy to $($entry.ExecutionPolicy), so this window cannot change it. An administrator has to allow RemoteSigned."
        return
      }
    } elseif ($entry.Scope -eq "MachinePolicy" -or $entry.Scope -eq "UserPolicy") {
      if ($entry.ExecutionPolicy -notin @("Undefined", "Bypass", "Unrestricted", "RemoteSigned")) {
        Write-Step "a Group Policy sets PowerShell's execution policy to $($entry.ExecutionPolicy) ($($entry.Scope)), so this window cannot change it. Ask IT to allow RemoteSigned."
        return
      }
    }
  }
  try {
    Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force
    # The effective policy is the most restrictive one, so a machine-wide setting can still
    # block scripts. Only claim success when the re-read now allows them.
    $after = Get-ExecutionPolicy
    if ($after -in @("Restricted", "AllSigned", "Undefined")) {
      Write-Step "scripts are still blocked by policy, so PowerShell cannot run dl.ps1 yet. dl works from Command Prompt (dl.cmd) meanwhile."
    } else {
      Write-Step "Windows was blocking its own scripts, so this set the PowerShell policy for this user to RemoteSigned. No admin needed."
    }
  } catch {
    Write-Step "could not set the PowerShell policy for this user ($($_.Exception.Message)). Continuing."
  }
}

Enable-ScriptExecution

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
# PowerShell prefers dl.ps1 when resolving dl, and a policy can block that file, so prefer the
# dl.cmd shim npm writes next to it.
$dl = Get-Command dl.cmd -ErrorAction SilentlyContinue
if (-not $dl) {
  $dl = Get-Command dl -ErrorAction SilentlyContinue
  if ($dl -and $dl.Source -like "*.ps1") {
    $cmd = [IO.Path]::ChangeExtension($dl.Source, ".cmd")
    if (Test-Path $cmd) { $dl = $cmd }
  }
}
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
