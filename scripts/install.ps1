param(
  [string]$ProfileDir = "$env:USERPROFILE\.dsh\profiles\desktop"
)
$ErrorActionPreference = "Stop"
$PkgDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
# Optional: set DSH_NODE_EXE env var to point to a specific node.exe; otherwise use node from PATH.
$nodeExe = $env:DSH_NODE_EXE
if (!$nodeExe -or !(Test-Path $nodeExe)) { $nodeExe = (Get-Command node.exe -ErrorAction Stop).Source }

Write-Host "=== dsh-context-baton install (offline link bundle mode) ===" -ForegroundColor Cyan
& $nodeExe (Join-Path $PkgDir "scripts\link-install.mjs") install $ProfileDir
if ($LASTEXITCODE -ne 0) { throw "Link install failed with exit code $LASTEXITCODE" }
