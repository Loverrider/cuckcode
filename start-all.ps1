param(
  [string]$Workspace = (Get-Location).Path,
  [int]$Port = 8080
)

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$HealthUrl = "http://127.0.0.1:$Port/health"

function Test-ServerReady {
  try {
    $res = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2 -ErrorAction Stop
    return ($res.status -eq "ok")
  } catch {
    return $false
  }
}

if (-not (Test-ServerReady)) {
  Write-Host "Avvio server locale QWEN4 in una finestra dedicata..." -ForegroundColor Cyan
  Start-Process -FilePath "powershell.exe" -ArgumentList @(
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit",
    "-File", (Join-Path $Root "start-server.ps1"),
    "-Port", "$Port"
  )

  Write-Host "Attesa caricamento modello Qwen4-35B-A3B su RTX 3060 + NVMe..." -ForegroundColor Yellow
  $maxWait = 180
  $elapsed = 0
  while ($elapsed -lt $maxWait) {
    Start-Sleep -Seconds 2
    $elapsed += 2
    if (Test-ServerReady) {
      Write-Host "Server QWEN4 pronto in ${elapsed}s!" -ForegroundColor Green
      break
    }
    Write-Host -NoNewline "."
  }
  Write-Host ""
  if (-not (Test-ServerReady)) {
    Write-Error "Timeout attesa server su $HealthUrl. Controlla la finestra del server."
    exit 1
  }
} else {
  Write-Host "Server QWEN4 gia attivo su http://127.0.0.1:$Port" -ForegroundColor Green
}

& node (Join-Path $Root "agent\qwen4-code.mjs") --workspace $Workspace --url "http://127.0.0.1:$Port"
