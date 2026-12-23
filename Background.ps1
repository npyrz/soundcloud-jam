# Runs the jam with no window, for a computer you're not sitting at.
#   Background.ps1         start it (again) and show the addresses
#   Background.ps1 -Stop   stop it
param([switch]$Stop)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$pidFile = Join-Path $PSScriptRoot 'jam.pid'
$addressFile = Join-Path $PSScriptRoot 'address.txt'
$logFile = Join-Path $PSScriptRoot 'jam.log'
$script = Join-Path $PSScriptRoot 'server\index.js'

# Only ever stop the jam this folder started, never another Node program.
if (Test-Path $pidFile) {
  $old = Get-CimInstance Win32_Process -Filter "ProcessId=$([int](Get-Content $pidFile))"
  if ($old -and $old.CommandLine -and $old.CommandLine.Contains($script)) {
    taskkill /T /F /PID $old.ProcessId | Out-Null
    Write-Host 'Stopped the jam that was running.'
  }
  Remove-Item $pidFile
}
if (Test-Path $addressFile) { Remove-Item $addressFile }
if ($Stop) { return }

# A copy of Node.js unzipped into this folder comes first, then one that's installed.
$node = (Get-ChildItem 'node-v*\node.exe' -ErrorAction SilentlyContinue | Select-Object -Last 1).FullName
if (-not $node) { $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source }
if (-not $node -and (Test-Path "$env:ProgramFiles\nodejs\node.exe")) { $node = "$env:ProgramFiles\nodejs\node.exe" }
if (-not $node) { Write-Host "Node.js isn't installed on this computer. Install it from https://nodejs.org, or unzip its Windows zip into this folder. Then run this again."; exit 1 }

if (-not (Test-Path 'node_modules')) {
  Write-Host 'Setting up for the first time...'
  $env:PATH = "$(Split-Path $node);$env:PATH"
  cmd /c "npm ci --no-fund --no-audit"
  if ($LASTEXITCODE) { exit 1 }
}

# Started through Windows itself, so it keeps running when this shell closes.
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$command = "cmd.exe /s /c `"`"$node`" `"$script`" --background > `"$logFile`" 2>&1`""
$made = Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{
  CommandLine = $command; CurrentDirectory = $PSScriptRoot; ProcessStartupInformation = $startup
}
if ($made.ReturnValue) { Write-Host "Windows couldn't start the jam (code $($made.ReturnValue))."; exit 1 }
Set-Content $pidFile $made.ProcessId

Write-Host 'Starting. The public address takes up to two minutes the first time...'
for ($i = 0; $i -lt 120 -and -not (Test-Path $addressFile); $i++) { Start-Sleep 1 }
if (Test-Path $addressFile) { Get-Content $addressFile } else { Write-Host 'No address yet. The log so far:'; Get-Content $logFile }
