@echo off
chcp 65001 >nul
setlocal
title QWEN4-35B-A3B + cuckCoDe - FirstSetup Automatico

set "FIRSTSETUP_BAT_DIR=%~dp0"
set "FIRSTSETUP_BAT_FILE=%~f0"

where powershell.exe >nul 2>&1
if errorlevel 1 (
  echo [ERRORE] PowerShell non trovato su questo PC.
  pause
  exit /b 1
)

set "TMP_PS1=%TEMP%\qwen4-firstsetup-%RANDOM%-%RANDOM%.ps1"

powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$lines = [System.IO.File]::ReadAllLines($env:FIRSTSETUP_BAT_FILE, [System.Text.Encoding]::UTF8); $idx = [Array]::IndexOf($lines, '###__POWERSHELL_START__###'); if ($idx -lt 0) { throw 'Payload PowerShell mancante nel file .bat' }; $code = ($lines[($idx + 1)..($lines.Length - 1)] -join [Environment]::NewLine); [System.IO.File]::WriteAllText($env:TMP_PS1, $code, (New-Object System.Text.UTF8Encoding($false)))"
if errorlevel 1 (
  echo [ERRORE] Impossibile preparare lo script di installazione.
  if /I not "%FIRSTSETUP_NO_PAUSE%"=="1" pause
  exit /b 1
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TMP_PS1%" %*
set "EC=%ERRORLEVEL%"
del /f /q "%TMP_PS1%" >nul 2>&1

if not "%EC%"=="0" (
  echo.
  echo ==============================================================
  echo   [ERRORE] FirstSetup terminato con codice %EC%.
  echo   Puoi rilanciare questo file .bat: i download riprenderanno
  echo   esattamente da dove si erano fermati.
  echo ==============================================================
)

if /I not "%FIRSTSETUP_NO_PAUSE%"=="1" (
  echo.
  pause
)
exit /b %EC%

###__POWERSHELL_START__###
param(
  [string]$InstallDir = "",
  [switch]$Yes,
  [switch]$DryRun,
  [switch]$SkipDownloads,
  [switch]$NoLaunch,
  [switch]$SkipVcRedist,
  [ValidateSet('', 'IQ3_XXS', 'IQ2_S')]
  [string]$Quant = "",   # vuoto = automatico: IQ3_XXS, oppure IQ2_S su PC con poca VRAM e poca RAM
  [switch]$SkipEmbed,    # non scarica il modello di embedding per la ricerca ibrida nel vault
  [switch]$VerifyHash,   # mantenuto per compatibilita: la verifica SHA256 e' ora attiva di default
  [switch]$SkipHash      # disattiva la verifica SHA256 del modello principale
)

# ----------------------------------------------------------------------------
# MODELLO E VERIFICA SHA256
#   Repo:   https://huggingface.co/SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF
#   IQ3_XXS: 8c10000e08a4c97def0fdddf0aeda3bb9c801c832eb256d56aee03c0b5e4b4f3  (15537914144 byte, default)
#   IQ2_S:   e3a5937bda38d3fed42c6897b32abb40c56faf837e9403c5be98881319bd0c38  (13386391840 byte)
#   Fonte:  https://huggingface.co/api/models/SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF/tree/main  -> campo lfs.oid
#   Embedding (vault): Qwen/Qwen3-Embedding-0.6B-GGUF, Qwen3-Embedding-0.6B-Q8_0.gguf
#            06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439  (639150592 byte)
#   La verifica e' attiva di default; usa -SkipHash per saltarla.
#
# SCELTA DEL MODELLO E HARDWARE (MoE 35B con ~3B parametri attivi)
#   Default IQ3_XXS (~14,5 GiB, qualita' vicina a BF16). Senza -Quant, su PC con meno di 8 GB di VRAM
#   E meno di 32 GB di RAM usa IQ2_S (~12,5 GiB). Sempre + Engram IQ4_NL (PLE su SSD, via mmap).
#   Contesto e offload MoE si adattano alla VRAM rilevata (vedi "Calcolo automatico contesto"):
#     - 8 GB VRAM  : contesto 32768; i layer MoE che non entrano restano in RAM/CPU (--fit on). Funziona, piu lento.
#     - 12 GB VRAM : (CUDA) contesto 65536; la maggior parte dei layer MoE sta in VRAM.
#     - 16+ GB VRAM: (CUDA) contesto 65536; quasi tutto in VRAM, massima velocita.
#     - < 8 GB / senza GPU: contesto 16384, inferenza prevalentemente su CPU (lenta). Consigliati 32 GB di RAM.
# ----------------------------------------------------------------------------

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# ============================================================================
# CONFIGURAZIONE UFFICIALE (verificata: llama.cpp b13030 + Qwen4-35B-A3B IQ3_XXS / IQ2_S)
# ============================================================================
$LLAMA_BUILD       = "b13030"
$LLAMA_BASE_URL    = "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_BUILD"
$URL_LLAMA_CUDA    = "$LLAMA_BASE_URL/llama-$LLAMA_BUILD-bin-win-cuda-12.4-x64.zip"
$URL_CUDART_CUDA   = "$LLAMA_BASE_URL/cudart-llama-bin-win-cuda-12.4-x64.zip"
$URL_LLAMA_VULKAN  = "$LLAMA_BASE_URL/llama-$LLAMA_BUILD-bin-win-vulkan-x64.zip"
$URL_LLAMA_CPU     = "$LLAMA_BASE_URL/llama-$LLAMA_BUILD-bin-win-cpu-x64.zip"
$URL_VCREDIST      = "https://aka.ms/vs/17/release/vc_redist.x64.exe"

$MODEL_REPO_URL    = "https://huggingface.co/SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF/resolve/main"
$MODEL_QUANTS      = @{
  'IQ3_XXS' = @{ Size = [int64]15537914144; Sha256 = "8c10000e08a4c97def0fdddf0aeda3bb9c801c832eb256d56aee03c0b5e4b4f3" }
  'IQ2_S'   = @{ Size = [int64]13386391840; Sha256 = "e3a5937bda38d3fed42c6897b32abb40c56faf837e9403c5be98881319bd0c38" }
}
# $MODEL_SUBDIR / $MODEL_FILE_NAME / $MODEL_URL / $MODEL_SIZE_BYTES / $MODEL_SHA256 si impostano dopo il rilevamento hardware.

# L'Engram e' condiviso da tutte le quantizzazioni e resta in models\GSQ-RCO-IQ2_S (percorso atteso da start-server.ps1).
$ENGRAM_SUBDIR     = "models\GSQ-RCO-IQ2_S"
$ENGRAM_FILE_NAME  = "Qwen4-35B-A3B-engram-IQ4_NL.gguf"
$ENGRAM_URL        = "https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/main/engram/Qwen4-35B-A3B-engram-IQ4_NL.gguf_file"
$ENGRAM_SIZE_BYTES = [int64]11520258240

# Modello di embedding per la ricerca ibrida nel vault (default di cuckCoDe, gira su CPU).
$EMBED_SUBDIR      = "models\embed"
$EMBED_FILE_NAME   = "Qwen3-Embedding-0.6B-Q8_0.gguf"
$EMBED_URL         = "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/$EMBED_FILE_NAME"
$EMBED_SIZE_BYTES  = [int64]639150592
$EMBED_SHA256      = "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439"

$SERVER_PORT       = 8080

# ============================================================================
# FUNZIONI HELPER
# ============================================================================
function Write-Step([string]$Msg) {
  Write-Host ""
  Write-Host "==============================================================" -ForegroundColor Cyan
  Write-Host "  $Msg" -ForegroundColor Cyan
  Write-Host "==============================================================" -ForegroundColor Cyan
}

function Write-Ok([string]$Msg)   { Write-Host "  [OK] $Msg" -ForegroundColor Green }
function Write-Info([string]$Msg) { Write-Host "  [i]  $Msg" -ForegroundColor Gray }
function Write-Warn([string]$Msg) { Write-Host "  [!]  $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "  [X]  $Msg" -ForegroundColor Red }

function Format-GiB([int64]$Bytes) {
  return "{0:N2} GiB" -f ($Bytes / 1073741824.0)
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
  [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Test-GgufMagic([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $false }
  $fs = [System.IO.File]::OpenRead($Path)
  try {
    $buf = New-Object byte[] 4
    $read = $fs.Read($buf, 0, 4)
    if ($read -ne 4) { return $false }
    return ($buf[0] -eq 0x47 -and $buf[1] -eq 0x47 -and $buf[2] -eq 0x55 -and $buf[3] -eq 0x46) # "GGUF"
  } finally {
    $fs.Close()
  }
}

function Invoke-ResumableDownload {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$DestPath,
    [int64]$ExpectedBytes = 0,
    [string]$Label = "",
    [switch]$CheckGguf
  )
  if (-not $Label) { $Label = Split-Path -Leaf $DestPath }
  $parent = Split-Path -Parent $DestPath
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }

  if (Test-Path -LiteralPath $DestPath) {
    $curLen = (Get-Item -LiteralPath $DestPath).Length
    if ($ExpectedBytes -gt 0) {
      if ($curLen -eq $ExpectedBytes) {
        if (-not $CheckGguf -or (Test-GgufMagic $DestPath)) {
          Write-Ok "$Label gia presente e completo ($(Format-GiB $curLen)). Salto il download."
          return
        } else {
          Write-Warn "$Label ha dimensione corretta ma header GGUF corrotto. Lo riscarico da zero."
          Remove-Item -LiteralPath $DestPath -Force
        }
      } elseif ($curLen -gt $ExpectedBytes) {
        Write-Warn "$Label piu grande del previsto ($(Format-GiB $curLen)). Lo riscarico da zero."
        Remove-Item -LiteralPath $DestPath -Force
      } else {
        Write-Info "Riprendo download di $Label da $(Format-GiB $curLen) / $(Format-GiB $ExpectedBytes)..."
      }
    } else {
      Write-Info "Scarico $Label..."
    }
  } else {
    if ($ExpectedBytes -gt 0) {
      Write-Info "Scarico $Label ($(Format-GiB $ExpectedBytes))..."
    } else {
      Write-Info "Scarico $Label..."
    }
  }

  if ($DryRun) {
    Write-Info "[DRY-RUN] Avrei scaricato: $Url -> $DestPath"
    return
  }

  $curlExe = Join-Path $env:SystemRoot "System32\curl.exe"
  if (-not (Test-Path -LiteralPath $curlExe)) { $curlExe = "curl.exe" }

  $curlArgs = @(
    "-L",
    "-C", "-",
    "--fail",
    "--retry", "15",
    "--retry-delay", "5",
    "--retry-all-errors",
    "--connect-timeout", "20",
    "--progress-bar",
    "-o", $DestPath,
    $Url
  )
  & $curlExe @curlArgs
  if ($LASTEXITCODE -ne 0) {
    throw "Download fallito per $Label (curl exit code $LASTEXITCODE). Controlla la connessione e rilancia il .bat per riprendere."
  }

  if (-not (Test-Path -LiteralPath $DestPath)) {
    throw "File non trovato dopo il download: $DestPath"
  }
  $finalLen = (Get-Item -LiteralPath $DestPath).Length
  if ($ExpectedBytes -gt 0 -and $finalLen -ne $ExpectedBytes) {
    throw "Dimensione finale errata per ${Label}: ottenuti $finalLen byte invece di $ExpectedBytes. Rilancia il .bat per completare."
  }
  if ($CheckGguf -and -not (Test-GgufMagic $DestPath)) {
    Remove-Item -LiteralPath $DestPath -Force -ErrorAction SilentlyContinue
    throw "$Label non e un file GGUF valido (forse pagina di errore rete). Riprova."
  }
  Write-Ok "$Label scaricato e verificato ($(Format-GiB $finalLen))."
}

function Test-ServerHealth([int]$Port) {
  try {
    $res = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -ErrorAction Stop
    return ($res.status -eq "ok")
  } catch {
    return $false
  }
}

# ============================================================================
# 0. BANNER E CONTROLLI DI SISTEMA
# ============================================================================
Clear-Host
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "   QWEN4-35B-A3B + cuckCoDe - FIRST SETUP AUTOMATICO (1-CLICK)" -ForegroundColor Cyan
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "  Prepara da zero un PC Windows con:" -ForegroundColor White
Write-Host "   1. Prerequisiti Windows (VC++ x64)" -ForegroundColor Gray
Write-Host "   2. Motore llama.cpp $LLAMA_BUILD (CUDA 12.4 / Vulkan / CPU auto)" -ForegroundColor Gray
Write-Host "   3. Modello Qwen4-35B-A3B IQ3_XXS (14.47 GiB; IQ2_S su PC con poca memoria) + Engram (10.73 GiB) + embedding vault (0.60 GiB)" -ForegroundColor Gray
Write-Host "   4. Tutti gli script e configurazioni per cuckCoDe.exe" -ForegroundColor Gray
Write-Host "   5. Avvio immediato del server AI + apertura di cuckCoDe.exe" -ForegroundColor Gray
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host ""

if (-not [Environment]::Is64BitOperatingSystem) {
  throw "Richiesto Windows 64-bit (x64)."
}

foreach ($tool in @("curl.exe", "tar.exe")) {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
    throw "Strumento di sistema mancante: $tool (richiesto Windows 10 1803+ o Windows 11)."
  }
}

# ============================================================================
# RILEVAMENTO HARDWARE AUTOMATICO
# ============================================================================
$gpuBackend    = "cpu"
$gpuName       = "Nessuna GPU dedicata rilevata"
$gpuVramMiB    = 0
$nvidiaDriver  = ""
$hasNvidiaHw   = $false

$videoControllers = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue)
foreach ($vc in $videoControllers) {
  if ($vc.Name -match "NVIDIA") { $hasNvidiaHw = $true }
}

$nvidiaSmiPath = $null
$nvCmd = Get-Command "nvidia-smi.exe" -ErrorAction SilentlyContinue
if ($nvCmd -and $nvCmd.Source) {
  $nvidiaSmiPath = $nvCmd.Source
} else {
  foreach ($cand in @(
    (Join-Path $env:SystemRoot "System32\nvidia-smi.exe"),
    (Join-Path $env:ProgramFiles "NVIDIA Corporation\NVSMI\nvidia-smi.exe")
  )) {
    if (Test-Path -LiteralPath $cand) {
      $nvidiaSmiPath = $cand
      break
    }
  }
}

if ($nvidiaSmiPath) {
  try {
    $nvOut = & $nvidiaSmiPath --query-gpu=name,memory.total,driver_version --format=csv,noheader,nounits 2>$null
    $firstLine = ($nvOut | Select-Object -First 1)
    if ($firstLine) {
      $parts = $firstLine -split ","
      if ($parts.Count -ge 3) {
        $gpuName      = $parts[0].Trim()
        $gpuVramMiB   = [int]($parts[1].Trim())
        $nvidiaDriver = $parts[2].Trim()
        $gpuBackend   = "cuda"
      }
    }
  } catch {
    $gpuBackend = "cpu"
  }
}

# VRAM di una scheda non NVIDIA. Win32_VideoController.AdapterRAM e' un intero a 32 bit e si ferma a 4 GB
# (una RX 7700 XT da 12 GB risulta 4095 MiB): si legge il valore a 64 bit che il driver scrive nel registro
# (HardwareInformation.qwMemorySize, chiave della classe "Display"), e AdapterRAM resta solo come ripiego.
function Get-AdapterVramMiB($Controller) {
  $best = 0
  try {
    $classKey = 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}'
    foreach ($k in @(Get-ChildItem -LiteralPath $classKey -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^\d{4}$' })) {
      $p = Get-ItemProperty -LiteralPath $k.PSPath -ErrorAction SilentlyContinue
      if (-not $p -or $p.DriverDesc -ne $Controller.Name) { continue }
      $raw = $p.'HardwareInformation.qwMemorySize'
      $bytes = [uint64]0
      if ($raw -is [byte[]] -and $raw.Length -ge 8) { $bytes = [BitConverter]::ToUInt64($raw, 0) }
      elseif ($raw -ne $null -and $raw -isnot [byte[]]) { $bytes = [uint64]$raw }
      $mib = [int]([math]::Round($bytes / 1MB))
      if ($mib -gt $best) { $best = $mib }
    }
  } catch {}
  if ($best -le 0 -and $Controller.AdapterRAM -gt 0) {
    $best = [int]([math]::Round([uint64]$Controller.AdapterRAM / 1MB))
  }
  return $best
}

if ($gpuBackend -ne "cuda") {
  # Con piu schede (es. grafica integrata Intel + AMD dedicata) si usa quella con piu VRAM.
  $bestGpu = $null
  $bestVram = -1
  foreach ($vc in @($videoControllers | Where-Object { $_.Name -and $_.Name -notmatch "Microsoft Basic" })) {
    $vram = Get-AdapterVramMiB $vc
    if ($vram -gt $bestVram) { $bestGpu = $vc; $bestVram = $vram }
  }
  if ($bestGpu) {
    $gpuName = $bestGpu.Name
    if ($bestVram -gt 0) { $gpuVramMiB = $bestVram }
    $gpuBackend = "vulkan"
  }
}

$cs = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue
$ramGiB = if ($cs -and $cs.TotalPhysicalMemory) { [math]::Round($cs.TotalPhysicalMemory / 1GB, 1) } else { 0 }

$cpu = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1
$physicalCores = if ($cpu -and $cpu.NumberOfCores) { [int]$cpu.NumberOfCores } else { [int]([Environment]::ProcessorCount / 2) }
$threads = [math]::Min(12, [math]::Max(4, $physicalCores))

# Calcolo automatico contesto ottimale in base alla VRAM
if ($gpuBackend -eq "cuda" -and $gpuVramMiB -ge 11500) {
  $ctxSize = 65536
} elseif ($gpuVramMiB -ge 7500) {
  $ctxSize = 32768
} else {
  $ctxSize = 16384
}

Write-Host "  Hardware rilevato:" -ForegroundColor White
Write-Info "GPU:      $gpuName ($(if ($gpuVramMiB -gt 0) { "$gpuVramMiB MiB VRAM" } else { "VRAM non rilevata" }))"
if ($nvidiaDriver) {
  Write-Info "Driver:   NVIDIA $nvidiaDriver"
  $drvMajor = 0
  if ($nvidiaDriver -match "^(\d+)") { $drvMajor = [int]$Matches[1] }
  if ($drvMajor -gt 0 -and $drvMajor -lt 550) {
    Write-Warn "Driver NVIDIA $nvidiaDriver un po' vecchio per CUDA 12.4 (consigliato >= 550). Se il server non parte, aggiorna i driver NVIDIA."
  }
} elseif ($hasNvidiaHw) {
  Write-Warn "Scheda NVIDIA rilevata ma nvidia-smi non trovato: i driver NVIDIA potrebbero non essere installati!"
  Write-Warn "Installali da https://www.nvidia.com/drivers per sfruttare CUDA al 100%."
}
Write-Info "Backend:  $($gpuBackend.ToUpper()) | RAM: ${ramGiB} GB | Threads: $threads | Contesto: $ctxSize token"

# Scelta della quantizzazione: IQ3_XXS salvo PC con poca VRAM E poca RAM (dove IQ2_S va in paging meno spesso).
if (-not $Quant) {
  if ($gpuVramMiB -lt 7500 -and $ramGiB -gt 0 -and $ramGiB -lt 30) {
    $Quant = 'IQ2_S'
    Write-Warn "Meno di 8 GB di VRAM e meno di 32 GB di RAM: scarico IQ2_S (piu leggero). Per forzare IQ3_XXS usa -Quant IQ3_XXS."
  } else {
    $Quant = 'IQ3_XXS'
  }
}
$MODEL_SUBDIR     = "models\GSQ-RCO-$Quant"
$MODEL_FILE_NAME  = "Qwen4-35B-A3B-GSQ-RCO-$Quant-abliterated-00001-of-00002.gguf"
$MODEL_URL        = "$MODEL_REPO_URL/$MODEL_FILE_NAME"
$MODEL_SIZE_BYTES = $MODEL_QUANTS[$Quant].Size
$MODEL_SHA256     = $MODEL_QUANTS[$Quant].Sha256
Write-Info "Modello:  Qwen4-35B-A3B $Quant ($(Format-GiB $MODEL_SIZE_BYTES))"

# ============================================================================
# SCELTA CARTELLA DI INSTALLAZIONE
# ============================================================================
$batDir = if ($env:FIRSTSETUP_BAT_DIR) { $env:FIRSTSETUP_BAT_DIR.TrimEnd("\") } else { (Get-Location).Path }

if (-not $InstallDir) {
  $batHasCuck = Test-Path -LiteralPath (Join-Path $batDir "cuckCoDe.exe")
  $batLeaf    = Split-Path -Leaf $batDir
  if ($batHasCuck) {
    $defaultDir = $batDir
  } elseif ($batLeaf -ieq "FirstSetup") {
    $defaultDir = Join-Path $env:USERPROFILE "Documents\QWEN4"
  } else {
    $defaultDir = $batDir
  }

  Write-Host ""
  Write-Host "  Cartella di installazione proposta:" -ForegroundColor White
  Write-Host "    $defaultDir" -ForegroundColor Green
  if (-not $Yes) {
    Write-Host "  Premi INVIO per confermare, oppure scrivi un altro percorso completo:" -ForegroundColor Gray
    $inputDir = Read-Host "  Cartella"
    if ($inputDir -and $inputDir.Trim()) {
      $InstallDir = $inputDir.Trim().Trim('"')
    } else {
      $InstallDir = $defaultDir
    }
  } else {
    $InstallDir = $defaultDir
  }
}

$InstallDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd("\")
$LlamaDir   = Join-Path $InstallDir "llama.cpp"
$ModelDir   = Join-Path $InstallDir $MODEL_SUBDIR
$ModelPath  = Join-Path $ModelDir $MODEL_FILE_NAME
$EngramDir  = Join-Path $InstallDir $ENGRAM_SUBDIR
$EngramPath = Join-Path $EngramDir $ENGRAM_FILE_NAME
$EmbedDir   = Join-Path $InstallDir $EMBED_SUBDIR
$EmbedPath  = Join-Path $EmbedDir $EMBED_FILE_NAME
$WorkDir    = Join-Path $InstallDir "workspace"
$TmpDir     = Join-Path $InstallDir "_tmp"

# ============================================================================
# CONTROLLO SPAZIO LIBERO SU DISCO
# ============================================================================
$driveRoot = [System.IO.Path]::GetPathRoot($InstallDir)
$driveLetter = $driveRoot.Substring(0, 1)
$psDrive = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue
if ($psDrive) {
  $neededBytes = [int64]1610612736 # 1.5 GiB di margine per estrazione e llama.cpp
  if (-not $SkipDownloads) {
    $curModel = if (Test-Path -LiteralPath $ModelPath) { (Get-Item -LiteralPath $ModelPath).Length } else { 0 }
    if ($curModel -lt $MODEL_SIZE_BYTES) { $neededBytes += ($MODEL_SIZE_BYTES - $curModel) }
    $curEngram = if (Test-Path -LiteralPath $EngramPath) { (Get-Item -LiteralPath $EngramPath).Length } else { 0 }
    if ($curEngram -lt $ENGRAM_SIZE_BYTES) { $neededBytes += ($ENGRAM_SIZE_BYTES - $curEngram) }
    if (-not $SkipEmbed) {
      $curEmbed = if (Test-Path -LiteralPath $EmbedPath) { (Get-Item -LiteralPath $EmbedPath).Length } else { 0 }
      if ($curEmbed -lt $EMBED_SIZE_BYTES) { $neededBytes += ($EMBED_SIZE_BYTES - $curEmbed) }
    }
  }
  $freeBytes = [int64]$psDrive.Free
  Write-Info "Spazio libero su ${driveLetter}: $(Format-GiB $freeBytes) (richiesti almeno $(Format-GiB $neededBytes))"
  if ($freeBytes -lt $neededBytes -and -not $DryRun) {
    throw "Spazio insufficiente sul disco ${driveLetter}:! Servono almeno $(Format-GiB $neededBytes), disponibili $(Format-GiB $freeBytes)."
  }
}

if (-not $Yes) {
  Write-Host ""
  Write-Host "  Tutto pronto. Premere INVIO per avviare il setup (Ctrl+C per annullare)..." -ForegroundColor Yellow
  Read-Host | Out-Null
}

# Crea struttura cartelle
if (-not $DryRun) {
  foreach ($d in @($InstallDir, $LlamaDir, $ModelDir, $EngramDir, $WorkDir, $TmpDir)) {
    if (-not (Test-Path -LiteralPath $d)) {
      New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
  }
}

# ============================================================================
# STEP 1/6 - PREREQUISITI WINDOWS (Visual C++ Redistributable x64)
# ============================================================================
Write-Step "1/6 - Controllo prerequisiti Windows (Visual C++ x64)"

$vcDlls = @(
  (Join-Path $env:SystemRoot "System32\vcruntime140.dll"),
  (Join-Path $env:SystemRoot "System32\vcruntime140_1.dll"),
  (Join-Path $env:SystemRoot "System32\msvcp140.dll")
)
$vcMissing = $vcDlls | Where-Object { -not (Test-Path -LiteralPath $_) }

if ($SkipVcRedist -or $vcMissing.Count -eq 0) {
  Write-Ok "Microsoft Visual C++ Redistributable x64 gia installato."
} else {
  Write-Warn "Runtime Visual C++ x64 mancante (normale su PC Windows nuovo). Lo installo..."
  $vcInstaller = Join-Path $TmpDir "vc_redist.x64.exe"
  Invoke-ResumableDownload -Url $URL_VCREDIST -DestPath $vcInstaller -Label "vc_redist.x64.exe"
  if (-not $DryRun) {
    Write-Info "Avvio installazione silenziosa VC++ (accetta la richiesta amministratore se compare)..."
    $proc = Start-Process -FilePath $vcInstaller -ArgumentList "/install", "/quiet", "/norestart" -Verb RunAs -Wait -PassThru
    # 0 = OK, 1638 = versione piu recente gia installata, 3010 = OK (riavvio opzionale)
    if ($proc.ExitCode -notin @(0, 1638, 3010)) {
      Write-Warn "vc_redist.x64.exe ha restituito codice $($proc.ExitCode). Continuo comunque..."
    } else {
      Write-Ok "Visual C++ Redistributable x64 installato."
    }
    Remove-Item -LiteralPath $vcInstaller -Force -ErrorAction SilentlyContinue
  }
}

# ============================================================================
# STEP 2/6 - DOWNLOAD ED ESTRAZIONE MOTORE LLAMA.CPP
# ============================================================================
Write-Step "2/6 - Motore AI llama.cpp $LLAMA_BUILD ($($gpuBackend.ToUpper()))"

$serverExe = Join-Path $LlamaDir "llama-server.exe"
$needLlama = -not (Test-Path -LiteralPath $serverExe)
if (-not $needLlama -and $gpuBackend -eq "cuda") {
  if (-not (Test-Path -LiteralPath (Join-Path $LlamaDir "cudart64_12.dll")) -or
      -not (Test-Path -LiteralPath (Join-Path $LlamaDir "ggml-cuda.dll"))) {
    $needLlama = $true
  }
}

if ($SkipDownloads) {
  Write-Info "Download saltati (-SkipDownloads)."
} elseif (-not $needLlama) {
  Write-Ok "llama-server.exe gia presente in $LlamaDir."
} else {
  $zipsToGet = @()
  if ($gpuBackend -eq "cuda") {
    $zipsToGet += @{ Url = $URL_LLAMA_CUDA;  Name = "llama-$LLAMA_BUILD-cuda-12.4.zip" }
    $zipsToGet += @{ Url = $URL_CUDART_CUDA; Name = "cudart-llama-cuda-12.4.zip" }
  } elseif ($gpuBackend -eq "vulkan") {
    $zipsToGet += @{ Url = $URL_LLAMA_VULKAN; Name = "llama-$LLAMA_BUILD-vulkan.zip" }
  } else {
    $zipsToGet += @{ Url = $URL_LLAMA_CPU; Name = "llama-$LLAMA_BUILD-cpu.zip" }
  }

  foreach ($z in $zipsToGet) {
    $zipPath = Join-Path $TmpDir $z.Name
    Invoke-ResumableDownload -Url $z.Url -DestPath $zipPath -Label $z.Name
    if (-not $DryRun) {
      Write-Info "Estrazione di $($z.Name) in $LlamaDir..."
      & tar.exe -xf $zipPath -C $LlamaDir
      if ($LASTEXITCODE -ne 0) {
        throw "Estrazione fallita per $($z.Name) (tar exit code $LASTEXITCODE)."
      }
      Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
      Write-Ok "$($z.Name) estratto."
    }
  }
}

if (-not $DryRun -and -not $SkipDownloads) {
  if (-not (Test-Path -LiteralPath $serverExe)) {
    throw "llama-server.exe non trovato in $LlamaDir dopo l'estrazione."
  }
  $verLine = (& $serverExe --version 2>&1 | Select-Object -First 2) -join " "
  if ($LASTEXITCODE -ne 0) {
    throw "llama-server.exe non si avvia correttamente (exit $LASTEXITCODE). Output: $verLine"
  }
  Write-Ok "Verifica motore riuscita: $verLine"
}

# ============================================================================
# STEP 3/6 - DOWNLOAD MODELLO QWEN4-35B-A3B + ENGRAM PLE + EMBEDDING (~25.8 GiB con IQ3_XXS)
# ============================================================================
Write-Step "3/6 - Modello Qwen4-35B-A3B $Quant + Engram IQ4_NL + embedding vault (riprende se interrotto)"

if ($SkipDownloads) {
  Write-Info "Download modelli saltati (-SkipDownloads)."
} else {
  Invoke-ResumableDownload `
    -Url $MODEL_URL `
    -DestPath $ModelPath `
    -ExpectedBytes $MODEL_SIZE_BYTES `
    -Label "Qwen4-35B-A3B $Quant (Modello principale)" `
    -CheckGguf

  if ($SkipHash) {
    Write-Warn "Verifica SHA256 del modello saltata (-SkipHash)."
  } elseif (-not $DryRun) {
    Write-Info "Verifica SHA256 del modello principale (puo richiedere ~15-30s; usa -SkipHash per saltarla)..."
    $hash = (Get-FileHash -LiteralPath $ModelPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($hash -ne $MODEL_SHA256) {
      throw "SHA256 non corrispondente per il modello principale! Atteso $MODEL_SHA256, ottenuto $hash."
    }
    Write-Ok "SHA256 verificato: $hash"
  }

  Invoke-ResumableDownload `
    -Url $ENGRAM_URL `
    -DestPath $EngramPath `
    -ExpectedBytes $ENGRAM_SIZE_BYTES `
    -Label "Qwen4-35B-A3B Engram IQ4_NL (Memoria PLE su SSD)" `
    -CheckGguf

  if ($SkipEmbed) {
    Write-Info "Modello di embedding saltato (-SkipEmbed): la ricerca nel vault resta BM25."
  } else {
    if (-not $DryRun -and -not (Test-Path -LiteralPath $EmbedDir)) {
      New-Item -ItemType Directory -Path $EmbedDir -Force | Out-Null
    }
    Invoke-ResumableDownload `
      -Url $EMBED_URL `
      -DestPath $EmbedPath `
      -ExpectedBytes $EMBED_SIZE_BYTES `
      -Label "Qwen3-Embedding-0.6B Q8_0 (ricerca ibrida nel vault)" `
      -CheckGguf
    if (-not $SkipHash -and -not $DryRun) {
      $embedHash = (Get-FileHash -LiteralPath $EmbedPath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($embedHash -ne $EMBED_SHA256) {
        throw "SHA256 non corrispondente per il modello di embedding! Atteso $EMBED_SHA256, ottenuto $embedHash."
      }
      Write-Ok "SHA256 embedding verificato."
    }
  }
}

# Pulizia cartella temporanea se vuota
if (-not $DryRun -and (Test-Path -LiteralPath $TmpDir)) {
  if ((Get-ChildItem -LiteralPath $TmpDir -Force | Measure-Object).Count -eq 0) {
    Remove-Item -LiteralPath $TmpDir -Force -ErrorAction SilentlyContinue
  }
}

# ============================================================================
# STEP 4/6 - GENERAZIONE FILE PER cuckCoDe.exe E SERVER AI
# ============================================================================
Write-Step "4/6 - Creazione file di avvio e configurazione per cuckCoDe.exe"

$startServerPs1 = @"
param(
  [int]`$Port = $SERVER_PORT,
  [int]`$CtxSize = $ctxSize,
  [int]`$Threads = $threads,
  [int]`$NCpuMoe = -1,
  [int]`$ReasoningBudget = -1,
  [string]`$ReasoningBudgetMessage = "I have thought long enough. I will stop reasoning now and immediately emit the next tool call or final answer based on what I know.",
  [ValidateSet('IQ2_S', 'IQ3_XXS')]
  [string]`$Quant = '$Quant',
  [int]`$CacheRamMiB = 2048,
  [switch]`$NoMtp
)

# Parametri allineati a start-server.ps1 del repository: cuckCoDe passa -Port/-Quant/-CtxSize.
`$ErrorActionPreference = "Stop"
`$Root = Split-Path -Parent `$MyInvocation.MyCommand.Path
`$ServerExe = Join-Path `$Root "llama.cpp\llama-server.exe"
`$PlePath = Join-Path (Join-Path `$Root "$ENGRAM_SUBDIR") "$ENGRAM_FILE_NAME"
function Get-QuantModelPath([string]`$q) {
  Join-Path `$Root ("models\GSQ-RCO-" + `$q + "\Qwen4-35B-A3B-GSQ-RCO-" + `$q + "-abliterated-00001-of-00002.gguf")
}
`$ModelPath = Get-QuantModelPath `$Quant
if (-not (Test-Path -LiteralPath `$ModelPath)) {
  `$other = if (`$Quant -eq 'IQ3_XXS') { 'IQ2_S' } else { 'IQ3_XXS' }
  if (Test-Path -LiteralPath (Get-QuantModelPath `$other)) {
    Write-Warning "Modello `$Quant non presente (`$ModelPath): uso `$other."
    `$Quant = `$other
    `$ModelPath = Get-QuantModelPath `$Quant
  }
}

if (-not (Test-Path -LiteralPath `$ServerExe)) {
  Write-Error "llama-server.exe non trovato in: `$ServerExe"
}
if (-not (Test-Path -LiteralPath `$ModelPath)) {
  Write-Error "Modello GGUF non trovato in: `$ModelPath"
}
if (-not (Test-Path -LiteralPath `$PlePath)) {
  Write-Error "File Engram PLE non trovato in: `$PlePath"
}

Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "  QWEN4-35B-A3B Abliterated (GSQ-RCO `$Quant) - Server Locale" -ForegroundColor Cyan
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "  Modello:  `$ModelPath"
Write-Host "  Engram:   `$PlePath (SSD mmap + lazy-mode on)"
Write-Host "  API/UI:   http://127.0.0.1:`$Port"
Write-Host "  Context:  `$CtxSize | Threads: `$Threads | MTP: `$(-not `$NoMtp) | Cache RAM: `$CacheRamMiB MiB"
Write-Host "==============================================================" -ForegroundColor Cyan

`$argsList = @(
  "-m", `$ModelPath,
  "--ple", `$PlePath,
  "--host", "127.0.0.1",
  "--port", "`$Port",
  "--alias", "qwen4-35b-a3b-abliterated",
  "--load-mode", "mmap",
  "--lazy-mode", "on",
  "-fa", "on",
  "-ctk", "q8_0",
  "-ctv", "q8_0",
  "-c", "`$CtxSize",
  "-np", "1",
  "-t", "`$Threads",
  "-b", "2048",
  "-ub", "512",
  "--jinja",
  "--reasoning-budget", "`$ReasoningBudget",
  "--cache-ram", "`$CacheRamMiB"
)

# Il messaggio serve anche con budget per-request (-1): llama-server lo inietta quando scade il budget della richiesta.
if (`$ReasoningBudget -ne 0 -and -not [string]::IsNullOrWhiteSpace(`$ReasoningBudgetMessage)) {
  `$argsList += @("--reasoning-budget-message", `$ReasoningBudgetMessage)
}

if (`$NCpuMoe -ge 0) {
  `$argsList += @("-ngl", "99", "--fit", "off", "-ot", "per_layer_token_embd=CPU", "--n-cpu-moe", "`$NCpuMoe")
} else {
  # --fit on calcola automaticamente quanti layer MoE tenere in VRAM (lasciando 768 MiB liberi per Windows)
  `$argsList += @("--fit", "on", "--fit-target", "768", "--fit-ctx", "`$CtxSize")
}

if (-not `$NoMtp) {
  `$argsList += @("--spec-type", "draft-mtp", "--spec-draft-n-max", "3")
}

& `$ServerExe @argsList
"@

$startServerCmd = @"
@echo off
title QWEN4-35B-A3B Local Server
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-server.ps1" %*
pause
"@

$startCuckCodeCmd = @"
@echo off
chcp 65001 >nul
setlocal
title Avvio QWEN4 + cuckCoDe
set "ROOT=%~dp0"

powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "try { `$r = Invoke-RestMethod 'http://127.0.0.1:$SERVER_PORT/health' -TimeoutSec 2; if (`$r.status -eq 'ok') { exit 0 } else { exit 1 } } catch { exit 1 }"
if errorlevel 1 (
  echo Avvio del server QWEN4 in una finestra dedicata...
  start "QWEN4 Local Server" powershell.exe -NoProfile -ExecutionPolicy Bypass -NoExit -File "%ROOT%start-server.ps1"
  echo Attesa caricamento modello AI...
  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "`$ok = `$false; for (`$i = 0; `$i -lt 150; `$i++) { try { `$r = Invoke-RestMethod 'http://127.0.0.1:$SERVER_PORT/health' -TimeoutSec 2; if (`$r.status -eq 'ok') { `$ok = `$true; break } } catch {}; Write-Host -NoNewline '.'; Start-Sleep -Seconds 2 }; Write-Host ''; if (-not `$ok) { exit 1 }"
  if errorlevel 1 (
    echo [ERRORE] Il server non ha risposto in tempo. Controlla la finestra del server.
    pause
    exit /b 1
  )
)

if exist "%ROOT%cuckCoDe.exe" (
  echo Apertura cuckCoDe.exe...
  start "" "%ROOT%cuckCoDe.exe"
) else (
  echo [!] cuckCoDe.exe non trovato in %ROOT%
  echo     Apro la Web UI del server su http://127.0.0.1:$SERVER_PORT
  start "" "http://127.0.0.1:$SERVER_PORT"
  pause
)
endlocal
"@

if ($DryRun) {
  Write-Info "[DRY-RUN] Avrei creato: $InstallDir\start-server.ps1"
  Write-Info "[DRY-RUN] Avrei creato: $InstallDir\start-server.cmd"
  Write-Info "[DRY-RUN] Avrei creato: $InstallDir\start-cuckCoDe.cmd"
} else {
  Write-Utf8NoBom (Join-Path $InstallDir "start-server.ps1")   $startServerPs1
  Write-Utf8NoBom (Join-Path $InstallDir "start-server.cmd")   $startServerCmd
  Write-Utf8NoBom (Join-Path $InstallDir "start-cuckCoDe.cmd") $startCuckCodeCmd
  Write-Ok "Creati: start-server.ps1, start-server.cmd, start-cuckCoDe.cmd"
}

# Ricerca automatica di cuckCoDe.exe (se l'utente l'ha appena scaricato)
$targetCuckExe = Join-Path $InstallDir "cuckCoDe.exe"
$cuckExeFound  = $null

if (Test-Path -LiteralPath $targetCuckExe) {
  $cuckExeFound = $targetCuckExe
  Write-Ok "cuckCoDe.exe gia presente in $InstallDir."
} else {
  $candidates = @(
    (Join-Path $InstallDir "cuckCoDe\release\cuckCoDe.exe"),
    (Join-Path $batDir "cuckCoDe.exe"),
    (Join-Path $env:USERPROFILE "Downloads\cuckCoDe.exe"),
    (Join-Path $env:USERPROFILE "Desktop\cuckCoDe.exe")
  ) | Select-Object -Unique
  foreach ($cand in $candidates) {
    if (Test-Path -LiteralPath $cand) {
      $cuckExeFound = $cand
      break
    }
  }
  if ($cuckExeFound) {
    if ($DryRun) {
      Write-Info "[DRY-RUN] Trovato cuckCoDe.exe in $cuckExeFound -> avrei copiato in $targetCuckExe"
    } else {
      Write-Info "Trovato cuckCoDe.exe in $cuckExeFound -> lo copio in $InstallDir..."
      Copy-Item -LiteralPath $cuckExeFound -Destination $targetCuckExe -Force
      $cuckExeFound = $targetCuckExe
      Write-Ok "cuckCoDe.exe copiato in $targetCuckExe."
    }
  } elseif ($DryRun -or $SkipDownloads) {
    Write-Warn "cuckCoDe.exe non ancora trovato in $InstallDir, Downloads o Desktop (download release saltato)."
    Write-Info "Quando lo scarichi, copialo semplicemente in: $InstallDir"
  } else {
    # Download opzionale dalla release GitHub pubblica (mai bloccante)
    $relBase = "https://github.com/Loverrider/cuckcode/releases/latest/download"
    $dlTmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cuckCoDe-" + [guid]::NewGuid().ToString("N") + ".exe")
    try {
      Write-Info "cuckCoDe.exe non trovato in locale: provo a scaricarlo da $relBase ..."
      Invoke-WebRequest -Uri "$relBase/cuckCoDe.exe" -OutFile $dlTmp -UseBasicParsing -ErrorAction Stop
      $okHash = $true
      try {
        $sums = (Invoke-WebRequest -Uri "$relBase/SHA256SUMS.txt" -UseBasicParsing -ErrorAction Stop).Content
        $line = ($sums -split "`r?`n") | Where-Object { $_ -match "cuckCoDe\.exe\s*$" } | Select-Object -First 1
        if ($line) {
          $expected = ($line -split "\s+")[0].ToLowerInvariant()
          $actual = (Get-FileHash -LiteralPath $dlTmp -Algorithm SHA256).Hash.ToLowerInvariant()
          if ($expected -ne $actual) { $okHash = $false; Write-Warn "SHA256 di cuckCoDe.exe non corrispondente (atteso $expected, ottenuto $actual): file scartato." }
          else { Write-Ok "SHA256 di cuckCoDe.exe verificato." }
        } else {
          Write-Info "SHA256SUMS.txt non contiene cuckCoDe.exe: verifica saltata."
        }
      } catch {
        Write-Info "SHA256SUMS.txt non disponibile nella release: verifica saltata."
      }
      if ($okHash) {
        Move-Item -LiteralPath $dlTmp -Destination $targetCuckExe -Force
        $cuckExeFound = $targetCuckExe
        Write-Ok "cuckCoDe.exe scaricato in $targetCuckExe."
      }
    } catch {
      Write-Warn "Release di cuckCoDe.exe non disponibile (ancora non pubblicata o rete assente): $($_.Exception.Message)"
    } finally {
      if (Test-Path -LiteralPath $dlTmp) { Remove-Item -LiteralPath $dlTmp -Force -ErrorAction SilentlyContinue }
    }
    if (-not $cuckExeFound) {
      # Fallback automatico da sorgenti se siamo in un git clone e Node.js/npm e' installato
      $srcDir = Join-Path $InstallDir "cuckCoDe"
      $srcPkg = Join-Path $srcDir "package.json"
      $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
      if ((Test-Path -LiteralPath $srcPkg) -and $npmCmd) {
        Write-Info "Sorgenti cuckCoDe trovati + Node.js presente: compilo cuckCoDe.exe in locale..."
        Push-Location $srcDir
        try {
          if (-not (Test-Path -LiteralPath (Join-Path $srcDir "node_modules"))) {
            & $npmCmd.Source ci
            if ($LASTEXITCODE -ne 0) { throw "npm ci fallito (exit $LASTEXITCODE)" }
          }
          & $npmCmd.Source run dist
          if ($LASTEXITCODE -ne 0) { throw "npm run dist fallito (exit $LASTEXITCODE)" }
          $builtExe = Join-Path $srcDir "release\cuckCoDe.exe"
          if (Test-Path -LiteralPath $builtExe) {
            Copy-Item -LiteralPath $builtExe -Destination $targetCuckExe -Force
            $cuckExeFound = $targetCuckExe
            Write-Ok "cuckCoDe.exe compilato dai sorgenti e copiato in $targetCuckExe."
          }
        } catch {
          Write-Warn "Compilazione locale di cuckCoDe.exe non riuscita: $($_.Exception.Message)"
        } finally {
          Pop-Location
        }
      }
    }
    if (-not $cuckExeFound) {
      Write-Warn "cuckCoDe.exe non ancora trovato in $InstallDir, Downloads o Desktop."
      Write-Info "Quando lo scarichi, copialo semplicemente in: $InstallDir"
    }
  }
}

# Configura %APPDATA%\cuckCoDe\settings.json solo se non esiste ancora (non sovrascrive mai impostazioni esistenti)
$cuckAppDataDir  = Join-Path $env:APPDATA "cuckCoDe"
$cuckSettingsFile = Join-Path $cuckAppDataDir "settings.json"
if (-not (Test-Path -LiteralPath $cuckSettingsFile)) {
  $settingsObj = [ordered]@{
    qwenRoot        = $InstallDir
    serverUrl       = "http://127.0.0.1:$SERVER_PORT"
    startScript     = "start-server.ps1"
    lastWorkspace   = $WorkDir
    projects        = @($WorkDir)
    settingsVersion = 2
  }
  $settingsJson = $settingsObj | ConvertTo-Json -Depth 4
  if ($DryRun) {
    Write-Info "[DRY-RUN] Avrei creato configurazione iniziale: $cuckSettingsFile"
  } else {
    Write-Utf8NoBom $cuckSettingsFile $settingsJson
    Write-Ok "Configurazione iniziale cuckCoDe salvata in $cuckSettingsFile (punta a $InstallDir)."
  }
} else {
  Write-Info "Impostazioni esistenti trovate in $cuckSettingsFile (non toccate)."
}

# ============================================================================
# STEP 5/6 - AVVIO DEL SERVER AI E VERIFICA REALE
# ============================================================================
Write-Step "5/6 - Avvio del server AI Qwen4-35B-A3B"

if ($DryRun -or $NoLaunch) {
  Write-Info "Avvio server saltato ($(if ($DryRun) { '-DryRun' } else { '-NoLaunch' }))."
} else {
  if (Test-ServerHealth $SERVER_PORT) {
    Write-Ok "Server QWEN4 gia attivo su http://127.0.0.1:$SERVER_PORT"
  } else {
    Write-Info "Avvio server locale in una finestra dedicata (non chiuderla mentre usi l'AI)..."
    $serverScriptPath = Join-Path $InstallDir "start-server.ps1"
    Start-Process -FilePath "powershell.exe" -ArgumentList @(
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit",
      "-File", "`"$serverScriptPath`"",
      "-Port", "$SERVER_PORT"
    ) -WorkingDirectory $InstallDir

    Write-Host "  Caricamento modello in corso (circa 15-45 secondi su SSD NVMe)..." -ForegroundColor Yellow
    $ready = $false
    $maxWaitSec = 300
    for ($elapsed = 0; $elapsed -lt $maxWaitSec; $elapsed += 2) {
      Start-Sleep -Seconds 2
      if (Test-ServerHealth $SERVER_PORT) {
        $ready = $true
        Write-Host ""
        Write-Ok "Server QWEN4 ONLINE e pronto in ${elapsed}s!"
        break
      }
      Write-Host -NoNewline "."
    }
    if (-not $ready) {
      Write-Host ""
      throw "Il server non ha risposto entro ${maxWaitSec}s su http://127.0.0.1:$SERVER_PORT/health. Controlla la finestra del server."
    }
  }

  # Verifica /props reale
  try {
    $props = Invoke-RestMethod -Uri "http://127.0.0.1:$SERVER_PORT/props" -TimeoutSec 5 -ErrorAction Stop
    $liveCtx = if ($props.default_generation_settings.n_ctx) { $props.default_generation_settings.n_ctx } else { $props.n_ctx }
    Write-Ok "Modello attivo: $($props.model_alias) | Contesto live: $liveCtx token"
  } catch {
    Write-Info "Server online (endpoint /props non disponibile)."
  }
}

# ============================================================================
# STEP 6/6 - AVVIO DI cuckCoDe.exe
# ============================================================================
Write-Step "6/6 - Avvio finale"

if ($DryRun -or $NoLaunch) {
  Write-Ok "Setup completato (modalita test senza avvio app)."
} else {
  if ($cuckExeFound -and (Test-Path -LiteralPath $cuckExeFound)) {
    Write-Ok "Apro cuckCoDe.exe collegato al server AI locale!"
    Start-Process -FilePath $cuckExeFound -WorkingDirectory $InstallDir
  } else {
    Write-Warn "Server AI attivo e funzionante su http://127.0.0.1:$SERVER_PORT"
    Write-Info "Apro la chat nel browser. Appena scarichi cuckCoDe.exe, mettilo in:"
    Write-Host "    $InstallDir" -ForegroundColor Green
    Write-Info "e poi usa start-cuckCoDe.cmd (oppure apri direttamente cuckCoDe.exe)."
    Start-Process "http://127.0.0.1:$SERVER_PORT"
  }
}

Write-Host ""
Write-Host "==============================================================" -ForegroundColor Green
Write-Host "  TUTTO PRONTO!" -ForegroundColor Green
Write-Host "  Cartella installazione: $InstallDir" -ForegroundColor White
Write-Host "  Per avviare in futuro:  doppio click su start-cuckCoDe.cmd" -ForegroundColor White
Write-Host "                          (oppure apri cuckCoDe.exe e premi Avvia)" -ForegroundColor Gray
Write-Host "==============================================================" -ForegroundColor Green
exit 0
