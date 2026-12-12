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

.PARAMETER Model
  Percorso di un file .gguf (la parte 1 se il modello e' diviso in piu file). Ha la precedenza su tutto il resto.
  Se coincide con il modello di models\installed-model.json usa le sue impostazioni (shard, alias, MTP).

.PARAMETER ShowCommand
  Stampa il comando che verrebbe eseguito (prima riga: llama-server.exe, poi un argomento per riga) e termina
  senza avviare nulla. Funziona anche se llama-server.exe non c'e'.

.NOTES
  Quale modello parte (in ordine):
    1. -Model <file.gguf>
    2. -Quant dato esplicitamente e file storico presente (models\GSQ-RCO-<Quant>\...): comportamento storico
    3. models\installed-model.json (scritto da setup.bat / FirstSetup): modello, shard (--ple), MTP, alias,
       Threads e contesto consigliati (se non li indichi tu; il contesto non supera quello del modello)
    4. altrimenti comportamento storico (-Quant, default IQ2_S)

.EXAMPLE
  .\start-server.ps1
  .\start-server.ps1 -Quant IQ3_XXS -CtxSize 32768
  .\start-server.ps1 -HighPrecisionKv
  .\start-server.ps1 -HighPrecisionKv -CtxSize 40960
  .\start-server.ps1 -ShowCommand
  .\start-server.ps1 -Model D:\modelli\mio-modello-00001-of-00002.gguf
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
  [switch]$NoMtp,
  [string]$Model = "",
  [switch]$ShowCommand
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerExe = Join-Path $Root "llama.cpp\llama-server.exe"
$ManifestPath = Join-Path $Root "models\installed-model.json"
$LegacyPlePath = Join-Path $Root "models\GSQ-RCO-IQ2_S\Qwen4-35B-A3B-engram-IQ4_NL.gguf"

function Get-LegacyModelPath([string]$q) {
  Join-Path (Join-Path $Root "models\GSQ-RCO-$q") "Qwen4-35B-A3B-GSQ-RCO-$q-abliterated-00001-of-00002.gguf"
}

# Legge models\installed-model.json: $null se non esiste, errore chiaro se non e' JSON valido o e' incompleto.
function Read-InstalledManifest {
  if (-not (Test-Path -LiteralPath $ManifestPath)) { return $null }
  try {
    $m = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    throw "Il file '$ManifestPath' non e' un JSON valido ($($_.Exception.Message -replace '\s+', ' ')). Cancellalo e rilancia setup.bat per rigenerarlo."
  }
  if (-not $m -or -not $m.model) {
    throw "Il file '$ManifestPath' e' incompleto (manca il campo 'model'). Cancellalo e rilancia setup.bat per rigenerarlo."
  }
  return $m
}

# Modello, shard e impostazioni: vedi .NOTES. $Mode = explicit | legacy | manifest.
$Mode = "legacy"
$Manifest = $null
if ($Model) {
  $Mode = "explicit"
} elseif ($PSBoundParameters.ContainsKey('Quant') -and (Test-Path -LiteralPath (Get-LegacyModelPath $Quant))) {
  $Mode = "legacy"
} elseif (Test-Path -LiteralPath $ManifestPath) {
  $Mode = "manifest"
}

$Alias = "qwen4-35b-a3b-abliterated"
$UseMtp = -not $NoMtp
$ModelName = ""
$Shards = @()

if ($Mode -eq "explicit") {
  $ModelPath = $Model
  if (-not [System.IO.Path]::IsPathRooted($ModelPath)) {
    $cwdPath = Join-Path (Get-Location).Path $ModelPath
    $ModelPath = if (Test-Path -LiteralPath $cwdPath) { $cwdPath } else { Join-Path $Root $ModelPath }
  }
  $ModelPath = [System.IO.Path]::GetFullPath($ModelPath)
  $ModelName = Split-Path -Leaf $ModelPath
  try { $Manifest = Read-InstalledManifest } catch { $Manifest = $null }
  if ($Manifest -and ([System.IO.Path]::GetFullPath((Join-Path $Root $Manifest.model)) -ieq $ModelPath)) {
    $Mode = "manifest"   # e' il modello installato: stesse impostazioni del manifest
  } elseif ((Split-Path -Leaf $ModelPath) -match 'GSQ-RCO' -and (Test-Path -LiteralPath $LegacyPlePath)) {
    $Shards = @($LegacyPlePath)   # i GSQ-RCO hanno bisogno dell'Engram come seconda parte
  }
} elseif ($Mode -eq "manifest") {
  $Manifest = Read-InstalledManifest
  $ModelPath = Join-Path $Root $Manifest.model
}

if ($Mode -eq "manifest") {
  foreach ($s in @($Manifest.shards)) { if ($s) { $Shards += (Join-Path $Root $s) } }
  if ($Manifest.alias) { $Alias = [string]$Manifest.alias }
  $UseMtp = ([bool]$Manifest.mtp) -and (-not $NoMtp)
  $ModelName = if ($Manifest.name) { [string]$Manifest.name } else { [string]$Manifest.id }
  $recCtx = 0
  if ($Manifest.recommended) {
    if ($Manifest.recommended.threads -and -not $PSBoundParameters.ContainsKey('Threads')) { $Threads = [int]$Manifest.recommended.threads }
    if ($Manifest.recommended.ctxSize) { $recCtx = [int]$Manifest.recommended.ctxSize }
  }
  if (-not $PSBoundParameters.ContainsKey('CtxSize') -and $recCtx -gt 0) {
    $CtxSize = if ($HighPrecisionKv) { [math]::Min(32768, $recCtx) } else { $recCtx }
  }
  if ($Manifest.contextLength -and [int64]$Manifest.contextLength -gt 0 -and [int64]$CtxSize -gt [int64]$Manifest.contextLength) {
    Write-Warning "Contesto $CtxSize oltre il massimo del modello ($($Manifest.contextLength)): uso $($Manifest.contextLength)."
    $CtxSize = [int]$Manifest.contextLength
  }
} elseif ($Mode -eq "legacy") {
  $ModelDir = Join-Path $Root "models\GSQ-RCO-$Quant"
  $ModelPath = Join-Path $ModelDir "Qwen4-35B-A3B-GSQ-RCO-$Quant-abliterated-00001-of-00002.gguf"
  $Shards = @($LegacyPlePath)
}

# Controlli: con -ShowCommand i file mancanti diventano avvisi (si vede comunque il comando).
$Problems = @()
if (-not (Test-Path -LiteralPath $ServerExe)) { $Problems += "llama-server.exe non trovato in: $ServerExe" }
if (-not (Test-Path -LiteralPath $ModelPath)) {
  $Problems += $(if ($Mode -eq "manifest") { "Modello GGUF non trovato in: $ModelPath (rilancia setup.bat per riparare l'installazione)" } else { "Modello GGUF non trovato in: $ModelPath" })
}
foreach ($s in $Shards) {
  if (-not (Test-Path -LiteralPath $s)) {
    $Problems += $(if ($Mode -eq "manifest") { "File aggiuntivo (shard PLE) non trovato in: $s (rilancia setup.bat per riparare l'installazione)" } else { "File Engram PLE non trovato in: $s" })
  }
}
foreach ($p in $Problems) {
  if ($ShowCommand) { Write-Warning $p } else { Write-Error $p }
}

# KV cache: q8_0 (default, stabile in 12 GB) oppure f16 (-HighPrecisionKv, contesto di default ridotto a 32768).
$KvType = "q8_0"
if ($HighPrecisionKv) {
  $KvType = "f16"
  if (-not $PSBoundParameters.ContainsKey('CtxSize') -and $Mode -ne "manifest") { $CtxSize = 32768 }
}

if (-not $ShowCommand) {
Write-Host "==============================================================" -ForegroundColor Cyan
if ($Mode -eq "legacy") {
  Write-Host "  QWEN4-35B-A3B Abliterated (GSQ-RCO $Quant) · RTX 3060 12GB" -ForegroundColor Cyan
} else {
  Write-Host "  $ModelName - Server Locale" -ForegroundColor Cyan
}
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "  Modello:  $ModelPath"
if ($Mode -eq "legacy") {
  Write-Host "  Engram:   $LegacyPlePath (NVMe mmap + lazy-mode on)"
} elseif ($Shards.Count -gt 0) {
  foreach ($s in $Shards) { Write-Host "  Shard:    $s (--ple, NVMe mmap + lazy-mode on)" }
} else {
  Write-Host "  Shard:    nessuno (le parti stanno nella stessa cartella)"
}
Write-Host "  API/UI:   http://127.0.0.1:$Port"
$BudgetLabel = if ($ReasoningBudget -gt 0) { "$ReasoningBudget tok (CLI, sostituisce il per-request)" } elseif ($ReasoningBudget -eq 0) { "0 (off)" } else { "per-request (cuckCoDe: deep 12288 / lean 6144)" }
Write-Host "  Context:  $CtxSize | KV: $KvType | Threads: $Threads | MTP: $UseMtp | Cache RAM: $CacheRamMiB MiB"
Write-Host "  Think budget: $BudgetLabel"
Write-Host "  Opzioni:  -Model <file.gguf> | -Quant IQ2_S|IQ3_XXS | -HighPrecisionKv (KV f16) | -ReasoningBudget N | -NoMtp | -ShowCommand | Get-Help .\start-server.ps1 -Detailed"
Write-Host "==============================================================" -ForegroundColor Cyan
}

$argsList = @("-m", $ModelPath)
foreach ($s in $Shards) { $argsList += @("--ple", $s) }
$argsList += @(
  "--host", "127.0.0.1",
  "--port", "$Port",
  "--alias", $Alias,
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

if ($UseMtp) {
  $argsList += @("--spec-type", "draft-mtp", "--spec-draft-n-max", "3")
}

if ($ShowCommand) {
  # Comando completo: prima riga l'eseguibile, poi un argomento per riga. Non avvia nulla.
  Write-Output $ServerExe
  foreach ($a in $argsList) { Write-Output $a }
  exit 0
}

& $ServerExe @argsList
