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

# Test 2: no Node and nobody to answer: stop with the winget command, and never run winget.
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

$env:Path = "$noNodeBin;$env:SystemRoot\System32"
$command = "Get-Content -Raw '$install' | Invoke-Expression"
$output = 'n' | & $powershellExe -NoProfile -Command $command 2>&1 | Out-String
$exit = $LASTEXITCODE

Check ($exit -eq 1) "child exited $exit, expected 1"
Check ($output -match [regex]::Escape("winget install --id OpenJS.NodeJS.LTS")) "output names the winget command"
Check (-not (Test-Path $marker)) "winget was not run"
if ($failures -eq $before) { Write-Host "PASS no node, no answer" }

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

Remove-Item -Recurse -Force $scratch -ErrorAction SilentlyContinue
if ($failures -gt 0) { exit 1 }
exit 0
