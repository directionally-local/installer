# Directionally Local: one-line install for Windows.
#
#   irm https://dl.new/install.ps1 | iex
#
# Installs the dl CLI with npm, then points you at your coding agent. Windows 10 or 11,
# PowerShell 5.1 or 7, Node.js 22 or newer. No admin rights, no telemetry.
#
# dl is a router: it signs you in at dl.new and opens the coding agent you already use
# (dl claude, dl opencode, dl codex...) on your plan. Running agents on this computer
# (Hotcell sandboxes) is macOS and Linux only; WSL 2 is the way to that on Windows.
#
# Installs nothing else without asking: Node.js via winget if it is missing, and background
# tasks when you run dl run or dl setup.

$ErrorActionPreference = "Stop"

# Every step and every error also goes to a log file, so a window that closes (or a user who
# cannot copy from it) still leaves something to send us. LOCALAPPDATA can be empty under some
# service accounts, and a started-from-cmd window can carry an unexpanded %VAR% there; TEMP is
# the fallback, and the system temp folder is the last one. Logging must never fail the install.
function Get-LogPath {
  try {
    $base = $env:LOCALAPPDATA
    # An unexpanded %VAR% is not a path: Join-Path would throw on it.
    if (-not $base -or "$base".IndexOf("%") -ge 0) { $base = $env:TEMP }
    if (-not $base -or "$base".IndexOf("%") -ge 0) { $base = [IO.Path]::GetTempPath() }
    return (Join-Path $base "dl\install.log")
  } catch {
    return (Join-Path ([IO.Path]::GetTempPath()) "dl\install.log")
  }
}

function Write-Log([string] $Message) {
  try {
    $dir = Split-Path -Parent $script:LogPath
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $stamp = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    Add-Content -Path $script:LogPath -Value "$stamp $Message" -Encoding UTF8
  } catch { }
}

function Write-Step([string] $Message) {
  Write-Log "step: $Message"
  Write-Host ""
  Write-Host "  $Message"
}

# When stdin is redirected there is nobody to press Enter: never pause.
function Test-CanPause {
  try {
    if ([Console]::IsInputRedirected) { return $false }
  } catch { return $false }
  try {
    if (-not [Environment]::UserInteractive) { return $false }
  } catch { }
  return $true
}

# Keep the window open so the user can read the last line. Guarded: with no console, or a
# closed stdin, Read-Host would throw, and that would replace the real error with a confusing one.
function Pause-OnExit {
  if (-not (Test-CanPause)) { return }
  try {
    Write-Host ""
    Write-Host "  Press Enter to close."
    Read-Host | Out-Null
  } catch { }
}

# Stop-Install throws instead of exiting so the exception travels to the top-level catch, where
# it is printed and logged exactly once, and the window still waits for Enter. It never returns,
# so callers can leave it unparenthesised.
function Stop-Install([string] $Message) {
  $exception = New-Object System.Management.Automation.RuntimeException($Message)
  throw $exception
}

# Node.js 22 or newer, and npm, which ships with it. dl needs the new Node.
$nodeDownloads = "open your browser at https://nodejs.org/en/download, download the LTS Windows Installer (64-bit), install it, then close this window, reopen PowerShell and run the one-liner again: irm https://dl.new/install.ps1 | iex"
$needNode = "dl needs Node.js 22 or newer. $nodeDownloads"
$wingetNode = "winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements"
$needWinget = "dl needs Node.js 22 or newer. Run: $wingetNode, then run this again. If winget does not work either, $nodeDownloads"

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
# nothing is installed without a yes. `irm ... | iex` keeps a console that can answer Read-Host;
# the prompt is skipped only when stdin is redirected (CI, `'n' | powershell -Command ...`),
# where Read-Host cannot be answered.
function Install-Node {
  # stdin is redirected (CI, `'n' | powershell -Command ...`), so Read-Host cannot be answered:
  # point at the winget command to run by hand.
  if ([Console]::IsInputRedirected) {
    Stop-Install $needWinget
  }
  # Without winget, that command is useless: point at nodejs.org instead. Windows 10 without
  # App Installer lands here, and the old silent stop was the whole of ENG-403.
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Log "winget not found"
    Stop-Install $needNode
  }
  $answer = Read-Host "  Node.js 22 or newer is missing. Install it with winget now? [y/N]"
  if ("$answer".Trim() -notmatch '^(y|yes)$') { Stop-Install $needWinget }
  Write-Step "installing Node.js LTS with winget (this can take a minute)"
  & winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  if ($LASTEXITCODE -ne 0) {
    Write-Log "winget exited with code $LASTEXITCODE"
    Stop-Install "winget could not install Node.js (it exited with code $LASTEXITCODE). $needNode"
  }
  # winget updates the registry, not this window. Rebuild PATH from it, then look again. The
  # MSI installs under Program Files\nodejs, but winget also has a user-scope install under
  # LOCALAPPDATA\Programs\nodejs; npm's own prefix covers an installer that put node elsewhere.
  $sep = [IO.Path]::PathSeparator
  $parts = @([Environment]::GetEnvironmentVariable("Path", "Machine"), [Environment]::GetEnvironmentVariable("Path", "User")) | Where-Object { $_ }
  if ($parts) { $env:Path = $parts -join $sep }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    $candidates = @()
    if ($env:LocalAppData) { $candidates += (Join-Path $env:LocalAppData "Programs\nodejs") }
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "nodejs") }
    foreach ($nodeDir in $candidates) {
      if (Test-Path (Join-Path $nodeDir "node.exe")) {
        $env:Path = "$nodeDir$sep$env:Path"
        Write-Log "added $nodeDir to PATH for this window"
        break
      }
    }
  }
  if (-not (Test-Node)) {
    try {
      $npmPrefix = (& npm config get prefix 2>$null | Out-String).Trim()
      if ($npmPrefix -and (Test-Path (Join-Path $npmPrefix "node.exe"))) {
        $env:Path = "$npmPrefix$sep$env:Path"
        Write-Log "added npm prefix $npmPrefix to PATH for this window"
      }
    } catch { }
  }
  if (-not (Test-Node)) {
    Write-Log "node still not visible after winget install"
    Stop-Install "Node.js is installed but this window cannot see it yet. Close this window, open a new PowerShell, and run: irm https://dl.new/install.ps1 | iex. If it still fails, $nodeDownloads"
  }
}

# npm's Windows shim for dl is dl.ps1, and a Restricted policy blocks running it. Windows'
# default is Restricted, so a fresh machine needs this user's policy to allow local scripts.
function Enable-ScriptExecution {
  $effective = Get-ExecutionPolicy
  if ($effective -notin @("Restricted", "AllSigned", "Undefined")) { return }
  # Only a Group Policy is out of reach: MachinePolicy and UserPolicy are looked up before
  # CurrentUser, so this user's setting cannot override them. LocalMachine is looked up after
  # CurrentUser, so a machine-wide Restricted policy is not a blocker.
  foreach ($entry in (Get-ExecutionPolicy -List)) {
    if ($entry.Scope -eq "MachinePolicy" -or $entry.Scope -eq "UserPolicy") {
      if ($entry.ExecutionPolicy -notin @("Undefined", "Bypass", "Unrestricted", "RemoteSigned")) {
        Write-Step "a Group Policy sets PowerShell's execution policy to $($entry.ExecutionPolicy) ($($entry.Scope)), so this window cannot change it. Ask IT to allow RemoteSigned."
        return
      }
    }
  }
  try {
    Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force
    # Re-read rather than assume: a Group Policy can still hold the effective policy down, so
    # only claim success when the re-read now allows scripts.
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

try {
  # Nothing before this try may fail silently: the log path is resolved here, guarded, and the
  # log is truncated, so a bad LOCALAPPDATA or TEMP can never end the script with nothing printed
  # and nothing logged, and a re-run never grows the log without bound.
  $script:LogPath = ""
  try {
    $script:LogPath = Get-LogPath
    $logDir = Split-Path -Parent $script:LogPath
    if ($logDir -and -not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    Set-Content -Path $script:LogPath -Value "" -Encoding UTF8
  } catch {
    try { $script:LogPath = Join-Path ([IO.Path]::GetTempPath()) "dl\install.log" } catch { }
  }

  $redirected = $false
  try { $redirected = [Console]::IsInputRedirected } catch { }
  Write-Log "== install started =="
  Write-Log ("PowerShell {0}, OS {1}, 64-bit {2}, interactive {3}" -f $PSVersionTable.PSVersion.ToString(), [Environment]::OSVersion.VersionString, [Environment]::Is64BitOperatingSystem, (-not $redirected))
  Write-Log "log file: $script:LogPath"

  # Remember the console's code page before anything changes it, so the window is left as found.
  try { $script:OriginalCodePage = [Console]::OutputEncoding.CodePage } catch { $script:OriginalCodePage = 0 }

  # A Windows PowerShell 5.1 console is not UTF-8 by default, so an unfamiliar character prints
  # as mojibake or a ?. This script is ASCII, but npm and the tools it prints may not be. Only
  # when a real console would keep it; never write Unicode box drawing.
  if (Test-CanPause) {
    # InputEncoding is the console's own code page, so this cannot hit the .NET IOException that
    # a UTF8 assignment throws on 5.1 (which PowerShell's try/catch does not catch).
    try { [Console]::OutputEncoding = [Console]::InputEncoding } catch { }
    try { chcp 65001 | Out-Null } catch { }
  }

  if (-not (Test-Node)) { Install-Node }

  Enable-ScriptExecution

  # Windows has no prebuilt-bundle list: integrity comes from the npm registry (signatures and
  # provenance) and --ignore-scripts, like the sh installer's npm fallback.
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
  Write-Log "== install finished =="
  try { if ($script:OriginalCodePage -and ([Console]::OutputEncoding.CodePage -ne $script:OriginalCodePage)) { [Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding($script:OriginalCodePage) } } catch { }
  Pause-OnExit
  exit 0
} catch {
  $message = $_.Exception.Message
  Write-Log "ERROR: $message"
  try { Write-Log ("at " + $_.InvocationInfo.PositionMessage) } catch { }
  # A native command's own stderr is not PowerShell's error record; keep it too when there is one.
  if ($Error.Count -gt 0 -and "$($Error[0])" -and "$($Error[0])" -ne $message) {
    Write-Log ("last error: " + "$($Error[0])")
  }
  Write-Host ""
  Write-Host "  $message" -ForegroundColor Red
  Write-Host "  Details saved to $script:LogPath" -ForegroundColor Red
  try { if ($script:OriginalCodePage -and ([Console]::OutputEncoding.CodePage -ne $script:OriginalCodePage)) { [Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding($script:OriginalCodePage) } } catch { }
  Pause-OnExit
  exit 1
}
