param(
  [int]$Port = 8080,
  [int]$CtxSize = 65536,
  [int]$Threads = 8,
  [int]$NCpuMoe = -1,
  [int]$ReasoningBudget = 12288,
  [string]$ReasoningBudgetMessage = "I have thought long enough. I will stop reasoning now and immediately emit the next tool call or final answer based on what I know.",
  [switch]$NoMtp
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerExe = Join-Path $Root "llama.cpp\llama-server.exe"
$ModelDir = Join-Path $Root "models\GSQ-RCO-IQ2_S"
$ModelPath = Join-Path $ModelDir "Qwen4-35B-A3B-GSQ-RCO-IQ2_S-abliterated-00001-of-00002.gguf"
$PlePath = Join-Path $ModelDir "Qwen4-35B-A3B-engram-IQ4_NL.gguf"

if (-not (Test-Path $ServerExe)) {
  Write-Error "llama-server.exe non trovato in: $ServerExe"
}
if (-not (Test-Path $ModelPath)) {
  Write-Error "Modello GGUF non trovato in: $ModelPath"
}
if (-not (Test-Path $PlePath)) {
  Write-Error "File Engram PLE non trovato in: $PlePath"
}

Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "  QWEN4-35B-A3B Abliterated (GSQ-RCO IQ2_S) · RTX 3060 12GB" -ForegroundColor Cyan
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "  Modello:  $ModelPath"
Write-Host "  Engram:   $PlePath (NVMe mmap + lazy-mode on)"
Write-Host "  API/UI:   http://127.0.0.1:$Port"
$BudgetLabel = if ($ReasoningBudget -gt 0) { "$ReasoningBudget tok" } elseif ($ReasoningBudget -eq 0) { "0 (off)" } else { "unrestricted" }
Write-Host "  Context:  $CtxSize | Threads: $Threads | MTP: $(-not $NoMtp) | Think budget: $BudgetLabel"
Write-Host "==============================================================" -ForegroundColor Cyan

$argsList = @(
  "-m", $ModelPath,
  "--ple", $PlePath,
  "--host", "127.0.0.1",
  "--port", "$Port",
  "--alias", "qwen4-35b-a3b-abliterated",
  "--load-mode", "mmap",
  "--lazy-mode", "on",
  "-fa", "on",
  "-ctk", "q8_0",
  "-ctv", "q8_0",
  "-c", "$CtxSize",
  "-np", "1",
  "-t", "$Threads",
  "-b", "2048",
  "-ub", "512",
  "--jinja",
  "--reasoning-budget", "$ReasoningBudget"
)

if ($ReasoningBudget -gt 0 -and -not [string]::IsNullOrWhiteSpace($ReasoningBudgetMessage)) {
  $argsList += @("--reasoning-budget-message", $ReasoningBudgetMessage)
}

if ($NCpuMoe -ge 0) {
  $argsList += @("-ngl", "99", "--fit", "off", "-ot", "per_layer_token_embd=CPU", "--n-cpu-moe", "$NCpuMoe")
} else {
  # --fit on richiede che -ngl e -ot NON siano pre-impostati: calcola da solo
  # quanti layer MoE tenere sulla RTX 3060 (lasciando 768 MiB di margine)
  $argsList += @("--fit", "on", "--fit-target", "768", "--fit-ctx", "$CtxSize")
}

if (-not $NoMtp) {
  $argsList += @("--spec-type", "draft-mtp", "--spec-draft-n-max", "3")
}

& $ServerExe @argsList
