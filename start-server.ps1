<#
.SYNOPSIS
  Avvia llama-server con Qwen4-35B-A3B (GSQ-RCO IQ2_S o IQ3_XXS + Engram) per cuckCoDe.

.PARAMETER Quant
  Quantizzazione del modello: IQ2_S (default, 13.4 GB) oppure IQ3_XXS (15.5 GB, ~qualita' BF16 secondo ISTA-DASLab).
  Il file Engram (models\GSQ-RCO-IQ2_S\Qwen4-35B-A3B-engram-IQ4_NL.gguf) e' condiviso da entrambe.

.PARAMETER CtxSize
  Contesto (token). Default 65536; con -HighPrecisionKv il default diventa 32768 (se non indicato esplicitamente).

.PARAMETER ReasoningBudget
  Budget CLI del <think>. Default -1 = delegato per-request: cuckCoDe invia fino a 12288 token sui passi critici (deep) e
  6144 sui passi meccanici (lean), lasciando sempre spazio alla risposta. Un valore >= 0 sostituisce il budget di OGNI richiesta (0 = niente thinking).

.PARAMETER ReasoningBudgetMessage
  Messaggio iniettato prima della chiusura del <think> quando il budget si esaurisce.

.PARAMETER CacheRamMiB
  RAM massima (MiB) per la cache dei prompt di llama-server (--cache-ram). Il default di llama.cpp e' 8192 MiB: con
  16 GB di RAM porta il PC in paging (misurati 21 GB di memoria privata del processo). 2048 tiene 1-2 conversazioni
  (agente + revisore Fresh-Eyes) senza rielaborarle da capo. 0 = disattivata.

.PARAMETER HighPrecisionKv
  KV cache f16 (-ctk f16 -ctv f16) per la massima fedeltà dell'attenzione su codice complesso; usa piu' VRAM,
  quindi il contesto di default scende a 32768. Senza lo switch: KV q8_0 e contesto 65536 (stabile su RTX 3060 12GB).

.PARAMETER NoMtp
  Disattiva lo speculative decoding MTP.

.EXAMPLE
  .\start-server.ps1
  .\start-server.ps1 -Quant IQ3_XXS -CtxSize 32768
  .\start-server.ps1 -HighPrecisionKv
  .\start-server.ps1 -HighPrecisionKv -CtxSize 40960
#>
param(
  [int]$Port = 8080,
  [int]$CtxSize = 65536,
  [int]$Threads = 8,
  [int]$NCpuMoe = -1,
  [int]$ReasoningBudget = -1,
  [string]$ReasoningBudgetMessage = "I have thought long enough. I will stop reasoning now and immediately emit the next tool call or final answer based on what I know.",
  [ValidateSet('IQ2_S', 'IQ3_XXS')]
  [string]$Quant = 'IQ2_S',
  [int]$CacheRamMiB = 2048,
  [switch]$HighPrecisionKv,
  [switch]$NoMtp
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerExe = Join-Path $Root "llama.cpp\llama-server.exe"
$ModelDir = Join-Path $Root "models\GSQ-RCO-$Quant"
$ModelPath = Join-Path $ModelDir "Qwen4-35B-A3B-GSQ-RCO-$Quant-abliterated-00001-of-00002.gguf"
$PlePath = Join-Path $Root "models\GSQ-RCO-IQ2_S\Qwen4-35B-A3B-engram-IQ4_NL.gguf"

if (-not (Test-Path $ServerExe)) {
  Write-Error "llama-server.exe non trovato in: $ServerExe"
}
if (-not (Test-Path $ModelPath)) {
  Write-Error "Modello GGUF non trovato in: $ModelPath"
}
if (-not (Test-Path $PlePath)) {
  Write-Error "File Engram PLE non trovato in: $PlePath"
}

# KV cache: q8_0 (default, stabile in 12 GB) oppure f16 (-HighPrecisionKv, contesto di default ridotto a 32768).
$KvType = "q8_0"
if ($HighPrecisionKv) {
  $KvType = "f16"
  if (-not $PSBoundParameters.ContainsKey('CtxSize')) { $CtxSize = 32768 }
}

Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "  QWEN4-35B-A3B Abliterated (GSQ-RCO $Quant) · RTX 3060 12GB" -ForegroundColor Cyan
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "  Modello:  $ModelPath"
Write-Host "  Engram:   $PlePath (NVMe mmap + lazy-mode on)"
Write-Host "  API/UI:   http://127.0.0.1:$Port"
$BudgetLabel = if ($ReasoningBudget -gt 0) { "$ReasoningBudget tok (CLI, sostituisce il per-request)" } elseif ($ReasoningBudget -eq 0) { "0 (off)" } else { "per-request (cuckCoDe: deep 12288 / lean 6144)" }
Write-Host "  Context:  $CtxSize | KV: $KvType | Threads: $Threads | MTP: $(-not $NoMtp) | Cache RAM: $CacheRamMiB MiB"
Write-Host "  Think budget: $BudgetLabel"
Write-Host "  Opzioni:  -Quant IQ2_S|IQ3_XXS | -HighPrecisionKv (KV f16, ctx 32768) | -ReasoningBudget N | -NoMtp | Get-Help .\start-server.ps1 -Detailed"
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
  "-ctk", $KvType,
  "-ctv", $KvType,
  "-c", "$CtxSize",
  "-np", "1",
  "-t", "$Threads",
  "-b", "2048",
  "-ub", "512",
  "--jinja",
  "--reasoning-budget", "$ReasoningBudget",
  "--cache-ram", "$CacheRamMiB"
)

# Il messaggio serve anche con budget per-request (-1): llama-server lo inietta quando scade il budget della richiesta.
if ($ReasoningBudget -ne 0 -and -not [string]::IsNullOrWhiteSpace($ReasoningBudgetMessage)) {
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
