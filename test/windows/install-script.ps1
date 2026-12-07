# Tests for install.ps1 on Windows PowerShell 5.1. No Pester, no network: a fake node and npm
# stand in for the real ones, and the script runs the way `irm | iex` does.
$ErrorActionPreference = "Continue"

$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$install = Join-Path $repo "install.ps1"
$powershellExe = Join-Path $PSHOME "powershell.exe"

$scratchRoot = $env:RUNNER_TEMP
if (-not $scratchRoot) { $scratchRoot = [IO.Path]::GetTempPath() }
$scratch = Join-Path $scratchRoot ("install-script-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $scratch -Force | Out-Null

$failures = 0
function Check([bool] $Condition, [string] $Message) {
  if (-not $Condition) {
    Write-Host "  FAIL: $Message"
    $script:failures++
  }
}

# Test 1: a Restricted policy is lifted for this user, and the install still works.
$before = $failures
$fakeBin = Join-Path $scratch "bin"
$prefix = Join-Path $scratch "prefix"
New-Item -ItemType Directory -Path $fakeBin -Force | Out-Null
New-Item -ItemType Directory -Path $prefix -Force | Out-Null

$nodeCmd = @'
@echo off
if "%~1"=="-v" echo v22.0.0
exit /b 0
'@
Set-Content -Path (Join-Path $fakeBin "node.cmd") -Value $nodeCmd -Encoding ASCII

$npmCmd = @"
@echo off
if "%~1"=="install" goto install
if "%~1"=="config" goto config
exit /b 0
:install
> "$prefix\dl.cmd" echo @echo off
>> "$prefix\dl.cmd" echo echo 0.0.0-eng370
> "$prefix\dl.ps1" echo Write-Output '0.0.0-eng370'
exit /b 0
:config
echo $prefix
exit /b 0
"@
Set-Content -Path (Join-Path $fakeBin "npm.cmd") -Value $npmCmd -Encoding ASCII

$originalPath = $env:Path
$env:Path = "$fakeBin;$prefix;$originalPath"
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy Restricted -Force

$command = "Get-Content -Raw '$install' | Invoke-Expression; dl --version"
$output = & $powershellExe -NoProfile -Command $command 2>&1 | Out-String
$exit = $LASTEXITCODE

Check ($exit -eq 0) "child exited $exit, expected 0"
Check ($output -match "RemoteSigned") "output mentions RemoteSigned"
Check ($output -match "0\.0\.0-eng370") "dl --version printed the fake version"
Check ((Get-ExecutionPolicy -Scope CurrentUser) -eq "RemoteSigned") "CurrentUser policy is RemoteSigned"
if ($failures -eq $before) { Write-Host "PASS restricted policy install" }

# Test 2: no Node and stdin redirected (CI, a piped command): the script cannot ask, so it stops
# before running winget, prints the winget command and the nodejs.org download, and writes the log.
# A failing-winget stub is on PATH so this test does not depend on what the machine has.
$before = $failures
$noNodeBin = Join-Path $scratch "no-node"
New-Item -ItemType Directory -Path $noNodeBin -Force | Out-Null
$marker = Join-Path $scratch "winget-ran.txt"
$wingetCmd = @"
@echo off
> "$marker" echo ran
exit /b 0
"@
Set-Content -Path (Join-Path $noNodeBin "winget.cmd") -Value $wingetCmd -Encoding ASCII

# Put a winget on PATH that fails, so this test does not depend on the machine having none.
$brokenWingetBin = Join-Path $scratch "broken-winget"
New-Item -ItemType Directory -Path $brokenWingetBin -Force | Out-Null
Set-Content -Path (Join-Path $brokenWingetBin "winget.cmd") -Value "@echo off`nexit /b 1" -Encoding ASCII
$env:Path = "$brokenWingetBin;$noNodeBin;$env:SystemRoot\System32"
$command = "Get-Content -Raw '$install' | Invoke-Expression"
$output = 'y' | & $powershellExe -NoProfile -Command $command 2>&1 | Out-String
$exit = $LASTEXITCODE

Check ($exit -eq 1) "child exited $exit, expected 1"
Check ($output -match [regex]::Escape("winget install --id OpenJS.NodeJS.LTS")) "output names the winget command"
Check (-not (Test-Path $marker)) "the installer's winget was not run"
Check ($output -match [regex]::Escape("https://nodejs.org/en/download")) "output points at nodejs.org/en/download"
Check ($output -match "Details saved to") "output says where the log is"
Check (-not ($output -match "Press Enter to close")) "redirected stdin never pauses"
if ($failures -eq $before) { Write-Host "PASS no node, stdin redirected" }

# Test 3: CurrentUser is looked up before LocalMachine, so a machine-wide Restricted policy is
# overridden for this user rather than reported as an unfixable blocker.
$before = $failures
$env:Path = "$fakeBin;$prefix;$originalPath"
Set-ExecutionPolicy -Scope LocalMachine -ExecutionPolicy Restricted -Force
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy Restricted -Force

$command = "Get-Content -Raw '$install' | Invoke-Expression; dl --version"
$output = & $powershellExe -NoProfile -Command $command 2>&1 | Out-String
$exit = $LASTEXITCODE

Check ($exit -eq 0) "child exited $exit, expected 0"
Check ((Get-ExecutionPolicy -Scope CurrentUser) -eq "RemoteSigned") "CurrentUser policy is RemoteSigned"
Check (-not ($output -match "machine-wide policy")) "output does not claim a machine-wide policy blocks it"
Check (-not ($output -match "still blocked")) "output does not say scripts are still blocked"
Check ($output -match "0\.0\.0-eng370") "dl --version printed the fake version"

# Leave the runner as it was: a LocalMachine Restricted policy would outlive this test.
try { Set-ExecutionPolicy -Scope LocalMachine -ExecutionPolicy Undefined -Force } catch { }
if ($failures -eq $before) { Write-Host "PASS LocalMachine restricted is overridden" }

# Test 4: this is exactly the ENG-403 case, Windows 10 with App Installer missing, so
# `Get-Command winget` finds nothing and the script must stop with a message that says what to do
# instead of closing with nothing (stdin is redirected here, so the pause must stay off). winget is
# hidden the same way Test 5 hides node, by PATH: PATH holds only Test 2's no-node folder and
# System32, so no folder on PATH has anything named winget, and LOCALAPPDATA and TEMP are fresh per
# test. The CI Windows runner may still find winget in its own WindowsApps; the log check below then
# fails loudly rather than passing by accident.
$before = $failures
$t4 = Join-Path $scratch "test4"
$lad = Join-Path $t4 "lad"
$tmp = Join-Path $t4 "tmp"
New-Item -ItemType Directory -Path $lad -Force | Out-Null
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$command = "`$env:Path = '$noNodeBin;$env:SystemRoot\System32'; `$env:LOCALAPPDATA = '$lad'; `$env:TEMP = '$tmp'; Get-Content -Raw '$install' | Invoke-Expression"
$output = 'n' | & $powershellExe -NoProfile -Command $command 2>&1 | Out-String
$exit = $LASTEXITCODE
$log = ""
if (Test-Path (Join-Path $lad "dl\install.log")) { $log = Get-Content -Raw (Join-Path $lad "dl\install.log") }

Check ($exit -eq 1) "child exited $exit, expected 1"
Check ($output -match [regex]::Escape("https://nodejs.org/en/download")) "output points at nodejs.org/en/download"
Check (-not ($output -match [regex]::Escape("winget install --id"))) "output does not offer a winget that is not there"
Check ($output -match "Details saved to") "output says where the log is"
Check (-not ($output -match "Press Enter to close")) "redirected stdin never pauses"
Check ($log -match "winget not found") "log records that winget was not found"
Check (-not ($log -match "winget exited")) "log does not record a winget run"
if ($failures -eq $before) { Write-Host "PASS no node, no winget says nodejs.org" }

# Test 5: every step and error is logged. The child gets an isolated LOCALAPPDATA and TEMP, the
# same way Test 4 does, so the log never shares a path with the real installer; the check reads the
# log from that same isolated folder.
$before = $failures
$t5 = Join-Path $scratch "test5"
$lad = Join-Path $t5 "lad"
$tmp = Join-Path $t5 "tmp"
New-Item -ItemType Directory -Path $lad -Force | Out-Null
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$env:Path = "$noNodeBin;$env:SystemRoot\System32"
$command = "`$env:LOCALAPPDATA = '$lad'; `$env:TEMP = '$tmp'; Get-Content -Raw '$install' | Invoke-Expression"
$output = 'n' | & $powershellExe -NoProfile -Command $command 2>&1 | Out-String
$exit = $LASTEXITCODE
$log = ""
if (Test-Path (Join-Path $lad "dl\install.log")) { $log = Get-Content -Raw (Join-Path $lad "dl\install.log") }

Check ($exit -eq 1) "child exited $exit, expected 1"
Check ($log -match "PowerShell") "log records the PowerShell version"
Check ($log -match "winget not found") "log records why winget was not used"
Check ($log -match "ERROR: dl needs Node\.js 22") "log records the error"
if ($failures -eq $before) { Write-Host "PASS logs steps and errors" }

Remove-Item -Recurse -Force $scratch -ErrorAction SilentlyContinue
if ($failures -gt 0) { exit 1 }
exit 0
