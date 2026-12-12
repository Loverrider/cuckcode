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
  [string]$Model = "",   # id del catalogo, quantizzazione nota, utente/repo[:QUANT] o link Hugging Face; vuoto = lo chiede il setup
  [ValidateSet('', 'IQ3_XXS', 'IQ2_S')]
  [string]$Quant = "",   # compatibilita': IQ2_S = qwen4-iq2, IQ3_XXS = qwen4-iq3 (-Model ha la precedenza)
  [switch]$SkipEmbed,    # non scarica il modello di embedding per la ricerca ibrida nel vault
  [switch]$VerifyHash,   # mantenuto per compatibilita: la verifica SHA256 e' ora attiva di default
  [switch]$SkipHash      # disattiva la verifica SHA256 dei modelli
)

# ----------------------------------------------------------------------------
# SCELTA DEL MODELLO
#   Il setup chiede quale modello installare (elenco numerato oppure testo libero) e costruisce
#   tutto l'ambiente da quella scelta: file, manifest models\installed-model.json, script di avvio,
#   impostazioni di cuckCoDe e porta del server. Con -Yes usa il modello consigliato per questo PC
#   (o quello gia installato). Con -Model <testo> la domanda viene saltata.
#   Testo accettato da -Model: numero dell'elenco, id del catalogo (qwen4-iq2, qwen4-iq3,
#   qwen4-ud-iq4xs, qwen4-ud-q4km, qwen4-ud-q4kxl, qwen4-ud-q5kxl, qwen4-ud-q6kxl), IQ2_S, IQ3_XXS,
#   UD-IQ4_XS, UD-Q4_K_M, UD-Q4_K_XL, UD-Q5_K_XL, UD-Q6_K_XL, utente/repo,
#   utente/repo:QUANT oppure il link di un repo o di un file .gguf su huggingface.co.
#   -Quant IQ2_S|IQ3_XXS resta come scorciatoia (equivale a -Model qwen4-iq2 / qwen4-iq3).
#
# VERIFICA SHA256
#   Catalogo: i valori sono scritti qui sotto (fonte: https://huggingface.co/api/models/<repo>/tree/main, campo lfs.oid).
#   Modelli Hugging Face generici: il valore e' lfs.oid letto dal repository.
#   Embedding (vault): Qwen/Qwen3-Embedding-0.6B-GGUF, Qwen3-Embedding-0.6B-Q8_0.gguf
#            06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439  (639150592 byte)
#   La verifica e' attiva di default; usa -SkipHash per saltarla. Gli hash gia calcolati restano in
#   models\.verified.json: se il file non cambia non viene ricalcolato.
#
# HARDWARE (MoE 35B con ~3B parametri attivi)
#   Modello consigliato: il piu grande del catalogo che sta in RAM + VRAM e resta veloce
#   (vedi "QUANTA MEMORIA SERVE A UN MODELLO"). Esempi: 12 GB VRAM + 16 GB RAM -> qwen4-iq3;
#   12 GB + 32 GB -> qwen4-ud-q4km; 16 GB + 32 GB -> qwen4-ud-q5kxl; 24 GB + 32 GB -> qwen4-ud-q6kxl.
#   Contesto e offload MoE si adattano alla VRAM rilevata (vedi "Calcolo automatico contesto"):
#     - 8 GB VRAM  : contesto 32768; i layer MoE che non entrano restano in RAM/CPU (--fit on). Funziona, piu lento.
#     - 12 GB VRAM : (CUDA) contesto 65536; la maggior parte dei layer MoE sta in VRAM.
#     - 16+ GB VRAM: (CUDA) contesto 65536; quasi tutto in VRAM, massima velocita.
#     - < 8 GB / senza GPU: contesto 16384, inferenza prevalentemente su CPU (lenta). Consigliati 32 GB di RAM.
# ----------------------------------------------------------------------------

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

# ============================================================================
# CONFIGURAZIONE UFFICIALE (verificata: llama.cpp b13030 + Qwen4-35B-A3B)
# ============================================================================
$SETUP_VERSION     = "1.3.0"
$LLAMA_BUILD       = "b13030"
$LLAMA_BUILD_NUM   = [int]($LLAMA_BUILD -replace '\D', '')
$LLAMA_BASE_URL    = "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_BUILD"
$URL_LLAMA_CUDA    = "$LLAMA_BASE_URL/llama-$LLAMA_BUILD-bin-win-cuda-12.4-x64.zip"
$URL_CUDART_CUDA   = "$LLAMA_BASE_URL/cudart-llama-bin-win-cuda-12.4-x64.zip"
$URL_LLAMA_VULKAN  = "$LLAMA_BASE_URL/llama-$LLAMA_BUILD-bin-win-vulkan-x64.zip"
$URL_LLAMA_CPU     = "$LLAMA_BASE_URL/llama-$LLAMA_BUILD-bin-win-cpu-x64.zip"
$URL_VCREDIST      = "https://aka.ms/vs/17/release/vc_redist.x64.exe"

$HF_BASE           = "https://huggingface.co"
$RELEASE_BASE_URL  = "https://github.com/Loverrider/cuckcode/releases/latest/download"
$RELEASE_API_URL   = "https://api.github.com/repos/Loverrider/cuckcode/releases/latest"
$HTTP_USER_AGENT   = "QWEN4-FirstSetup"

# Modello di embedding per la ricerca ibrida nel vault (default di cuckCoDe, gira su CPU).
$EMBED_SUBDIR      = "models\embed"
$EMBED_FILE_NAME   = "Qwen3-Embedding-0.6B-Q8_0.gguf"
$EMBED_URL         = "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/$EMBED_FILE_NAME"
$EMBED_SIZE_BYTES  = [int64]639150592
$EMBED_SHA256      = "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439"

$SERVER_PORT       = 8080
$SERVER_PORT_FIRST = 8080
$SERVER_PORT_LAST  = 8099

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
# CATALOGO MODELLI (id, nome, file, dimensioni, SHA256)
# ============================================================================
function New-CatalogFile([string]$Repo, [string]$Remote, [string]$Rel, [int64]$Size, [string]$Sha256) {
  return @{ Url = "$HF_BASE/$Repo/resolve/main/$Remote"; Rel = $Rel; Size = $Size; Sha256 = $Sha256 }
}

$GSQ_REPO      = "SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF"
$UD_REPO       = "SC117/Qwen4-35B-A3B-abliterated-UD-GGUF"
$UD_PART2_SHA  = "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4"

# Seconda parte (tabella PLE / Engram) condivisa dai modelli GSQ-RCO: il repo SC117 pubblica solo la parte 1.
# Resta in models\GSQ-RCO-IQ2_S (percorso storico, atteso anche dal vecchio start-server.ps1).
$ENGRAM = @{
  Url    = "$HF_BASE/unsloth/Qwen4-35B-A3B-GGUF/resolve/main/engram/Qwen4-35B-A3B-engram-IQ4_NL.gguf_file"
  Rel    = "models\GSQ-RCO-IQ2_S\Qwen4-35B-A3B-engram-IQ4_NL.gguf"
  Size   = [int64]11520258240
  Sha256 = "da740466adc6ca45106b7bb1612a6f47be3c0079364be382c299aa001287ba2b"
}

$CATALOG = @(
  @{
    Id = 'qwen4-iq2'; Name = 'Qwen4-35B-A3B abliterated IQ2_S (GSQ-RCO)'; Repo = $GSQ_REPO; Aliases = @('IQ2_S'); LegacyQuant = 'IQ2_S'; UseEngram = $true
    Hint = 'il piu leggero: GPU da 8 GB con 16 GB di RAM, oppure solo CPU'
    Files = @( (New-CatalogFile $GSQ_REPO 'Qwen4-35B-A3B-GSQ-RCO-IQ2_S-abliterated-00001-of-00002.gguf' 'models\GSQ-RCO-IQ2_S\Qwen4-35B-A3B-GSQ-RCO-IQ2_S-abliterated-00001-of-00002.gguf' 13386391840 'e3a5937bda38d3fed42c6897b32abb40c56faf837e9403c5be98881319bd0c38') )
  },
  @{
    Id = 'qwen4-iq3'; Name = 'Qwen4-35B-A3B abliterated IQ3_XXS (GSQ-RCO)'; Repo = $GSQ_REPO; Aliases = @('IQ3_XXS'); LegacyQuant = 'IQ3_XXS'; UseEngram = $true
    Hint = 'ottimo per il codice: GPU da 12 GB con 16 GB di RAM, o GPU da 8 GB con 32 GB'
    Files = @( (New-CatalogFile $GSQ_REPO 'Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-abliterated-00001-of-00002.gguf' 'models\GSQ-RCO-IQ3_XXS\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-abliterated-00001-of-00002.gguf' 15537914144 '8c10000e08a4c97def0fdddf0aeda3bb9c801c832eb256d56aee03c0b5e4b4f3') )
  },
  @{
    Id = 'qwen4-ud-iq4xs'; Name = 'Qwen4-35B-A3B abliterated UD-IQ4_XS (Unsloth Dynamic)'; Repo = $UD_REPO; Aliases = @('UD-IQ4_XS'); LegacyQuant = ''; UseEngram = $false
    Hint = 'qualita'' alta: GPU da 16 GB con 16 GB di RAM'
    Files = @(
      (New-CatalogFile $UD_REPO 'UD-IQ4_XS/Qwen4-35B-A3B-abliterated-UD-IQ4_XS-00001-of-00002.gguf' 'models\UD-IQ4_XS\Qwen4-35B-A3B-abliterated-UD-IQ4_XS-00001-of-00002.gguf' 20516282464 '7cfc30e5159a67346061c2084cf4e65f068b2b0ad17c12f255903767acdf317f'),
      (New-CatalogFile $UD_REPO 'UD-IQ4_XS/Qwen4-35B-A3B-abliterated-UD-IQ4_XS-00002-of-00002.gguf' 'models\UD-IQ4_XS\Qwen4-35B-A3B-abliterated-UD-IQ4_XS-00002-of-00002.gguf' 11520258240 $UD_PART2_SHA)
    )
  },
  @{
    Id = 'qwen4-ud-q4km'; Name = 'Qwen4-35B-A3B abliterated UD-Q4_K_M (Unsloth Dynamic)'; Repo = $UD_REPO; Aliases = @('UD-Q4_K_M'); LegacyQuant = ''; UseEngram = $false
    Hint = 'qualita'' alta: GPU da 12 GB con 32 GB di RAM'
    Files = @(
      (New-CatalogFile $UD_REPO 'UD-Q4_K_M/Qwen4-35B-A3B-abliterated-UD-Q4_K_M-00001-of-00002.gguf' 'models\UD-Q4_K_M\Qwen4-35B-A3B-abliterated-UD-Q4_K_M-00001-of-00002.gguf' 23664328800 '93808e18f16e4b34ed3a40d016f1eaa4464e520ccc4b247cba1d842d71137f4a'),
      (New-CatalogFile $UD_REPO 'UD-Q4_K_M/Qwen4-35B-A3B-abliterated-UD-Q4_K_M-00002-of-00002.gguf' 'models\UD-Q4_K_M\Qwen4-35B-A3B-abliterated-UD-Q4_K_M-00002-of-00002.gguf' 11520258240 $UD_PART2_SHA)
    )
  },
  @{
    Id = 'qwen4-ud-q4kxl'; Name = 'Qwen4-35B-A3B abliterated UD-Q4_K_XL (Unsloth Dynamic)'; Repo = $UD_REPO; Aliases = @('UD-Q4_K_XL'); LegacyQuant = ''; UseEngram = $false
    Hint = 'come Q4_K_M ma un po'' piu preciso e piu pesante (+1 GB)'
    Files = @(
      (New-CatalogFile $UD_REPO 'UD-Q4_K_XL/Qwen4-35B-A3B-abliterated-UD-Q4_K_XL-00001-of-00002.gguf' 'models\UD-Q4_K_XL\Qwen4-35B-A3B-abliterated-UD-Q4_K_XL-00001-of-00002.gguf' 24719106144 'a61b69570bf33ed81ba1b6c43e634df5c3c89bcb9ac954b3b2c5f81b2060eb7d'),
      (New-CatalogFile $UD_REPO 'UD-Q4_K_XL/Qwen4-35B-A3B-abliterated-UD-Q4_K_XL-00002-of-00002.gguf' 'models\UD-Q4_K_XL\Qwen4-35B-A3B-abliterated-UD-Q4_K_XL-00002-of-00002.gguf' 11520258240 $UD_PART2_SHA)
    )
  },
  @{
    Id = 'qwen4-ud-q5kxl'; Name = 'Qwen4-35B-A3B abliterated UD-Q5_K_XL (Unsloth Dynamic)'; Repo = $UD_REPO; Aliases = @('UD-Q5_K_XL'); LegacyQuant = ''; UseEngram = $false
    Hint = 'qualita'' molto alta: GPU da 16 GB con 32 GB di RAM'
    Files = @(
      (New-CatalogFile $UD_REPO 'UD-Q5_K_XL/Qwen4-35B-A3B-abliterated-UD-Q5_K_XL-00001-of-00002.gguf' 'models\UD-Q5_K_XL\Qwen4-35B-A3B-abliterated-UD-Q5_K_XL-00001-of-00002.gguf' 27838636640 '2b7f55d6115eb64d3fefa73ff98a590feb1f52ea37ca2d0fb2fd1c43028e91f5'),
      (New-CatalogFile $UD_REPO 'UD-Q5_K_XL/Qwen4-35B-A3B-abliterated-UD-Q5_K_XL-00002-of-00002.gguf' 'models\UD-Q5_K_XL\Qwen4-35B-A3B-abliterated-UD-Q5_K_XL-00002-of-00002.gguf' 15360344256 '936673997e4764f046df6db5b59875c26b2b7cd0dfeb4e369458b02bb9c2f25e')
    )
  },
  @{
    Id = 'qwen4-ud-q6kxl'; Name = 'Qwen4-35B-A3B abliterated UD-Q6_K_XL (Unsloth Dynamic)'; Repo = $UD_REPO; Aliases = @('UD-Q6_K_XL'); LegacyQuant = ''; UseEngram = $false
    Hint = 'quasi senza perdita: GPU da 24 GB con 32 GB di RAM'
    Files = @(
      (New-CatalogFile $UD_REPO 'UD-Q6_K_XL/Qwen4-35B-A3B-abliterated-UD-Q6_K_XL-00001-of-00002.gguf' 'models\UD-Q6_K_XL\Qwen4-35B-A3B-abliterated-UD-Q6_K_XL-00001-of-00002.gguf' 30450999392 '220d5281bcbc33e5efdd568163f38e7e36bae3bbd2cc59803ddc5b35bdef3f66'),
      (New-CatalogFile $UD_REPO 'UD-Q6_K_XL/Qwen4-35B-A3B-abliterated-UD-Q6_K_XL-00002-of-00002.gguf' 'models\UD-Q6_K_XL\Qwen4-35B-A3B-abliterated-UD-Q6_K_XL-00002-of-00002.gguf' 21760487616 '537fac733dd303202d4d13e517fd27eb0726b4e6452a45ae6540fa5db067ba0e')
    )
  }
)

function Get-CatalogExtraBytes($Entry) {
  $sum = [int64]0
  if ($Entry.UseEngram) { $sum += $ENGRAM.Size }
  for ($i = 1; $i -lt $Entry.Files.Count; $i++) { $sum += $Entry.Files[$i].Size }
  return $sum
}

# ----------------------------------------------------------------------------
# QUANTA MEMORIA SERVE A UN MODELLO (RAM + VRAM)
#   Qwen4-35B-A3B: il file principale (esperti MoE) deve stare in memoria; la seconda parte (tabella PLE/engram)
#   viene letta dal disco quando serve, quindi ne conta solo una quota. Misura di riferimento: IQ3_XXS su
#   RTX 3060 12 GB + 16 GB di RAM gira a 33-52 token/s. Per gli altri modelli conta tutto il file.
#   Un modello "ci sta" se servono al massimo i GB disponibili (RAM e VRAM tolta la riserva per Windows,
#   cuckCoDe e desktop). E' "veloce" se al massimo MEM_MAX_CPU_WEIGHTS_GIB di pesi restano nella RAM di
#   sistema: oltre, ogni token legge troppi dati dalla RAM e la generazione rallenta molto.
# ----------------------------------------------------------------------------
$MEM_RESERVE_RAM_GIB     = 5     # Windows + cuckCoDe
$MEM_RESERVE_VRAM_GIB    = 1     # desktop di Windows
$MEM_GPU_OVERHEAD_GIB    = 2.5   # VRAM che non ospita pesi: desktop, cache KV, buffer di calcolo
$MEM_RUNTIME_GIB         = 1.5   # cache KV e buffer di calcolo
$MEM_ENGRAM_CACHE_GIB    = 3     # quota della seconda parte (PLE) tenuta in memoria
$MEM_MAX_CPU_WEIGHTS_GIB = 13    # oltre questa quota di pesi nella RAM di sistema il modello e' lento

function Get-UsableMemoryGiB {
  $vramGiB = [double]$gpuVramMiB / 1024
  return ([math]::Max(0.0, [double]$ramGiB - $MEM_RESERVE_RAM_GIB) + [math]::Max(0.0, $vramGiB - $MEM_RESERVE_VRAM_GIB))
}

function Get-PlanResidentBytes($Plan) {
  $sum = [int64]0
  foreach ($f in @($Plan.Files)) {
    if ($Plan.Arch -ne 'qwen4exp' -or $f.Role -eq 'model') { $sum += [int64]$f.Size }
  }
  return $sum
}

# NeedGiB = memoria che serve; UsableGiB = memoria disponibile; CpuGiB = pesi che restano nella RAM di sistema.
function Get-ModelFit($Plan) {
  $resident = [double](Get-PlanResidentBytes $Plan) / 1GB
  $need = $resident + $MEM_RUNTIME_GIB
  if ($Plan.Arch -eq 'qwen4exp' -and @($Plan.Files).Count -gt 1) { $need += $MEM_ENGRAM_CACHE_GIB }
  $usable = Get-UsableMemoryGiB
  $gpuWeights = [math]::Max(0.0, ([double]$gpuVramMiB / 1024) - $MEM_GPU_OVERHEAD_GIB)
  $cpu = [math]::Max(0.0, $resident - $gpuWeights)
  return @{ NeedGiB = $need; UsableGiB = $usable; CpuGiB = $cpu; Fits = ($need -le $usable); Fast = ($cpu -le $MEM_MAX_CPU_WEIGHTS_GIB) }
}

# Il modello piu grande del catalogo (ordinato dal piu piccolo) che ci sta ed e' veloce; se nessuno, il piu leggero.
function Get-RecommendedModelId {
  $best = $CATALOG[0].Id
  foreach ($e in $CATALOG) {
    $fit = Get-ModelFit (New-ModelPlan $e)
    if ($fit.Fits -and $fit.Fast) { $best = $e.Id }
  }
  return $best
}

function Get-ModelFitText($Fit) {
  if (-not $Fit.Fits) { return ("troppo grande: servono circa {0:N0} GB tra RAM e VRAM, ne hai circa {1:N0}: molto lento" -f $Fit.NeedGiB, $Fit.UsableGiB) }
  if (-not $Fit.Fast) { return ("ci sta, ma circa {0:N0} GB restano nella RAM di sistema: piu lento" -f $Fit.CpuGiB) }
  return ("ci sta (servono circa {0:N0} GB tra RAM e VRAM)" -f $Fit.NeedGiB)
}

# Avvisa se il modello scelto non ci sta o sara lento. Restituisce $false se l'utente preferisce sceglierne un altro.
function Confirm-ModelFit($Plan, [string]$InstalledId, [bool]$CanAsk) {
  $fit = Get-ModelFit $Plan
  if ($fit.Fits -and $fit.Fast) { return $true }
  if ($fit.Fits) {
    Write-Warn ("{0}: circa {1:N0} GB del modello restano nella RAM di sistema invece che sulla scheda video. Funziona, ma e' piu lento del modello consigliato." -f $Plan.Name, $fit.CpuGiB)
    return $true
  }
  Write-Warn ("{0} ha bisogno di circa {1:N0} GB tra RAM e VRAM; su questo PC ne restano circa {2:N0} (tolti Windows e cuckCoDe)." -f $Plan.Name, $fit.NeedGiB, $fit.UsableGiB)
  Write-Warn "Funziona, ma una parte del modello verra letta di continuo dal disco: le risposte saranno molto lente."
  if (-not $CanAsk -or ($InstalledId -and $Plan.Id -eq $InstalledId)) { return $true }
  $a = ("" + (Read-Host "  S = installalo comunque, INVIO = torna all'elenco")).Trim()
  return ($a -ieq 'S')
}

# Piano di installazione: tutto quello che serve sapere su un modello scelto (catalogo o Hugging Face).
function New-ModelPlan($Entry) {
  $files = @()
  $first = $true
  foreach ($f in $Entry.Files) {
    $role = if ($first) { 'model' } else { 'part' }
    $files += @{ Url = $f.Url; Rel = $f.Rel; Size = [int64]$f.Size; Sha256 = $f.Sha256; Role = $role }
    $first = $false
  }
  $shards = @()
  if ($Entry.UseEngram) {
    $files += @{ Url = $ENGRAM.Url; Rel = $ENGRAM.Rel; Size = [int64]$ENGRAM.Size; Sha256 = $ENGRAM.Sha256; Role = 'shard' }
    $shards += $ENGRAM.Rel
  }
  return @{
    Id = $Entry.Id; Name = $Entry.Name; Alias = 'qwen4-35b-a3b-abliterated'; Repo = $Entry.Repo
    Source = "$HF_BASE/$($Entry.Repo)"; Arch = 'qwen4exp'; Mtp = $true; ContextLength = [int64]1048576
    Files = $files; ModelRel = $Entry.Files[0].Rel; ShardRels = $shards; LegacyQuant = $Entry.LegacyQuant
  }
}

# Ricostruisce il piano dal manifest gia installato (usato se Hugging Face non e' raggiungibile al rilancio).
function New-PlanFromManifest($M) {
  $files = @()
  foreach ($f in @($M.files)) {
    $role = 'part'
    if ($f.path -eq $M.model) { $role = 'model' }
    elseif (@($M.shards) -contains $f.path) { $role = 'shard' }
    $files += @{ Url = ""; Rel = [string]$f.path; Size = [int64]$f.size; Sha256 = [string]$f.sha256; Role = $role }
  }
  $shards = @()
  foreach ($s in @($M.shards)) { if ($s) { $shards += [string]$s } }
  return @{
    Id = [string]$M.id; Name = [string]$M.name; Alias = [string]$M.alias; Repo = ""
    Source = [string]$M.source; Arch = [string]$M.arch; Mtp = [bool]$M.mtp; ContextLength = [int64]$M.contextLength
    Files = $files; ModelRel = [string]$M.model; ShardRels = $shards; LegacyQuant = ''
  }
}

function Get-PlanBytes($Plan) {
  $sum = [int64]0
  foreach ($f in $Plan.Files) { $sum += [int64]$f.Size }
  return $sum
}

function Show-ModelMenu([string]$RecommendedId, [string]$InstalledId) {
  Write-Host ""
  Write-Host "  Quale modello vuoi installare?" -ForegroundColor White
  for ($i = 0; $i -lt $CATALOG.Count; $i++) {
    $e = $CATALOG[$i]
    $tags = ""
    if ($e.Id -eq $RecommendedId) { $tags += "  [CONSIGLIATO]" }
    if ($InstalledId -and $e.Id -eq $InstalledId) { $tags += "  [GIA INSTALLATO]" }
    $color = if ($e.Id -eq $RecommendedId) { "Green" } else { "White" }
    Write-Host ("   {0}) {1} - {2}{3}" -f ($i + 1), $e.Id, $e.Name, $tags) -ForegroundColor $color
    $extra = Get-CatalogExtraBytes $e
    Write-Host ("        file principale {0} + parte aggiuntiva {1}" -f (Format-GiB $e.Files[0].Size), (Format-GiB $extra)) -ForegroundColor Gray
    Write-Host ("        per chi: {0}" -f $e.Hint) -ForegroundColor Gray
    $fit = Get-ModelFit (New-ModelPlan $e)
    $fitColor = if (-not $fit.Fits) { "Red" } elseif (-not $fit.Fast) { "Yellow" } else { "DarkGreen" }
    Write-Host ("        su questo PC: {0}" -f (Get-ModelFitText $fit)) -ForegroundColor $fitColor
  }
  Write-Host ""
  Write-Host "  Oppure scrivi un modello di Hugging Face: utente/repo, utente/repo:QUANT o il link a un file .gguf" -ForegroundColor White
}

# Riconosce il testo scritto dall'utente. Restituisce @{Kind='catalog'|'hf'; ...} oppure $null se non lo capisce.
function ConvertFrom-ModelText([string]$Text) {
  $t = ("" + $Text).Trim().Trim('"').Trim("'").Trim()
  if (-not $t) { return $null }
  if ($t -match '^\d+$') {
    $n = 0
    if ([int]::TryParse($t, [ref]$n) -and $n -ge 1 -and $n -le $CATALOG.Count) { return @{ Kind = 'catalog'; Entry = $CATALOG[$n - 1] } }
    return $null
  }
  foreach ($e in $CATALOG) {
    if ($e.Id -ieq $t) { return @{ Kind = 'catalog'; Entry = $e } }
    foreach ($a in $e.Aliases) {
      if ($a -ieq $t) { return @{ Kind = 'catalog'; Entry = $e } }
    }
  }
  $m = [regex]::Match($t, '^(?i)https?://(?:www\.)?(?:huggingface\.co|hf\.co)/([\w.-]+)/([\w.-]+)(?:/(?:resolve|blob)/([^/?#\s]+)/([^?#\s]+))?')
  if ($m.Success) {
    $path = $m.Groups[4].Value
    if ($path -and $path -notmatch '(?i)\.gguf$') { return $null }
    return @{ Kind = 'hf'; Repo = "$($m.Groups[1].Value)/$($m.Groups[2].Value)"; Quant = ''; Rev = $m.Groups[3].Value; FilePath = $path }
  }
  $m = [regex]::Match($t, '^([\w.-]+)/([\w.-]+)(?::([\w.\-]+))?$')
  if ($m.Success) {
    return @{ Kind = 'hf'; Repo = "$($m.Groups[1].Value)/$($m.Groups[2].Value)"; Quant = $m.Groups[3].Value; Rev = ''; FilePath = '' }
  }
  return $null
}

# ============================================================================
# LETTURA DELL'INTESTAZIONE GGUF (solo metadati, senza scaricare il modello)
# ============================================================================
$script:GGUF_SIZES = @{ 0 = 1; 1 = 1; 2 = 2; 3 = 2; 4 = 4; 5 = 4; 6 = 4; 7 = 1; 10 = 8; 11 = 8; 12 = 8 }

function Skip-GgufValue($Stream, $Reader, [uint32]$Type, [int]$Depth = 0) {
  if ($Depth -gt 8) { throw "intestazione GGUF non valida (array annidati troppo profondi)" }
  if ($Type -eq 8) {
    $len = $Reader.ReadUInt64()
    [void]$Stream.Seek([int64]$len, [System.IO.SeekOrigin]::Current)
    return
  }
  if ($Type -eq 9) {
    $et = $Reader.ReadUInt32()
    $cnt = $Reader.ReadUInt64()
    if ($et -eq 8) {
      for ($j = [uint64]0; $j -lt $cnt; $j++) {
        $len = $Reader.ReadUInt64()
        [void]$Stream.Seek([int64]$len, [System.IO.SeekOrigin]::Current)
      }
    } elseif ($script:GGUF_SIZES.ContainsKey([int]$et)) {
      [void]$Stream.Seek([int64]$cnt * [int64]$script:GGUF_SIZES[[int]$et], [System.IO.SeekOrigin]::Current)
    } else {
      for ($j = [uint64]0; $j -lt $cnt; $j++) { Skip-GgufValue $Stream $Reader $et ($Depth + 1) }
    }
    return
  }
  if (-not $script:GGUF_SIZES.ContainsKey([int]$Type)) { throw "tipo GGUF sconosciuto: $Type" }
  [void]$Stream.Seek([int64]$script:GGUF_SIZES[[int]$Type], [System.IO.SeekOrigin]::Current)
}

# Legge i metadati scalari/stringa corti di un file GGUF (v2/v3). Gli array (tokenizer) si saltano.
# Se il file e' troncato (lettura parziale) restituisce quello che ha trovato, con Complete = $false.
function Read-GgufMetadata([string]$Path) {
  $r = @{ Ok = $false; Complete = $false; Kv = @{} }
  $fs = $null
  try {
    $fs = [System.IO.File]::OpenRead($Path)
    $br = New-Object System.IO.BinaryReader($fs)
    if ($fs.Length -lt 24) { return $r }
    if ($br.ReadUInt32() -ne 0x46554747) { return $r }   # "GGUF"
    $ver = $br.ReadUInt32()
    if ($ver -lt 2 -or $ver -gt 3) { return $r }
    [void]$br.ReadUInt64()                                  # numero di tensori
    $kvCount = $br.ReadUInt64()
    if ($kvCount -gt 100000) { return $r }
    $kv = $r.Kv
    for ($i = [uint64]0; $i -lt $kvCount; $i++) {
      $klen = $br.ReadUInt64()
      if ($klen -gt 1024) { throw "chiave troppo lunga" }
      $key = [System.Text.Encoding]::UTF8.GetString($br.ReadBytes([int]$klen))
      $type = $br.ReadUInt32()
      switch ($type) {
        0  { $kv[$key] = [int64]$br.ReadByte() }
        1  { $kv[$key] = [int64]$br.ReadSByte() }
        2  { $kv[$key] = [int64]$br.ReadUInt16() }
        3  { $kv[$key] = [int64]$br.ReadInt16() }
        4  { $kv[$key] = [int64]$br.ReadUInt32() }
        5  { $kv[$key] = [int64]$br.ReadInt32() }
        6  { $kv[$key] = [double]$br.ReadSingle() }
        7  { $kv[$key] = ($br.ReadByte() -ne 0) }
        10 { $kv[$key] = [int64]$br.ReadUInt64() }
        11 { $kv[$key] = [int64]$br.ReadInt64() }
        12 { $kv[$key] = [double]$br.ReadDouble() }
        8  {
          $slen = $br.ReadUInt64()
          if ($slen -le 1024) { $kv[$key] = [System.Text.Encoding]::UTF8.GetString($br.ReadBytes([int]$slen)) }
          else { [void]$fs.Seek([int64]$slen, [System.IO.SeekOrigin]::Current) }
        }
        9  { Skip-GgufValue $fs $br 9 }
        default { throw "tipo GGUF sconosciuto: $type" }
      }
      if ($fs.Position -gt $fs.Length) { throw "intestazione troncata" }
      if ($i -eq ($kvCount - 1)) { $r.Complete = $true }
    }
    if ($kvCount -eq 0) { $r.Complete = $true }
  } catch {
    $r.Complete = $false
  } finally {
    if ($fs) { $fs.Close() }
  }
  $r.Ok = $r.Kv.ContainsKey('general.architecture')
  return $r
}

# Scarica solo i primi byte del file (curl -r) e ne legge l'intestazione. Prima 16 MiB, poi 64 MiB.
function Get-RemoteGgufInfo([string]$Url) {
  $curlExe = Join-Path $env:SystemRoot "System32\curl.exe"
  if (-not (Test-Path -LiteralPath $curlExe)) { $curlExe = "curl.exe" }
  $best = $null
  foreach ($range in @('0-16777215', '0-67108863')) {
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("gguf-head-" + [guid]::NewGuid().ToString("N") + ".bin")
    try {
      & $curlExe -L -s --fail --connect-timeout 20 --max-time 600 -r $range -o $tmp $Url
      if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $tmp)) { return $best }
      $info = Read-GgufMetadata $tmp
      if ($info.Ok) { $best = $info }
      if ($info.Ok -and $info.Complete) { return $info }
    } finally {
      if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    }
  }
  return $best
}

# ============================================================================
# MODELLI HUGGING FACE GENERICI
# ============================================================================
# HTTP via curl.exe (gia' richiesto dal setup): niente problemi di TLS/proxy di .NET e stesso comportamento dei download.
function Get-CurlExe {
  $c = Join-Path $env:SystemRoot "System32\curl.exe"
  if (Test-Path -LiteralPath $c) { return $c }
  return "curl.exe"
}

# Scarica un testo. Restituisce @{ Code = <HTTP, 0 se la rete non risponde>; Body = <testo> }.
function Invoke-CurlText([string]$Url, [int]$TimeoutSec = 30) {
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("fs-http-" + [guid]::NewGuid().ToString("N") + ".txt")
  try {
    $out = & (Get-CurlExe) -L -s -A $HTTP_USER_AGENT --connect-timeout 15 --max-time $TimeoutSec -o $tmp -w "%{http_code}" $Url
    $code = 0
    [void][int]::TryParse((("" + $out).Trim()), [ref]$code)
    $body = ""
    if (Test-Path -LiteralPath $tmp) { $body = [System.IO.File]::ReadAllText($tmp, [System.Text.Encoding]::UTF8) }
    return @{ Code = $code; Body = $body }
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
}

# Scarica un file (segue i redirect). Errore se il server risponde con un codice >= 400 o la rete cade.
function Save-CurlFile([string]$Url, [string]$DestPath) {
  & (Get-CurlExe) -L -s --fail -A $HTTP_USER_AGENT --connect-timeout 20 --max-time 900 -o $DestPath $Url
  if ($LASTEXITCODE -ne 0) { throw "download fallito da $Url (curl exit $LASTEXITCODE)" }
}

function ConvertTo-HfUrlPath([string]$Path) {
  return ((($Path -split '/') | ForEach-Object { [System.Uri]::EscapeDataString($_) }) -join '/')
}

function Get-HfTree([string]$Repo, [string]$Rev) {
  $uri = "$HF_BASE/api/models/$Repo/tree/$([System.Uri]::EscapeDataString($Rev))?recursive=true"
  $r = Invoke-CurlText $uri 40
  if ($r.Code -eq 404) { throw "Modello non trovato su Hugging Face: $Repo (controlla utente/repo). Nessun file scaricato." }
  if ($r.Code -eq 401 -or $r.Code -eq 403) {
    # Hugging Face risponde 401 anche per i repo che non esistono: il messaggio copre i due casi.
    throw "Modello non trovato, privato o con accesso da accettare su huggingface.co: $Repo. Controlla utente/repo; se e' un modello ad accesso limitato, accettane le condizioni sul sito. Nessun file scaricato."
  }
  if ($r.Code -ne 200) { throw "Impossibile leggere l'elenco dei file di $Repo da Hugging Face (risposta HTTP $($r.Code)). Controlla la connessione." }
  try {
    $res = $r.Body | ConvertFrom-Json
  } catch {
    throw "Risposta di Hugging Face non leggibile per $Repo ($($_.Exception.Message))."
  }
  return ,@($res)
}

function Get-QuantToken([string]$Stem) {
  $ms = [regex]::Matches($Stem, '(?i)(?<![A-Za-z0-9])((?:UD-)?(?:IQ\d+(?:_[A-Z0-9]+)*|Q\d+(?:_[A-Z0-9]+)*|BF16|F16|F32))(?![A-Za-z0-9])')
  if ($ms.Count -gt 0) { return $ms[$ms.Count - 1].Groups[1].Value }
  return $Stem
}

# Raggruppa i .gguf del repo in varianti (stessa cartella + stesso nome senza -0000k-of-0000N).
function Get-HfVariants($Tree) {
  $items = @()
  foreach ($e in $Tree) {
    if ($e.type -ne 'file') { continue }
    $path = [string]$e.path
    if ($path -notmatch '(?i)\.gguf$') { continue }
    $leaf = ($path -split '/')[-1]
    if ($leaf -match '(?i)mmproj|imatrix' -or $leaf -match '(?i)^mtp-') { continue }
    $size = [int64]0
    if ($e.size) { $size = [int64]$e.size }
    $sha = ""
    if ($e.lfs) {
      if ($e.lfs.size) { $size = [int64]$e.lfs.size }
      if ($e.lfs.oid) { $sha = ([string]$e.lfs.oid).ToLowerInvariant() }
    }
    if ($leaf -match '(?i)lora' -and $size -lt 1GB) { continue }   # adattatori LoRA: non sono modelli
    $dir = ""
    if ($path.Contains('/')) { $dir = $path.Substring(0, $path.LastIndexOf('/')) }
    $stem = $leaf -replace '(?i)\.gguf$', ''
    $part = 0
    $of = 1
    $pm = [regex]::Match($stem, '-(\d{5})-of-(\d{5})')
    if ($pm.Success) {
      $part = [int]$pm.Groups[1].Value
      $of = [int]$pm.Groups[2].Value
      $stem = $stem.Remove($pm.Index, $pm.Length)
    }
    $items += [pscustomobject]@{ Path = $path; Leaf = $leaf; Dir = $dir; Stem = $stem; Part = $part; Of = $of; Size = $size; Sha256 = $sha }
  }

  $groups = @($items | Group-Object -Property { "$($_.Dir)|$($_.Stem)" })
  $perDir = @{}
  foreach ($g in $groups) {
    $d = $g.Group[0].Dir
    if (-not $perDir.ContainsKey($d)) { $perDir[$d] = 0 }
    $perDir[$d] = $perDir[$d] + 1
  }

  $variants = @()
  foreach ($g in $groups) {
    $files = @($g.Group | Sort-Object -Property Part, Path)
    $of = [int]($files | Measure-Object -Property Of -Maximum).Maximum
    $part1 = $files | Where-Object { $_.Part -le 1 } | Select-Object -First 1
    $distinctParts = @($files | ForEach-Object { $_.Part } | Where-Object { $_ -gt 0 } | Select-Object -Unique).Count
    $status = 'incomplete'
    if ($part1) {
      if ($of -le 1) { $status = 'complete' }
      elseif ($distinctParts -eq $of) { $status = 'complete' }
      elseif ($of -eq 2 -and $distinctParts -eq 1 -and $part1.Part -eq 1) { $status = 'partial' }   # parte 2 fuori repo: puo' essere l'Engram
    }
    $dir = $files[0].Dir
    $label = Get-QuantToken $files[0].Stem
    if ($dir -and $perDir[$dir] -eq 1) { $label = ($dir -split '/')[-1] }
    $total = [int64]0
    foreach ($f in $files) { $total += $f.Size }
    $p1size = [int64]0
    if ($part1) { $p1size = $part1.Size }
    $variants += [pscustomobject]@{
      Key = "$dir|$($files[0].Stem)"; Label = $label; Dir = $dir; Files = $files; Of = $of
      Status = $status; Total = $total; Part1 = $part1; Part1Size = $p1size
    }
  }
  return @($variants | Sort-Object -Property Part1Size)
}

function Write-VariantList($Variants, $Suggested) {
  $i = 0
  foreach ($v in $Variants) {
    $i++
    $tag = ""
    if ($v.Status -eq 'partial') { $tag = "  (parte 2 non presente nel repo)" }
    elseif ($v.Status -eq 'incomplete') { $tag = "  (incompleto: non installabile)" }
    if ($Suggested -and $v.Key -eq $Suggested.Key) { $tag += "  [SUGGERITO]" }
    Write-Host ("   {0}) {1}  {2}  {3} file{4}" -f $i, $v.Label, (Format-GiB $v.Total), $v.Files.Count, $tag)
  }
}

function Read-VariantChoice($List, $Default) {
  while ($true) {
    $a = ("" + (Read-Host "  Numero (INVIO = suggerito)")).Trim()
    if (-not $a) { return $Default }
    $n = 0
    if ([int]::TryParse($a, [ref]$n) -and $n -ge 1 -and $n -le $List.Count) { return $List[$n - 1] }
    Write-Warn "Scrivi un numero da 1 a $($List.Count), oppure premi INVIO per il suggerito."
  }
}

# Variante piu grande la cui parte 1 entra nel budget VRAM + RAM - 6 GiB; se nessuna entra, la piu piccola.
function Get-SuggestedVariant($Selectable) {
  $budget = ($gpuVramMiB / 1024.0) + $ramGiB - 6
  $fit = @($Selectable | Where-Object { ($_.Part1Size / 1GB) -le $budget } | Sort-Object -Property Part1Size -Descending)
  if ($fit.Count -gt 0) { return $fit[0] }
  return (@($Selectable | Sort-Object -Property Part1Size))[0]
}

function Select-HfVariant($Variants, [string]$Quant, [string]$FilePath, [string]$Repo) {
  $variants = @($Variants)
  $canAsk = -not $Yes

  if ($FilePath) {
    foreach ($v in $variants) {
      foreach ($f in $v.Files) { if ($f.Path -ieq $FilePath) { return $v } }
    }
    throw "Il file '$FilePath' non e' nel repository $Repo (o e' escluso: mmproj, imatrix, mtp-*). Nessun file scaricato."
  }

  $selectable = @($variants | Where-Object { $_.Status -ne 'incomplete' })

  if ($Quant) {
    $exact = @($variants | Where-Object { $_.Label -ieq $Quant })
    if ($exact.Count -eq 1) { return $exact[0] }
    $cand = @($variants | Where-Object {
      $_.Label.IndexOf($Quant, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
      ($_.Part1 -and $_.Part1.Path.IndexOf($Quant, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
    })
    if ($cand.Count -eq 1) { return $cand[0] }
    if (-not $canAsk) {
      if ($cand.Count -eq 0) {
        throw ("Nessuna variante di $Repo corrisponde a '$Quant'. Varianti disponibili: " + (($variants | ForEach-Object { $_.Label }) -join ", ") + ". Nessun file scaricato.")
      }
      throw ("'$Quant' e' ambiguo in ${Repo}: corrisponde a " + (($cand | ForEach-Object { $_.Label }) -join ", ") + ". Scrivi il nome completo (utente/repo:QUANT). Nessun file scaricato.")
    }
    if ($cand.Count -eq 0) {
      Write-Warn "Nessuna variante corrisponde a '$Quant'. Scegli tra quelle disponibili:"
      $list = $variants
    } else {
      Write-Warn "'$Quant' corrisponde a piu varianti. Scegli:"
      $list = $cand
    }
    Write-VariantList $list $null
    $pick = Read-VariantChoice $list $null
    if (-not $pick) { throw "Nessuna variante scelta." }
    return $pick
  }

  if ($selectable.Count -eq 0) {
    throw "Tutte le varianti .gguf di $Repo sono incomplete (mancano parti nel repository). Nessun file scaricato."
  }
  $sug = Get-SuggestedVariant $selectable
  if ($variants.Count -eq 1) { return $variants[0] }
  Write-Host ""
  Write-Host "  Varianti disponibili in ${Repo} (budget memoria stimato: $([math]::Round(($gpuVramMiB / 1024.0) + $ramGiB - 6, 1)) GiB):" -ForegroundColor White
  Write-VariantList $variants $sug
  if (-not $canAsk) {
    Write-Info "Con -Yes scelgo la variante suggerita: $($sug.Label)."
    return $sug
  }
  return (Read-VariantChoice $variants $sug)
}

function Resolve-HfModel($Spec) {
  $repo = $Spec.Repo
  $rev = if ($Spec.Rev) { $Spec.Rev } else { 'main' }
  $repoName = ($repo -split '/')[1]
  Write-Info "Leggo l'elenco dei file di $repo su Hugging Face..."
  $tree = Get-HfTree $repo $rev
  $variants = @(Get-HfVariants $tree)
  if ($variants.Count -eq 0) {
    throw "Nessun file .gguf utilizzabile in $repo (mmproj, imatrix e mtp-* sono esclusi). Nessun file scaricato."
  }
  $v = Select-HfVariant $variants $Spec.Quant $Spec.FilePath $repo
  if ($v.Status -eq 'incomplete') {
    throw "La variante '$($v.Label)' di $repo e' incompleta: nel repository mancano delle parti. Nessun file scaricato."
  }
  Write-Info "Variante: $($v.Label) ($(Format-GiB $v.Total), $($v.Files.Count) file)"

  $revUrl = [System.Uri]::EscapeDataString($rev)
  $url1 = "$HF_BASE/$repo/resolve/$revUrl/$(ConvertTo-HfUrlPath $v.Part1.Path)"
  Write-Info "Leggo l'intestazione GGUF (pochi MiB) per capire architettura e contesto..."
  $info = Get-RemoteGgufInfo $url1

  $arch = ""; $mtp = $false; $ctxLen = [int64]0; $splitCount = [int64]0; $blocks = [int64]0; $experts = [int64]0
  $headerOk = ($info -and $info.Ok)
  if ($headerOk) {
    $kv = $info.Kv
    $arch = [string]$kv['general.architecture']
    if ($kv.ContainsKey("$arch.context_length")) { $ctxLen = [int64]$kv["$arch.context_length"] }
    if ($kv.ContainsKey("$arch.nextn_predict_layers")) { $mtp = ([int64]$kv["$arch.nextn_predict_layers"] -gt 0) }
    if ($kv.ContainsKey("$arch.block_count")) { $blocks = [int64]$kv["$arch.block_count"] }
    if ($kv.ContainsKey("$arch.expert_count")) { $experts = [int64]$kv["$arch.expert_count"] }
    if ($kv.ContainsKey('split.count')) { $splitCount = [int64]$kv['split.count'] }
    Write-Info "Intestazione: architettura $arch | contesto massimo $ctxLen | MTP $(if ($mtp) { 'si' } else { 'no' }) | parti dichiarate $splitCount"
    if ($arch -ne 'qwen4exp') {
      Write-Warn "cuckCoDe e' tarato su Qwen4: con questo modello funziona ma non e' verificato."
    }
  } else {
    Write-Warn "Intestazione GGUF non leggibile: assumo senza MTP e parti dedotte dai nomi dei file."
  }
  if ($ctxLen -le 0) {
    $ctxLen = [int64]32768
    Write-Warn "Contesto massimo del modello sconosciuto: uso 32768."
  }

  $present = $v.Files.Count
  $needed = [math]::Max([int]$splitCount, [int]$v.Of)
  $extraShard = $false
  if ($needed -gt $present) {
    $isQwen4 = ($headerOk -and $arch -eq 'qwen4exp' -and $blocks -eq 41 -and $experts -eq 256)
    if ($isQwen4 -and $needed -eq 2 -and $present -eq 1) {
      $extraShard = $true
      Write-Info "Il repo contiene solo la parte 1 di ${needed}: aggiungo la seconda parte (Engram IQ4_NL di unsloth)."
    } else {
      throw "Il modello e' diviso in $needed parti ma nel repository ne sono presenti $present, e non e' un Qwen4-35B-A3B noto: non posso completarlo. Nessun file scaricato."
    }
  }

  $labelDir = $v.Label -replace '[^\w.\-]', '_'
  $destDir = "models\hf\$($repo -replace '/', '__')\$labelDir"
  $files = @()
  $first = $true
  $hfRoot = [System.IO.Path]::GetFullPath((Join-Path $InstallDir "models\hf")).TrimEnd('\') + '\'
  foreach ($f in $v.Files) {
    $role = if ($first) { 'model' } else { 'part' }
    # Il nome arriva dal repository: niente separatori, ':' o '..', e il percorso finale deve restare sotto models\hf.
    if ($f.Leaf -match '[\\/:*?"<>|]' -or $f.Leaf -match '^\.+$' -or -not $f.Leaf) {
      throw "Nome di file non valido nel repository ($($f.Leaf)): non lo scarico. Nessun file scaricato."
    }
    $fullDest = [System.IO.Path]::GetFullPath((Join-Path $InstallDir "$destDir\$($f.Leaf)"))
    if (-not $fullDest.StartsWith($hfRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "Percorso di destinazione fuori da models\hf ($fullDest): non lo scarico. Nessun file scaricato."
    }
    $files += @{ Url = "$HF_BASE/$repo/resolve/$revUrl/$(ConvertTo-HfUrlPath $f.Path)"; Rel = "$destDir\$($f.Leaf)"; Size = [int64]$f.Size; Sha256 = $f.Sha256; Role = $role }
    $first = $false
  }
  $shards = @()
  if ($extraShard) {
    $files += @{ Url = $ENGRAM.Url; Rel = $ENGRAM.Rel; Size = [int64]$ENGRAM.Size; Sha256 = $ENGRAM.Sha256; Role = 'shard' }
    $shards += $ENGRAM.Rel
  }
  $alias = ("$repoName-$($v.Label)").ToLowerInvariant() -replace '[^a-z0-9._-]', '-'
  return @{
    Id = "${repo}:$($v.Label)"; Name = "$repoName $($v.Label)"; Alias = $alias; Repo = $repo
    Source = "$HF_BASE/$repo"; Arch = $(if ($arch) { $arch } else { 'unknown' }); Mtp = $mtp; ContextLength = $ctxLen
    Files = $files; ModelRel = $files[0].Rel; ShardRels = $shards; LegacyQuant = ''
  }
}

# Sceglie il modello: testo (-Model/-Quant) oppure domanda interattiva. Non lancia eccezioni per un errore di battitura.
function Resolve-ModelChoice([string]$Text, [string]$DefaultId, [string]$RecommendedId, [string]$InstalledId, $InstalledManifest) {
  $t = $Text
  $canAsk = -not $Yes
  $menuShown = $false
  while ($true) {
    if (-not $t) {
      if (-not $canAsk) {
        $t = $DefaultId
      } else {
        if (-not $menuShown) { Show-ModelMenu $RecommendedId $InstalledId; $menuShown = $true }
        $t = ("" + (Read-Host "  Scelta (INVIO = $DefaultId)")).Trim()
        if (-not $t) { $t = $DefaultId }
      }
    }
    $spec = ConvertFrom-ModelText $t
    if (-not $spec -and $InstalledManifest -and $t -eq $InstalledId -and $InstalledManifest.id -eq $InstalledId) {
      # Id di un modello installato che il parser non sa piu ricostruire (es. etichetta con spazi): ripara dal manifest.
      Write-Info "Uso il modello gia installato descritto in models\installed-model.json."
      return (New-PlanFromManifest $InstalledManifest)
    }
    if (-not $spec) {
      $msg = "Non riconosco '$t'. Scrivi un numero dell'elenco, un id (es. qwen4-iq3), utente/repo, utente/repo:QUANT oppure il link di Hugging Face."
      if (-not $canAsk) { throw $msg }
      Write-Warn $msg
      $t = ""
      continue
    }
    $p = $null
    try {
      if ($spec.Kind -eq 'catalog') { $p = New-ModelPlan $spec.Entry } else { $p = Resolve-HfModel $spec }
    } catch {
      $err = $_.Exception.Message
      if ($InstalledManifest -and $t -eq $InstalledId -and $InstalledManifest.id -eq $InstalledId) {
        Write-Warn "$err"
        Write-Warn "Uso il modello gia installato descritto in models\installed-model.json."
        return (New-PlanFromManifest $InstalledManifest)
      }
      if (-not $canAsk) { throw }
      Write-Warn $err
      $t = ""
    }
    if ($p) {
      if (Confirm-ModelFit $p $InstalledId $canAsk) { return $p }
      $t = ""
      $menuShown = $false
    }
  }
}

# ============================================================================
# VERIFICA SHA256 CON CACHE (models\.verified.json) E DOWNLOAD DEI FILE DEL MODELLO
# ============================================================================
$script:VerifiedCache = @{}
$script:FileResults = @{}

function Get-VerifiedCachePath { return (Join-Path (Join-Path $InstallDir "models") ".verified.json") }

function Initialize-VerifiedCache {
  $script:VerifiedCache = @{}
  $p = Get-VerifiedCachePath
  if (-not (Test-Path -LiteralPath $p)) { return }
  try {
    $o = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($prop in $o.PSObject.Properties) {
      $stamp = $prop.Value.lastWriteUtc
      if ($stamp -is [datetime]) { $stamp = $stamp.ToUniversalTime().ToString('o') }
      $script:VerifiedCache[$prop.Name] = @{ size = [int64]$prop.Value.size; lastWriteUtc = [string]$stamp; sha256 = [string]$prop.Value.sha256 }
    }
  } catch {
    Write-Warn "models\.verified.json non leggibile: lo ricreo."
    $script:VerifiedCache = @{}
  }
}

function Save-VerifiedCache {
  if ($DryRun) { return }
  Write-Utf8NoBom (Get-VerifiedCachePath) ($script:VerifiedCache | ConvertTo-Json -Depth 4)
}

# Restituisce @{ Sha = ...; Cached = $true/$false }. Con la cache evita di rileggere file da decine di GiB.
function Get-CachedSha256([string]$Rel, [string]$Full, [switch]$NoCompute) {
  $item = Get-Item -LiteralPath $Full
  $stamp = $item.LastWriteTimeUtc.ToString('o')
  $key = $Rel.ToLowerInvariant()
  if ($script:VerifiedCache.ContainsKey($key)) {
    $c = $script:VerifiedCache[$key]
    if ([int64]$c.size -eq $item.Length -and $c.lastWriteUtc -eq $stamp) { return @{ Sha = [string]$c.sha256; Cached = $true } }
  }
  if ($NoCompute) { return $null }
  Write-Info "Calcolo SHA256 di $Rel ($(Format-GiB $item.Length)): puo richiedere un minuto..."
  $sha = (Get-FileHash -LiteralPath $Full -Algorithm SHA256).Hash.ToLowerInvariant()
  $script:VerifiedCache[$key] = @{ size = [int64]$item.Length; lastWriteUtc = $stamp; sha256 = $sha }
  Save-VerifiedCache
  return @{ Sha = $sha; Cached = $false }
}

# Scarica (se serve) e verifica un file del modello. Il risultato resta in $script:FileResults[<Rel>] = sha verificato ("" se non verificato).
# Hash errato: il file diventa <nome>.corrupt, si riscarica da zero UNA volta; se e' ancora errato ci si ferma.
function Install-ModelFile($F, [string]$Label) {
  $full = Join-Path $InstallDir $F.Rel
  $script:FileResults[$F.Rel] = ""
  if (-not $F.Url) {
    if (-not (Test-Path -LiteralPath $full) -or (Get-Item -LiteralPath $full).Length -ne $F.Size) {
      throw "Manca $($F.Rel) e non conosco l'indirizzo per scaricarlo (Hugging Face non raggiungibile). Riprova con la rete attiva."
    }
  } else {
    Invoke-ResumableDownload -Url $F.Url -DestPath $full -ExpectedBytes $F.Size -Label $Label -CheckGguf
  }
  $present = (Test-Path -LiteralPath $full) -and ((Get-Item -LiteralPath $full).Length -eq $F.Size)
  if (-not $present) { return }   # DryRun: non scaricato

  if ($SkipHash) { Write-Warn "Verifica SHA256 di $($F.Rel) saltata (-SkipHash)."; return }
  if (-not $F.Sha256) { Write-Warn "SHA256 ufficiale non disponibile per $($F.Rel): verifica saltata."; return }

  if ($DryRun) {
    $c = Get-CachedSha256 $F.Rel $full -NoCompute
    if ($c -and $c.Sha -eq $F.Sha256) { Write-Ok "$Label : SHA256 gia verificato in precedenza (cache)."; $script:FileResults[$F.Rel] = $c.Sha }
    elseif ($c) { Write-Warn "[DRY-RUN] $Label : la cache segna un SHA256 diverso dall'atteso: lo rinominerei in .corrupt e lo riscaricherei da zero." }
    else { Write-Info "[DRY-RUN] Verificherei lo SHA256 di $Label." }
    return
  }

  $c = Get-CachedSha256 $F.Rel $full
  if ($c.Sha -eq $F.Sha256) {
    if ($c.Cached) { Write-Ok "$Label : SHA256 gia verificato in precedenza (file invariato)." } else { Write-Ok "$Label : SHA256 verificato." }
    $script:FileResults[$F.Rel] = $c.Sha
    return
  }

  Write-Warn "SHA256 non corrispondente per ${Label}: atteso $($F.Sha256), ottenuto $($c.Sha)."
  $bad = "$full.corrupt"
  if (Test-Path -LiteralPath $bad) { Remove-Item -LiteralPath $bad -Force }
  Move-Item -LiteralPath $full -Destination $bad -Force
  Write-Warn "Il file e' stato rinominato in $(Split-Path -Leaf $bad). Lo scarico di nuovo da zero (un solo tentativo)."
  if (-not $F.Url) { throw "Non posso riscaricare $($F.Rel): indirizzo sconosciuto. Il file danneggiato e' in $bad." }
  Invoke-ResumableDownload -Url $F.Url -DestPath $full -ExpectedBytes $F.Size -Label $Label -CheckGguf
  $c2 = Get-CachedSha256 $F.Rel $full
  if ($c2.Sha -ne $F.Sha256) {
    Move-Item -LiteralPath $full -Destination $bad -Force
    throw "SHA256 ancora non corrispondente per $Label dopo un nuovo download (atteso $($F.Sha256), ottenuto $($c2.Sha)). Mi fermo: il file e' in $bad. Controlla disco e connessione, oppure usa -SkipHash a tuo rischio."
  }
  Write-Ok "$Label : SHA256 verificato dopo il nuovo download."
  $script:FileResults[$F.Rel] = $c2.Sha
}

# ============================================================================
# CARTELLE, PROCESSI E PORTE
# ============================================================================
function Test-IsOneDrivePath([string]$Path) {
  if (-not $Path) { return $false }
  $p = $Path.TrimEnd('\')
  if ($env:OneDrive) {
    $od = $env:OneDrive.TrimEnd('\')
    if ($od -and ($p.Equals($od, [System.StringComparison]::OrdinalIgnoreCase) -or $p.StartsWith($od + '\', [System.StringComparison]::OrdinalIgnoreCase))) { return $true }
  }
  return ($p -match '(?i)\\OneDrive([ \-][^\\]*)?(\\|$)')
}

function Test-InstallDirIsRepoRoot([string]$Dir) {
  return ((Test-Path -LiteralPath (Join-Path $Dir ".git")) -or (Test-Path -LiteralPath (Join-Path $Dir "FirstSetup\FirstSetup-QWEN4.bat")))
}

function Test-PathUnder([string]$Path, [string]$Folder) {
  if (-not $Path -or -not $Folder) { return $false }
  $p = $Path.Replace('/', '\')
  $f = $Folder.TrimEnd('\') + '\'
  return $p.StartsWith($f, [System.StringComparison]::OrdinalIgnoreCase)
}

function Get-ProcessesFromFolder([string]$Folder, [string]$Name) {
  $res = @()
  foreach ($p in @(Get-Process -Name $Name -ErrorAction SilentlyContinue)) {
    $path = $null
    try { $path = $p.Path } catch {}
    if ($path -and (Test-PathUnder $path $Folder)) { $res += $p }
  }
  return ,$res
}

# Chiude i processi indicati: interattivo = chiede all'utente (S = lo chiude il setup, N = resta acceso); -Yes = li ferma
# per Id. Restituisce $true se sono tutti chiusi, $false se l'utente ha scelto N o non si chiudono dopo 5 tentativi.
function Close-ServerProcesses($Procs, [string]$Why) {
  $procs = @($Procs | Where-Object { $_ })
  if ($procs.Count -eq 0) { return $true }
  $ids = (($procs | ForEach-Object { $_.Id }) -join ", ")
  if ($DryRun) {
    Write-Info "[DRY-RUN] Andrebbe chiuso llama-server (PID $ids): $Why"
    return $true
  }
  if ($Yes) {
    foreach ($p in $procs) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    foreach ($p in $procs) { Wait-Process -Id $p.Id -Timeout 20 -ErrorAction SilentlyContinue }
    $alive = @($procs | Where-Object { Get-Process -Id $_.Id -ErrorAction SilentlyContinue })
    if ($alive.Count -gt 0) {
      Write-Warn "Non riesco a chiudere llama-server (PID $ids): forse e' stato avviato come amministratore."
      return $false
    }
    Write-Warn "Ho chiuso llama-server (PID $ids): $Why"
    return $true
  }
  for ($round = 1; $round -le 5; $round++) {
    $ids = (($procs | ForEach-Object { $_.Id }) -join ", ")
    Write-Warn "llama-server e' in esecuzione (PID $ids) e va chiuso: $Why"
    $ans = ("" + (Read-Host "  Chiudi tu la finestra del server e premi INVIO, S = lo chiude il setup, N = lascialo acceso")).Trim()
    if ($ans -ieq 'N') {
      Write-Info "Lascio acceso llama-server (PID $ids)."
      return $false
    }
    if ($ans -ieq 'S') {
      foreach ($p in $procs) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    }
    Start-Sleep -Seconds 2
    $procs = @($procs | Where-Object { Get-Process -Id $_.Id -ErrorAction SilentlyContinue })
    if ($procs.Count -eq 0) {
      Write-Ok "llama-server chiuso."
      return $true
    }
  }
  Write-Warn "llama-server (PID $ids) e' ancora acceso dopo 5 tentativi: forse e' stato avviato come amministratore."
  return $false
}

function Test-PortListening([int]$Port) {
  if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
    $c = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
    return ($c.Count -gt 0)
  }
  try {
    $l = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
    $l.Start()
    $l.Stop()
    return $false
  } catch {
    return $true
  }
}

function Get-PortOwnerProcess([int]$Port) {
  if (-not (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue)) { return $null }
  $c = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($c.Count -eq 0) { return $null }
  # Solo un llama-server puo essere chiuso dal setup: qualunque altro programma sulla porta non viene mai toccato.
  $p = Get-Process -Id $c[0].OwningProcess -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq 'llama-server') { return $p }
  return $null
}

# Parte da 8080. Un server nostro (model_path sotto InstallDir) con lo stesso modello si riusa; con un altro modello va
# riavviato; una porta occupata da altro fa passare alla prima libera fino a 8099.
function Select-ServerPort([string]$ModelFullPath) {
  $res = @{ Port = 0; Reuse = $false; NeedsRestart = $false; Restart = $null }
  for ($p = $SERVER_PORT_FIRST; $p -le $SERVER_PORT_LAST; $p++) {
    if (-not (Test-PortListening $p)) { $res.Port = $p; return $res }
    if (-not (Test-ServerHealth $p)) { continue }
    $mp = ""
    try {
      $props = Invoke-RestMethod -Uri "http://127.0.0.1:$p/props" -TimeoutSec 4 -ErrorAction Stop
      $mp = ("" + $props.model_path).Replace('/', '\')
    } catch {}
    if (-not (Test-PathUnder $mp $InstallDir)) { continue }
    $res.Port = $p
    if ($mp -ieq $ModelFullPath) {
      $res.Reuse = $true
    } else {
      $res.NeedsRestart = $true
      $res.Restart = Get-PortOwnerProcess $p
    }
    return $res
  }
  throw "Nessuna porta libera tra $SERVER_PORT_FIRST e ${SERVER_PORT_LAST}: chiudi qualche programma e rilancia il setup."
}

# ============================================================================
# ALTRI AIUTI: llama.cpp, manifest, release GitHub
# ============================================================================
function Get-LlamaBuildNumber([string]$ExePath) {
  $ErrorActionPreference = "Continue"
  try {
    $out = ((& $ExePath --version 2>&1 | ForEach-Object { "$_" }) -join " ")
    if ($out -match 'build (\d+)') { return [int]$Matches[1] }
  } catch {}
  return 0
}

function Read-InstalledManifest {
  $p = Join-Path (Join-Path $InstallDir "models") "installed-model.json"
  if (-not (Test-Path -LiteralPath $p)) { return $null }
  try {
    $m = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    Write-Warn "models\installed-model.json non e' un JSON valido: lo ignoro e lo riscrivo a fine setup."
    return $null
  }
  if (-not $m -or -not $m.id -or -not $m.model -or -not $m.files) {
    Write-Warn "models\installed-model.json e' incompleto: lo ignoro e lo riscrivo a fine setup."
    return $null
  }
  return $m
}

function Get-FolderBytes([string]$Folder) {
  $sum = [int64]0
  foreach ($f in @(Get-ChildItem -LiteralPath $Folder -Recurse -File -Force -ErrorAction SilentlyContinue)) { $sum += $f.Length }
  return $sum
}

function Get-ReleaseSums {
  $r = Invoke-CurlText "$RELEASE_BASE_URL/SHA256SUMS.txt" 30
  if ($r.Code -eq 200) { return $r.Body }
  return $null
}

function Get-ExpectedSha([string]$Sums, [string]$FileName) {
  if (-not $Sums) { return $null }
  foreach ($line in ($Sums -split "`r?`n")) {
    $m = [regex]::Match($line, ('(?i)^\s*([0-9a-f]{64})\s+\*?' + [regex]::Escape($FileName) + '\s*$'))
    if ($m.Success) { return $m.Groups[1].Value.ToLowerInvariant() }
  }
  return $null
}

function Get-LatestCuckVersion {
  $r = Invoke-CurlText $RELEASE_API_URL 20
  if ($r.Code -ne 200) { return $null }
  try {
    $tag = ([string]($r.Body | ConvertFrom-Json).tag_name).Trim()
    if ($tag) { return $tag.TrimStart('v', 'V') }
  } catch {}
  return $null
}

# ============================================================================
# 0. BANNER E CONTROLLI DI SISTEMA
# ============================================================================
Clear-Host
Write-Host ""
Write-Host "  ==============================================================" -ForegroundColor DarkGreen
Write-Host '                             _       ____           ____' -ForegroundColor Green
Write-Host '        ___   _   _    ___  | | __  / ___|   ___   |  _ \    ___' -ForegroundColor Green
Write-Host '       / __| | | | |  / __| | |/ / | |      / _ \  | | | |  / _ \' -ForegroundColor Green
Write-Host '      | (__  | |_| | | (__  |   <  | |___  | (_) | | |_| | |  __/' -ForegroundColor Green
Write-Host '       \___|  \__,_|  \___| |_|\_\  \____|  \___/  |____/   \___|' -ForegroundColor Green
Write-Host ""
Write-Host "      assistente di coding locale  |  setup $SETUP_VERSION  |  Qwen4-35B-A3B" -ForegroundColor Green
Write-Host "  ==============================================================" -ForegroundColor DarkGreen
Write-Host "  Prepara da zero un PC Windows con:" -ForegroundColor White
Write-Host "   1. Prerequisiti Windows (VC++ x64)" -ForegroundColor Gray
Write-Host "   2. Motore llama.cpp $LLAMA_BUILD (CUDA 12.4 / Vulkan / CPU auto)" -ForegroundColor Gray
Write-Host "   3. Modello Qwen4-35B-A3B a tua scelta (catalogo o Hugging Face) + embedding vault (0.60 GiB)" -ForegroundColor Gray
Write-Host "   4. Tutti gli script e configurazioni per cuckCoDe.exe" -ForegroundColor Gray
Write-Host "   5. Avvio immediato del server AI + apertura di cuckCoDe.exe" -ForegroundColor Gray
Write-Host "  ==============================================================" -ForegroundColor DarkGreen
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

# Una cartella sincronizzata da OneDrive non e' un buon posto per ~30 GB di modelli.
if (Test-IsOneDrivePath $InstallDir) {
  Write-Warn "La cartella di installazione e' dentro OneDrive: $InstallDir"
  Write-Warn "Tenere ~30 GB di modelli in una cartella sincronizzata rallenta il PC e riempie il cloud."
  if (-not $Yes) {
    $altDir = "C:\QWEN4"
    Write-Host "  Proposta: usare $altDir (fuori da OneDrive)." -ForegroundColor White
    $ans = ("" + (Read-Host "  INVIO = usa $altDir | K = tieni questa cartella | oppure scrivi un altro percorso")).Trim().Trim('"')
    if (-not $ans) {
      $InstallDir = $altDir
    } elseif ($ans -ieq 'K') {
      Write-Info "Resto in $InstallDir."
    } else {
      $InstallDir = [System.IO.Path]::GetFullPath($ans).TrimEnd("\")
    }
    Write-Info "Cartella di installazione: $InstallDir"
  }
}

$LlamaDir   = Join-Path $InstallDir "llama.cpp"
$ModelsRoot = Join-Path $InstallDir "models"
$EmbedDir   = Join-Path $InstallDir $EMBED_SUBDIR
$EmbedPath  = Join-Path $EmbedDir $EMBED_FILE_NAME
$WorkDir    = Join-Path $InstallDir "workspace"
$TmpDir     = Join-Path $InstallDir "_tmp"
$LockFile   = Join-Path $TmpDir "setup.lock"

# Un solo setup alla volta sulla stessa cartella: _tmp\setup.lock contiene il PID.
function Enter-SetupLock {
  if (Test-Path -LiteralPath $LockFile) {
    $oldPid = 0
    try { $oldPid = [int](("" + (Get-Content -LiteralPath $LockFile -ErrorAction Stop | Select-Object -First 1)).Trim()) } catch {}
    if ($oldPid -gt 0 -and $oldPid -ne $PID) {
      $other = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
      if ($other -and $other.ProcessName -match 'powershell|pwsh') {
        throw "Setup gia in esecuzione (PID $oldPid) su questa cartella. Aspetta che finisca; se non c'e' nessun'altra finestra aperta, cancella $LockFile."
      }
    }
  }
  if ($DryRun) { return }
  if (-not (Test-Path -LiteralPath $TmpDir)) { New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null }
  [System.IO.File]::WriteAllText($LockFile, "$PID", (New-Object System.Text.UTF8Encoding($false)))
  $script:LockOwned = $true
}

function Exit-SetupLock {
  if (-not $script:LockOwned) { return }
  Remove-Item -LiteralPath $LockFile -Force -ErrorAction SilentlyContinue
  if ((Test-Path -LiteralPath $TmpDir) -and ((Get-ChildItem -LiteralPath $TmpDir -Force | Measure-Object).Count -eq 0)) {
    Remove-Item -LiteralPath $TmpDir -Force -ErrorAction SilentlyContinue
  }
  $script:LockOwned = $false
}

$script:LockOwned = $false
$script:Summary = @()
function Add-SummaryLine([string]$Name, [string]$Text) { $script:Summary += ("{0,-14} {1}" -f $Name, $Text) }

Enter-SetupLock
try {

# ============================================================================
# SCELTA DEL MODELLO
# ============================================================================
$installedManifest = Read-InstalledManifest
$installedId   = if ($installedManifest) { [string]$installedManifest.id } else { "" }
# Installazione fatta prima del manifest (models\GSQ-RCO-IQ3_XXS o IQ2_S): conta come gia installata, cosi un rerun
# (o -Yes) la ripara invece di scaricare un altro modello. IQ3_XXS prima, come fa cuckCoDe con modelQuant "auto".
if (-not $installedId) {
  foreach ($legacyId in @('qwen4-iq3', 'qwen4-iq2')) {
    $legacyEntry = $CATALOG | Where-Object { $_.Id -eq $legacyId } | Select-Object -First 1
    if ($legacyEntry -and (Test-Path -LiteralPath (Join-Path $InstallDir $legacyEntry.Files[0].Rel))) {
      $installedId = $legacyId
      break
    }
  }
}
$recommendedId = Get-RecommendedModelId
$defaultId     = if ($installedId) { $installedId } else { $recommendedId }
$modelText     = if ($Model -and $Model.Trim()) { $Model.Trim() } elseif ($Quant) { $Quant } else { "" }

Write-Host ""
Write-Host "  Scelta del modello" -ForegroundColor White
Write-Info ("Memoria per il modello: circa {0:N0} GB (RAM {1} GB + VRAM {2:N0} GB, tolti Windows, cuckCoDe e desktop)." -f (Get-UsableMemoryGiB), $ramGiB, ([double]$gpuVramMiB / 1024))
Write-Info "Consigliato per questo PC: $recommendedId (il piu grande che ci sta e resta veloce)"
if ($installedId) { Write-Info "Gia installato: $installedId (senza -Model il setup lo ripara, non cambia modello)." }

$plan = Resolve-ModelChoice $modelText $defaultId $recommendedId $installedId $installedManifest
$ModelFull = Join-Path $InstallDir $plan.ModelRel
$recCtx = [int][math]::Min([int64]$ctxSize, [int64]$plan.ContextLength)

Write-Host ""
Write-Host "  Modello scelto: $($plan.Name)" -ForegroundColor Green
Write-Info "Id: $($plan.Id) | alias: $($plan.Alias) | architettura: $($plan.Arch) | MTP: $(if ($plan.Mtp) { 'si' } else { 'no' }) | contesto max: $($plan.ContextLength)"
foreach ($pf in $plan.Files) {
  Write-Info ("{0,-8} {1}  ({2})" -f $pf.Role, $pf.Rel, (Format-GiB $pf.Size))
}
Write-Info "Contesto consigliato: $recCtx token | Thread: $threads"
Write-Info "Totale modello: $(Format-GiB (Get-PlanBytes $plan))"

# ============================================================================
# CONTROLLO SPAZIO LIBERO SU DISCO
# ============================================================================
$driveRoot = [System.IO.Path]::GetPathRoot($InstallDir)
$driveLetter = $driveRoot.Substring(0, 1)
$psDrive = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue
if ($psDrive) {
  $neededBytes = [int64]1610612736 # 1.5 GiB di margine per estrazione e llama.cpp
  if (-not $SkipDownloads) {
    $wanted = @($plan.Files)
    if (-not $SkipEmbed) {
      $wanted += @{ Rel = (Join-Path $EMBED_SUBDIR $EMBED_FILE_NAME); Size = $EMBED_SIZE_BYTES }
    }
    foreach ($wf in $wanted) {
      $wp = Join-Path $InstallDir $wf.Rel
      $cur = if (Test-Path -LiteralPath $wp) { (Get-Item -LiteralPath $wp).Length } else { 0 }
      if ($cur -lt $wf.Size) { $neededBytes += ([int64]$wf.Size - $cur) }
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
  foreach ($d in @($InstallDir, $ModelsRoot, $WorkDir, $TmpDir)) {
    if (-not (Test-Path -LiteralPath $d)) {
      New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
  }
}
Initialize-VerifiedCache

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
# STEP 2/6 - MOTORE LLAMA.CPP: SE C'E' GIA SI CONTROLLA, ALTRIMENTI SI INSTALLA PULITO
# ============================================================================
Write-Step "2/6 - Motore AI llama.cpp $LLAMA_BUILD ($($gpuBackend.ToUpper()))"

$serverExe = Join-Path $LlamaDir "llama-server.exe"
$requiredDlls = @()
if ($gpuBackend -eq "cuda") { $requiredDlls = @("ggml-cuda.dll", "cudart64_12.dll") }
elseif ($gpuBackend -eq "vulkan") { $requiredDlls = @("ggml-vulkan.dll") }

# Stato: missing (cartella vuota o assente) | ok | mismatch (versione diversa, DLL mancanti, exe non leggibile)
$llamaStatus = "missing"
$llamaReason = ""
$llamaBuild  = 0
if (Test-Path -LiteralPath $LlamaDir) {
  $llamaItems = @(Get-ChildItem -LiteralPath $LlamaDir -Force -ErrorAction SilentlyContinue)
  if ($llamaItems.Count -gt 0) {
    if (-not (Test-Path -LiteralPath $serverExe)) {
      $llamaStatus = "mismatch"
      $llamaReason = "la cartella contiene file ma manca llama-server.exe"
    } else {
      $llamaBuild = Get-LlamaBuildNumber $serverExe
      $missingDlls = @($requiredDlls | Where-Object { -not (Test-Path -LiteralPath (Join-Path $LlamaDir $_)) })
      if ($llamaBuild -eq 0) {
        $llamaStatus = "mismatch"
        $llamaReason = "non riesco a leggere la versione di llama-server.exe (--version)"
      } elseif ($llamaBuild -ne $LLAMA_BUILD_NUM) {
        $llamaStatus = "mismatch"
        $llamaReason = if ($llamaBuild -gt $LLAMA_BUILD_NUM) { "build $llamaBuild, piu recente della $LLAMA_BUILD_NUM ma non verificata con cuckCoDe" } else { "build $llamaBuild invece di $LLAMA_BUILD_NUM" }
      } elseif ($missingDlls.Count -gt 0) {
        $llamaStatus = "mismatch"
        $llamaReason = "mancano le librerie del backend $($gpuBackend.ToUpper()): $($missingDlls -join ', ')"
      } else {
        $llamaStatus = "ok"
      }
    }
  }
}

$llamaAction = ""
if ($llamaStatus -eq "ok") {
  Write-Ok "llama.cpp build $llamaBuild gia presente e corretto in $LlamaDir."
  $llamaAction = "mantenuto (build $llamaBuild)"
} elseif ($SkipDownloads) {
  if ($llamaStatus -eq "mismatch") { Write-Warn "llama.cpp in $LlamaDir non e' utilizzabile ($llamaReason), ma i download sono saltati (-SkipDownloads): non lo tocco." }
  Write-Info "Download saltati (-SkipDownloads)."
  $llamaAction = "saltato (-SkipDownloads)"
} elseif ($llamaStatus -eq "mismatch" -and -not $Yes -and -not $DryRun -and
          ((("" + (Read-Host "  llama.cpp in $LlamaDir`: $llamaReason. Lo sposto in un backup e installo la build $LLAMA_BUILD_NUM verificata? (INVIO = si, N = tienilo)")).Trim()) -ieq 'N')) {
  Write-Warn "Tengo llama.cpp com'e' ($llamaReason): il server potrebbe non partire o comportarsi diversamente."
  $llamaAction = "mantenuto su tua richiesta ($llamaReason)"
} else {
  $llamaTs = Get-Date -Format "yyyyMMdd-HHmmss"
  if ($llamaStatus -eq "mismatch") {
    Write-Warn "llama.cpp gia presente ma non utilizzabile: $llamaReason."
    Write-Info "Non mescolo file di versioni diverse: sposto la cartella e installo una copia pulita."
    if (-not (Close-ServerProcesses (Get-ProcessesFromFolder $LlamaDir "llama-server") "sto per sostituire il motore llama.cpp in $LlamaDir")) {
      throw "llama-server usa ancora ${LlamaDir}: chiudilo e rilancia il setup. Non ho modificato nulla."
    }
    $llamaBak = "llama.cpp.bak-$llamaTs"
    if ($DryRun) {
      Write-Info "[DRY-RUN] Rinominerei $LlamaDir in $llamaBak e installerei llama.cpp $LLAMA_BUILD in una cartella vuota."
    } else {
      try {
        Rename-Item -LiteralPath $LlamaDir -NewName $llamaBak -ErrorAction Stop
      } catch {
        throw "Non riesco a rinominare $LlamaDir (un programma usa i suoi file?): $($_.Exception.Message)"
      }
      Write-Ok "Vecchia cartella conservata come $llamaBak."
    }
    $llamaAction = "sostituito ($llamaReason; vecchia cartella: $llamaBak)"
  } else {
    $llamaAction = "installato (build $LLAMA_BUILD_NUM)"
  }
  if (-not $DryRun -and -not (Test-Path -LiteralPath $LlamaDir)) {
    New-Item -ItemType Directory -Path $LlamaDir -Force | Out-Null
  }
  if (-not $DryRun -and -not (Test-Path -LiteralPath $TmpDir)) {
    New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null
  }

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

  if (-not $DryRun) {
    if (-not (Test-Path -LiteralPath $serverExe)) {
      throw "llama-server.exe non trovato in $LlamaDir dopo l'estrazione."
    }
    $newBuild = Get-LlamaBuildNumber $serverExe
    if ($newBuild -ne $LLAMA_BUILD_NUM) {
      throw "llama-server.exe installato non risponde come atteso (build letta: $newBuild, richiesta: $LLAMA_BUILD_NUM)."
    }
    Write-Ok "Verifica motore riuscita: build $newBuild."
  }
}
Add-SummaryLine "llama.cpp" $llamaAction

# ============================================================================
# STEP 3/6 - DOWNLOAD E VERIFICA DEL MODELLO SCELTO + EMBEDDING (riprende se interrotto)
# ============================================================================
Write-Step "3/6 - Modello $($plan.Name) + embedding vault (riprende se interrotto)"

function Get-PlanFileLabel($F) {
  $leaf = Split-Path -Leaf $F.Rel
  if ($F.Role -eq 'model') { return "Modello principale ($leaf)" }
  if ($F.Role -eq 'shard') { return "Parte aggiuntiva / Engram ($leaf)" }
  return "Parte del modello ($leaf)"
}

if ($SkipDownloads) {
  Write-Info "Download modelli saltati (-SkipDownloads)."
} else {
  foreach ($pf in $plan.Files) {
    Install-ModelFile $pf (Get-PlanFileLabel $pf)
  }

  if ($SkipEmbed) {
    Write-Info "Modello di embedding saltato (-SkipEmbed): la ricerca nel vault resta BM25."
  } else {
    if (-not $DryRun -and -not (Test-Path -LiteralPath $EmbedDir)) {
      New-Item -ItemType Directory -Path $EmbedDir -Force | Out-Null
    }
    $embedFile = @{ Url = $EMBED_URL; Rel = (Join-Path $EMBED_SUBDIR $EMBED_FILE_NAME); Size = $EMBED_SIZE_BYTES; Sha256 = $EMBED_SHA256; Role = 'embed' }
    Install-ModelFile $embedFile "Qwen3-Embedding-0.6B Q8_0 (ricerca ibrida nel vault)"
  }
}

# Tutti i file del modello presenti con la dimensione giusta? Serve per scrivere il manifest.
$modelFilesComplete = $true
foreach ($pf in $plan.Files) {
  $pp = Join-Path $InstallDir $pf.Rel
  if (-not (Test-Path -LiteralPath $pp) -or (Get-Item -LiteralPath $pp).Length -ne $pf.Size) { $modelFilesComplete = $false }
}
$partsText = "$($plan.Files.Count) file"
if ($modelFilesComplete) {
  Add-SummaryLine "Modello" "$($plan.Id): $partsText, tutti presenti ($(Format-GiB (Get-PlanBytes $plan)))"
} elseif ($DryRun) {
  Add-SummaryLine "Modello" "$($plan.Id): $partsText (DryRun: da scaricare)"
} else {
  Add-SummaryLine "Modello" "$($plan.Id): $partsText, INCOMPLETO (mancano file)"
}
if ($SkipEmbed) {
  Add-SummaryLine "Embedding" "saltato (-SkipEmbed)"
} elseif (Test-Path -LiteralPath $EmbedPath) {
  Add-SummaryLine "Embedding" "presente ($EMBED_FILE_NAME)"
} else {
  Add-SummaryLine "Embedding" "non presente"
}

# ============================================================================
# STEP 4/6 - PORTA, MANIFEST, FILE DI AVVIO E CONFIGURAZIONE PER cuckCoDe.exe
# ============================================================================
Write-Step "4/6 - Porta, manifest del modello, file di avvio e configurazione per cuckCoDe.exe"

# --- Porta del server: parte da 8080 ---------------------------------------------------------------
$portInfo = Select-ServerPort $ModelFull
$SERVER_PORT = $portInfo.Port
$serverToClose = @()
$serverReuse = $false
if ($portInfo.Reuse) {
  $serverReuse = $true
  Write-Ok "Porta ${SERVER_PORT}: c'e' gia il nostro server con questo modello: lo riuso."
  Add-SummaryLine "Porta" "$SERVER_PORT (server gia attivo, riusato)"
} elseif ($portInfo.NeedsRestart) {
  Write-Warn "Porta ${SERVER_PORT}: il nostro server gira con un altro modello e va riavviato con quello scelto."
  if ($portInfo.Restart) { $serverToClose = @($portInfo.Restart) }
  Add-SummaryLine "Porta" "$SERVER_PORT (server con altro modello: da riavviare)"
} elseif ($SERVER_PORT -ne $SERVER_PORT_FIRST) {
  Write-Warn "La porta $SERVER_PORT_FIRST e' occupata da un altro programma: uso la porta $SERVER_PORT."
  Add-SummaryLine "Porta" "$SERVER_PORT (la $SERVER_PORT_FIRST era occupata)"
} else {
  Write-Ok "Porta $SERVER_PORT libera."
  Add-SummaryLine "Porta" "$SERVER_PORT"
}

# --- Manifest models\installed-model.json ----------------------------------------------------------
$manifestFiles = @()
foreach ($pf in $plan.Files) {
  $pp = Join-Path $InstallDir $pf.Rel
  $sz = [int64]$pf.Size
  $sha = ""
  if (Test-Path -LiteralPath $pp) {
    $sz = [int64](Get-Item -LiteralPath $pp).Length
    if ($script:FileResults.ContainsKey($pf.Rel) -and $script:FileResults[$pf.Rel]) {
      $sha = [string]$script:FileResults[$pf.Rel]
    } else {
      $cc = Get-CachedSha256 $pf.Rel $pp -NoCompute
      if ($cc -and $cc.Sha -eq $pf.Sha256) { $sha = $cc.Sha }
    }
  }
  $manifestFiles += [ordered]@{ path = $pf.Rel; size = $sz; sha256 = $sha }
}
$manifest = [ordered]@{
  schema        = 1
  id            = $plan.Id
  name          = $plan.Name
  alias         = $plan.Alias
  source        = $plan.Source
  arch          = $plan.Arch
  model         = $plan.ModelRel
  shards        = [object[]]@($plan.ShardRels)
  mtp           = [bool]$plan.Mtp
  contextLength = [int64]$plan.ContextLength
  recommended   = [ordered]@{ ctxSize = $recCtx; threads = [int]$threads }
  files         = [object[]]@($manifestFiles)
  port          = [int]$SERVER_PORT
  installedAt   = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  setupVersion  = $SETUP_VERSION
}
$manifestJson = $manifest | ConvertTo-Json -Depth 6
$manifestPath = Join-Path $ModelsRoot "installed-model.json"
if ($DryRun) {
  Write-Info "[DRY-RUN] Scriverei $manifestPath con:"
  foreach ($ml in ($manifestJson -split "`r?`n")) { Write-Host "      $ml" -ForegroundColor DarkGray }
  Add-SummaryLine "Manifest" "[DRY-RUN] da scrivere: models\installed-model.json"
} elseif ($modelFilesComplete) {
  Write-Utf8NoBom $manifestPath $manifestJson
  Write-Ok "Manifest scritto: $manifestPath"
  Add-SummaryLine "Manifest" "scritto (models\installed-model.json)"
} else {
  Write-Warn "Manifest NON scritto: i file del modello non sono tutti presenti. Rilancia il setup senza -SkipDownloads."
  Add-SummaryLine "Manifest" "non scritto (modello incompleto)"
}

# --- Script di avvio -------------------------------------------------------------------------------
$startServerCmd = @"
@echo off
title QWEN4-35B-A3B Local Server (CUDA)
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
  start "QWEN4 Local Server" powershell.exe -NoProfile -ExecutionPolicy Bypass -NoExit -File "%ROOT%start-server.ps1" -Port $SERVER_PORT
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

$ssTarget = Join-Path $InstallDir "start-server.ps1"
$ssSource = ""      # file da copiare, se c'e'
$ssTempDl = ""      # file scaricato da cancellare alla fine
$ssAction = ""
$batRepoRoot = $null
if ((Split-Path -Leaf $batDir) -ieq "FirstSetup") { $batRepoRoot = Split-Path -Parent $batDir }

if (Test-InstallDirIsRepoRoot $InstallDir) {
  # La cartella e' il repository: start-server.ps1 e' quello tracciato, non si sovrascrive mai.
  $ssAction = "repository (usato cosi com'e')"
  if (Test-Path -LiteralPath $ssTarget) { Write-Ok "start-server.ps1 del repository in uso (non modificato)." }
  else { Write-Warn "start-server.ps1 non trovato nel repository: $ssTarget" }
} elseif ($batRepoRoot -and (Test-Path -LiteralPath (Join-Path $batRepoRoot "start-server.ps1"))) {
  $ssSource = Join-Path $batRepoRoot "start-server.ps1"
  $ssAction = "copiato dal repository"
} elseif ($SkipDownloads -or $DryRun) {
  $ssAction = "download saltato"
  Write-Info "[DRY-RUN/-SkipDownloads] Scaricherei start-server.ps1 da $RELEASE_BASE_URL e lo verificherei con SHA256SUMS.txt."
} else {
  Write-Info "Scarico start-server.ps1 dall'ultima release GitHub..."
  $ssTempDl = Join-Path ([System.IO.Path]::GetTempPath()) ("start-server-" + [guid]::NewGuid().ToString("N") + ".ps1")
  try {
    Save-CurlFile "$RELEASE_BASE_URL/start-server.ps1" $ssTempDl
    $dlSha = (Get-FileHash -LiteralPath $ssTempDl -Algorithm SHA256).Hash.ToLowerInvariant()
    $expectedSs = Get-ExpectedSha (Get-ReleaseSums) "start-server.ps1"
    if ($expectedSs -and $expectedSs -ne $dlSha) {
      Write-Warn "SHA256 di start-server.ps1 non corrispondente (atteso $expectedSs, ottenuto $dlSha): file scartato."
    } else {
      if ($expectedSs) { Write-Ok "SHA256 di start-server.ps1 verificato." }
      else { Write-Info "SHA256SUMS.txt non elenca start-server.ps1: verifica saltata." }
      $ssSource = $ssTempDl
      $ssAction = "scaricato dalla release"
    }
  } catch {
    Write-Warn "start-server.ps1 non disponibile nella release: $($_.Exception.Message)"
  }
  if (-not $ssSource) { $ssAction = "non ottenuto" }
}

if ($ssSource) {
  $srcSha = (Get-FileHash -LiteralPath $ssSource -Algorithm SHA256).Hash
  $dstSha = if (Test-Path -LiteralPath $ssTarget) { (Get-FileHash -LiteralPath $ssTarget -Algorithm SHA256).Hash } else { "" }
  if ($srcSha -eq $dstSha) {
    Write-Ok "start-server.ps1 gia aggiornato in $InstallDir."
    $ssAction = "gia aggiornato"
  } elseif ($DryRun) {
    if ($dstSha) { Write-Info "[DRY-RUN] start-server.ps1 esistente e diverso: lo salverei come start-server.ps1.bak-<data> e lo sostituirei ($ssAction)." }
    else { Write-Info "[DRY-RUN] Creerei $ssTarget ($ssAction)." }
  } else {
    if ($dstSha) {
      $ssBak = "$ssTarget.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
      Copy-Item -LiteralPath $ssTarget -Destination $ssBak -Force
      Write-Warn "start-server.ps1 esistente e diverso: salvato come $(Split-Path -Leaf $ssBak)."
      $ssAction = "$ssAction (vecchio salvato come $(Split-Path -Leaf $ssBak))"
    }
    Copy-Item -LiteralPath $ssSource -Destination $ssTarget -Force
    Write-Ok "start-server.ps1 aggiornato in $InstallDir."
  }
}
if ($ssTempDl -and (Test-Path -LiteralPath $ssTempDl)) { Remove-Item -LiteralPath $ssTempDl -Force -ErrorAction SilentlyContinue }
if (-not $DryRun -and (Test-Path -LiteralPath $ssTarget)) {
  if ((Get-Content -LiteralPath $ssTarget -Raw) -notmatch 'installed-model\.json') {
    Write-Warn "Questo start-server.ps1 non legge models\installed-model.json (versione vecchia): per modelli diversi dai due storici serve la versione nuova."
  }
}
Add-SummaryLine "start-server" $ssAction

$ssCmdTarget = Join-Path $InstallDir "start-server.cmd"
if (Test-Path -LiteralPath $ssCmdTarget) {
  Write-Info "start-server.cmd gia presente (non toccato)."
} elseif ($DryRun) {
  Write-Info "[DRY-RUN] Creerei: $ssCmdTarget"
} else {
  Write-Utf8NoBom $ssCmdTarget $startServerCmd
  Write-Ok "Creato: start-server.cmd"
}
if ($DryRun) {
  Write-Info "[DRY-RUN] Creerei: $InstallDir\start-cuckCoDe.cmd (porta $SERVER_PORT)"
} else {
  Write-Utf8NoBom (Join-Path $InstallDir "start-cuckCoDe.cmd") $startCuckCodeCmd
  Write-Ok "Creato: start-cuckCoDe.cmd (porta $SERVER_PORT)"
}

# --- cuckCoDe.exe: presente = si controlla l'aggiornamento; assente = si cerca/scarica/compila ----
$targetCuckExe = Join-Path $InstallDir "cuckCoDe.exe"
$cuckExeFound  = $null
$cuckAction    = ""
$cuckRunning   = @(Get-Process -Name "cuckCoDe" -ErrorAction SilentlyContinue)
$cuckRunningHere = $false
foreach ($cp in $cuckRunning) {
  $cpPath = $null
  try { $cpPath = $cp.Path } catch {}
  if ($cpPath -and ($cpPath -ieq $targetCuckExe)) { $cuckRunningHere = $true }
}

if (Test-Path -LiteralPath $targetCuckExe) {
  $cuckExeFound = $targetCuckExe
  $oldVer = ""
  try { $oldVer = ("" + (Get-Item -LiteralPath $targetCuckExe).VersionInfo.ProductVersion).Trim() } catch {}
  Write-Ok "cuckCoDe.exe gia presente in $InstallDir (versione $(if ($oldVer) { $oldVer } else { 'sconosciuta' }))."
  $cuckAction = "mantenuto (versione $oldVer)"
  if ($SkipDownloads) {
    Write-Info "Controllo aggiornamenti saltato (-SkipDownloads)."
  } else {
    $latestVer = Get-LatestCuckVersion
    if (-not $latestVer) {
      Write-Info "Non riesco a controllare l'ultima release (rete o GitHub non raggiungibili): tengo cuckCoDe.exe locale."
      $cuckAction = "mantenuto (versione $oldVer; controllo aggiornamenti non riuscito)"
    } else {
      $isOlder = $false
      try { $isOlder = ([version]$oldVer) -lt ([version]$latestVer) } catch { Write-Info "Versione locale '$oldVer' e release '$latestVer' non confrontabili: tengo cuckCoDe.exe locale." }
      if (-not $isOlder) {
        Write-Ok "cuckCoDe.exe e' aggiornato (release piu recente: $latestVer)."
      } elseif ($cuckRunningHere) {
        Write-Warn "Esiste cuckCoDe $latestVer (hai $oldVer) ma cuckCoDe.exe e' aperto: non lo sostituisco. Chiudilo e rilancia il setup."
        $cuckAction = "mantenuto (versione $oldVer; $latestVer disponibile ma l'app e' aperta)"
      } elseif ($DryRun) {
        Write-Info "[DRY-RUN] Aggiornerei cuckCoDe.exe da $oldVer a $latestVer (il vecchio resterebbe come cuckCoDe-$oldVer.bak.exe)."
        $cuckAction = "da aggiornare da $oldVer a $latestVer (DryRun)"
      } else {
        $newExe = Join-Path $TmpDir "cuckCoDe.exe.new"
        try {
          Write-Info "Scarico cuckCoDe $latestVer..."
          Save-CurlFile "$RELEASE_BASE_URL/cuckCoDe.exe" $newExe
          $expectedExe = Get-ExpectedSha (Get-ReleaseSums) "cuckCoDe.exe"
          $actualExe = (Get-FileHash -LiteralPath $newExe -Algorithm SHA256).Hash.ToLowerInvariant()
          if (-not $expectedExe) {
            # Una versione funzionante c'e' gia: senza hash da confrontare non la sostituisco.
            Write-Warn "SHA256SUMS.txt della release non elenca cuckCoDe.exe: non posso verificarlo, tengo la versione locale $oldVer."
          } elseif ($expectedExe -ne $actualExe) {
            Write-Warn "SHA256 di cuckCoDe.exe non corrispondente (atteso $expectedExe, ottenuto $actualExe): aggiornamento scartato."
          } else {
            $bakExe = Join-Path $InstallDir "cuckCoDe-$oldVer.bak.exe"
            Move-Item -LiteralPath $targetCuckExe -Destination $bakExe -Force
            try {
              Move-Item -LiteralPath $newExe -Destination $targetCuckExe -Force
            } catch {
              # Rimette al suo posto la versione precedente: cuckCoDe.exe non deve mai sparire.
              Move-Item -LiteralPath $bakExe -Destination $targetCuckExe -Force -ErrorAction SilentlyContinue
              throw
            }
            Write-Ok "cuckCoDe.exe aggiornato a $latestVer (precedente: $(Split-Path -Leaf $bakExe))."
            $cuckAction = "aggiornato da $oldVer a $latestVer"
          }
        } catch {
          Write-Warn "Aggiornamento di cuckCoDe.exe non riuscito: $($_.Exception.Message). Tengo la versione locale."
        } finally {
          if (Test-Path -LiteralPath $newExe) { Remove-Item -LiteralPath $newExe -Force -ErrorAction SilentlyContinue }
        }
      }
    }
  }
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
    $cuckAction = "installato (copiato)"
  } elseif ($DryRun -or $SkipDownloads) {
    Write-Warn "cuckCoDe.exe non ancora trovato in $InstallDir, Downloads o Desktop (download release saltato)."
    Write-Info "Quando lo scarichi, copialo semplicemente in: $InstallDir"
    $cuckAction = "non presente (download saltato)"
  } else {
    # Download opzionale dalla release GitHub pubblica (mai bloccante)
    $relBase = $RELEASE_BASE_URL
    $dlTmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cuckCoDe-" + [guid]::NewGuid().ToString("N") + ".exe")
    try {
      Write-Info "cuckCoDe.exe non trovato in locale: provo a scaricarlo da $relBase ..."
      Save-CurlFile "$relBase/cuckCoDe.exe" $dlTmp
      $okHash = $true
      $sums = Get-ReleaseSums
      if ($sums) {
        $expected = Get-ExpectedSha $sums "cuckCoDe.exe"
        if ($expected) {
          $actual = (Get-FileHash -LiteralPath $dlTmp -Algorithm SHA256).Hash.ToLowerInvariant()
          if ($expected -ne $actual) { $okHash = $false; Write-Warn "SHA256 di cuckCoDe.exe non corrispondente (atteso $expected, ottenuto $actual): file scartato." }
          else { Write-Ok "SHA256 di cuckCoDe.exe verificato." }
        } else {
          Write-Info "SHA256SUMS.txt non contiene cuckCoDe.exe: verifica saltata."
        }
      } else {
        Write-Info "SHA256SUMS.txt non disponibile nella release: verifica saltata."
      }
      if ($okHash) {
        Move-Item -LiteralPath $dlTmp -Destination $targetCuckExe -Force
        $cuckExeFound = $targetCuckExe
        $cuckAction = "installato (scaricato dalla release)"
        Write-Ok "cuckCoDe.exe scaricato in $targetCuckExe."
      }
    } catch {
      Write-Warn "Release di cuckCoDe.exe non disponibile (ancora non pubblicata o rete assente): $($_.Exception.Message)"
    } finally {
      if (Test-Path -LiteralPath $dlTmp) { Remove-Item -LiteralPath $dlTmp -Force -ErrorAction SilentlyContinue }
    }
    if (-not $cuckExeFound) {
      # Fallback da sorgenti: serve un git clone e Node.js 22 o piu recente.
      $srcDir = Join-Path $InstallDir "cuckCoDe"
      $srcPkg = Join-Path $srcDir "package.json"
      $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
      $nodeMajor = 0
      if (Get-Command node -ErrorAction SilentlyContinue) {
        try { $nodeMajor = [int]((("" + (& node --version)).Trim().TrimStart('v')).Split('.')[0]) } catch {}
      }
      if ((Test-Path -LiteralPath $srcPkg) -and $npmCmd -and $nodeMajor -ge 22) {
        Write-Info "Sorgenti cuckCoDe trovati + Node.js $nodeMajor presente: compilo cuckCoDe.exe in locale..."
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
            $cuckAction = "installato (compilato dai sorgenti)"
            Write-Ok "cuckCoDe.exe compilato dai sorgenti e copiato in $targetCuckExe."
          }
        } catch {
          Write-Warn "Compilazione locale di cuckCoDe.exe non riuscita: $($_.Exception.Message)"
        } finally {
          Pop-Location
        }
      } elseif (Test-Path -LiteralPath $srcPkg) {
        Write-Info "Per compilare cuckCoDe dai sorgenti serve Node.js 22 o piu recente (trovato: $(if ($nodeMajor -gt 0) { $nodeMajor } else { 'nessuno' }))."
      }
    }
    if (-not $cuckExeFound) {
      Write-Warn "cuckCoDe.exe non ancora trovato in $InstallDir, Downloads o Desktop."
      Write-Info "Quando lo scarichi, copialo semplicemente in: $InstallDir"
      $cuckAction = "non presente"
    }
  }
}
$cuckVerText = ""
if ($cuckExeFound -and (Test-Path -LiteralPath $cuckExeFound)) {
  try { $cuckVerText = ("" + (Get-Item -LiteralPath $cuckExeFound).VersionInfo.ProductVersion).Trim() } catch {}
}
Add-SummaryLine "cuckCoDe.exe" $(if ($cuckAction) { $cuckAction } else { "non presente" })

# --- %APPDATA%\cuckCoDe\settings.json: si crea se manca, altrimenti si correggono solo poche chiavi ----
function Set-JsonProperty($Obj, [string]$Name, $Value) {
  if ($Obj.PSObject.Properties[$Name]) { $Obj.$Name = $Value }
  else { Add-Member -InputObject $Obj -NotePropertyName $Name -NotePropertyValue $Value }
}

$cuckAppDataDir   = Join-Path $env:APPDATA "cuckCoDe"
$cuckSettingsFile = Join-Path $cuckAppDataDir "settings.json"
$serverUrlNew     = "http://127.0.0.1:$SERVER_PORT"
$settingsStamp    = Get-Date -Format "yyyyMMdd-HHmmss"
$settingsNote     = ""

function New-DefaultSettingsJson {
  $o = [ordered]@{
    qwenRoot        = $InstallDir
    serverUrl       = $serverUrlNew
    startScript     = "start-server.ps1"
    lastWorkspace   = $WorkDir
    projects        = @($WorkDir)
    settingsVersion = 2
    serverCtxSize   = [int][math]::Max(8192, $recCtx)
    modelQuant      = "auto"
  }
  return ($o | ConvertTo-Json -Depth 4)
}

$settingsChanged = $false
if (-not (Test-Path -LiteralPath $cuckSettingsFile)) {
  if ($DryRun) {
    Write-Info "[DRY-RUN] Avrei creato configurazione iniziale: $cuckSettingsFile"
  } else {
    Write-Utf8NoBom $cuckSettingsFile (New-DefaultSettingsJson)
    Write-Ok "Configurazione iniziale cuckCoDe salvata in $cuckSettingsFile (punta a $InstallDir, porta $SERVER_PORT)."
  }
  $settingsNote = "creato"
  $settingsChanged = $true
} else {
  $curSettings = $null
  $settingsInvalid = $false
  try {
    $curSettings = Get-Content -LiteralPath $cuckSettingsFile -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    $settingsInvalid = $true
  }
  if (-not $settingsInvalid -and ($null -eq $curSettings -or $curSettings -isnot [System.Management.Automation.PSCustomObject])) { $settingsInvalid = $true }

  if ($settingsInvalid) {
    $bakSettings = "$cuckSettingsFile.bak-$settingsStamp"
    Write-Warn "settings.json di cuckCoDe non e' un JSON valido: lo salvo come $(Split-Path -Leaf $bakSettings) e ne creo uno nuovo."
    if (-not $DryRun) {
      Copy-Item -LiteralPath $cuckSettingsFile -Destination $bakSettings -Force
      Write-Utf8NoBom $cuckSettingsFile (New-DefaultSettingsJson)
      Write-Ok "Creato nuovo $cuckSettingsFile"
    } else {
      Write-Info "[DRY-RUN] Lo ricreerei con i valori iniziali."
    }
    $settingsNote = "non valido: salvato come $(Split-Path -Leaf $bakSettings) e ricreato"
    $settingsChanged = $true
  } else {
    $changes = @()   # ogni voce: @{ Key; Old; New }
    $oldRoot = if ($curSettings.PSObject.Properties['qwenRoot']) { ("" + $curSettings.qwenRoot) } else { $null }
    if ($null -eq $oldRoot -or $oldRoot.TrimEnd('\') -ine $InstallDir) {
      $changes += @{ Key = 'qwenRoot'; Old = $oldRoot; New = $InstallDir }
    }
    $oldUrl = if ($curSettings.PSObject.Properties['serverUrl']) { ("" + $curSettings.serverUrl) } else { $null }
    if ($null -eq $oldUrl) {
      $changes += @{ Key = 'serverUrl'; Old = $null; New = $serverUrlNew }
    } else {
      $um = [regex]::Match($oldUrl, '^(?i)(https?://(?:127\.0\.0\.1|localhost))(?::(\d+))?(/.*)?$')
      if ($um.Success -and (("" + $um.Groups[2].Value) -ne "$SERVER_PORT")) {
        $changes += @{ Key = 'serverUrl'; Old = $oldUrl; New = $serverUrlNew }
      }
    }
    if ($curSettings.PSObject.Properties['startScript'] -and $curSettings.startScript) {
      $oldScript = [string]$curSettings.startScript
      $scriptFull = if ([System.IO.Path]::IsPathRooted($oldScript)) { $oldScript } else { Join-Path $InstallDir $oldScript }
      if (-not (Test-Path -LiteralPath $scriptFull) -and $oldScript -ne 'start-server.ps1') {
        $changes += @{ Key = 'startScript'; Old = $oldScript; New = 'start-server.ps1' }
      }
    }
    if ($curSettings.PSObject.Properties['modelQuant']) {
      $oldQuant = ("" + $curSettings.modelQuant)
      if (($oldQuant -eq 'IQ2_S' -or $oldQuant -eq 'IQ3_XXS') -and $plan.LegacyQuant -ne $oldQuant) {
        $changes += @{ Key = 'modelQuant'; Old = $oldQuant; New = 'auto' }
      }
    }

    if ($changes.Count -eq 0) {
      Write-Info "Impostazioni esistenti trovate in ${cuckSettingsFile}: gia coerenti, non toccate."
      $settingsNote = "invariato"
    } else {
      foreach ($ch in $changes) {
        $oldTxt = if ($null -eq $ch.Old) { "(assente)" } else { $ch.Old }
        Write-Info "$(if ($DryRun) { '[DRY-RUN] ' })$($ch.Key): $oldTxt -> $($ch.New)"
      }
      if (-not $DryRun) {
        $bakSettings = "$cuckSettingsFile.bak-$settingsStamp"
        Copy-Item -LiteralPath $cuckSettingsFile -Destination $bakSettings -Force
        foreach ($ch in $changes) { Set-JsonProperty $curSettings $ch.Key $ch.New }
        Write-Utf8NoBom $cuckSettingsFile ($curSettings | ConvertTo-Json -Depth 10)
        Write-Ok "settings.json aggiornato (copia di sicurezza: $(Split-Path -Leaf $bakSettings)). Le altre chiavi sono invariate."
      }
      $settingsNote = "aggiornato: " + (($changes | ForEach-Object { $_.Key }) -join ", ")
      $settingsChanged = $true
    }
  }
}
if ($settingsChanged -and $cuckRunning.Count -gt 0) {
  Write-Warn "cuckCoDe e' aperto: chiudilo e riaprilo per vedere le nuove impostazioni."
}
Add-SummaryLine "Impostazioni" $settingsNote

# ============================================================================
# STEP 5/6 - AVVIO DEL SERVER AI E VERIFICA REALE
# ============================================================================
Write-Step "5/6 - Avvio del server AI ($($plan.Name))"

if ($DryRun -or $NoLaunch) {
  Write-Info "Avvio server saltato ($(if ($DryRun) { '-DryRun' } else { '-NoLaunch' }))."
  if ($portInfo.NeedsRestart) {
    if ($DryRun -and $serverToClose.Count -gt 0) {
      [void](Close-ServerProcesses $serverToClose "sulla porta $SERVER_PORT gira un altro modello: in un setup reale lo riavvierei con $($plan.Name)")
    } else {
      Write-Info "Il server sulla porta $SERVER_PORT usa un altro modello: resta com'e'. Chiudilo e riavvialo (start-cuckCoDe.cmd) per usare il modello scelto."
    }
  }
} else {
  $keepOldServer = $false
  if ($portInfo.NeedsRestart) {
    if ($serverToClose.Count -gt 0) {
      if (-not (Close-ServerProcesses $serverToClose "sulla porta $SERVER_PORT gira un altro modello: riavvio con $($plan.Name)")) {
        $keepOldServer = $true
      }
    } else {
      Write-Warn "Non riesco a individuare il processo sulla porta ${SERVER_PORT}: chiudilo a mano se il modello non cambia."
      $keepOldServer = $true
    }
    if (-not $keepOldServer) {
      for ($w = 0; $w -lt 15; $w++) {
        if (-not (Test-PortListening $SERVER_PORT)) { break }
        Start-Sleep -Seconds 1
      }
    }
    $serverReuse = $false
  }

  if ($keepOldServer) {
    Write-Warn "Il server sulla porta $SERVER_PORT resta acceso con il modello precedente. Chiudilo e avvia start-cuckCoDe.cmd per usare $($plan.Name)."
  } elseif ($serverReuse -and (Test-ServerHealth $SERVER_PORT)) {
    Write-Ok "Server QWEN4 gia attivo su http://127.0.0.1:$SERVER_PORT con il modello scelto."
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

# ============================================================================
# RIEPILOGO: cosa e' stato mantenuto, aggiornato o installato + cartelle di modelli non usate
# ============================================================================
Write-Host ""
Write-Host "  Riepilogo" -ForegroundColor White
foreach ($sl in $script:Summary) { Write-Info $sl }

$usedFolders = @()
foreach ($pf in $plan.Files) {
  $usedFolders += (Split-Path -Parent (Join-Path $InstallDir $pf.Rel))
}
$usedFolders += $EmbedDir
$usedFolders = @($usedFolders | Select-Object -Unique)
$candidateFolders = @()
if (Test-Path -LiteralPath $ModelsRoot) {
  foreach ($d1 in @(Get-ChildItem -LiteralPath $ModelsRoot -Directory -Force -ErrorAction SilentlyContinue)) {
    if ($d1.Name -ieq "hf") {
      foreach ($d2 in @(Get-ChildItem -LiteralPath $d1.FullName -Directory -Force -ErrorAction SilentlyContinue)) {
        foreach ($d3 in @(Get-ChildItem -LiteralPath $d2.FullName -Directory -Force -ErrorAction SilentlyContinue)) { $candidateFolders += $d3.FullName }
      }
    } else {
      $candidateFolders += $d1.FullName
    }
  }
}
$unusedFolders = @($candidateFolders | Where-Object {
  $cf = $_
  -not ($usedFolders | Where-Object { $_ -ieq $cf -or (Test-PathUnder $_ $cf) })
})
if ($unusedFolders.Count -gt 0) {
  Write-Host ""
  Write-Host "  Cartelle in models\ non usate dal modello scelto (non cancello nulla):" -ForegroundColor White
  foreach ($uf in $unusedFolders) {
    Write-Info ("{0}  ({1})" -f $uf, (Format-GiB (Get-FolderBytes $uf)))
  }
  Write-Info "Puoi cancellarle a mano per liberare spazio se non ti servono piu."
}

Write-Host ""
Write-Host "==============================================================" -ForegroundColor Green
Write-Host "  TUTTO PRONTO!" -ForegroundColor Green
Write-Host "  Cartella installazione: $InstallDir" -ForegroundColor White
Write-Host "  Modello: $($plan.Name)  |  porta $SERVER_PORT" -ForegroundColor White
Write-Host "  Per avviare in futuro:  doppio click su start-cuckCoDe.cmd" -ForegroundColor White
Write-Host "                          (oppure apri cuckCoDe.exe e premi Avvia)" -ForegroundColor Gray
Write-Host "==============================================================" -ForegroundColor Green

} finally {
  Exit-SetupLock
}
exit 0
