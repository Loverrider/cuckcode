# cuckCoDe

**English** | [Italiano](README.it.md)

[![CI](https://github.com/Loverrider/cuckcode/actions/workflows/ci.yml/badge.svg)](https://github.com/Loverrider/cuckcode/actions/workflows/ci.yml)

cuckCoDe is a Windows desktop coding assistant (Electron) that talks to a language model running on your own PC through `llama.cpp`. It reads and edits files in a workspace you pick, runs tests and commands after your approval, and keeps everything on loopback: no cloud account, no API key. The tested setup is a 35B mixture-of-experts Qwen model quantized to fit an NVIDIA GPU with 12 GB of VRAM.

The cuckCoDe interface is currently in Italian.

![cuckCoDe, dark theme: chat with a pending file edit, file tree and editor](docs/images/cuckcode-editor-dark.png)

| Light theme | Changes panel (side-by-side diff) |
|---|---|
| ![cuckCoDe, light theme](docs/images/cuckcode-editor-light.png) | ![cuckCoDe, changes panel](docs/images/cuckcode-changes-dark.png) |

Screenshots use mock demo data.

## Architecture

```mermaid
flowchart LR
  subgraph PC["Your PC (loopback only)"]
    IDE["cuckCoDe<br/>Electron IDE and agent"]
    LLM["llama.cpp server<br/>127.0.0.1:8080"]
    STT["whisper.cpp<br/>offline voice dictation"]
    VAULT[("Vault<br/>Markdown notes")]
  end
  IDE -->|OpenAI API| LLM
  IDE -->|local CLI| STT
  IDE -.->|read-only notes| VAULT
```

## Features

| Feature | What it does |
|---|---|
| Agent loop | Tool-calling loop with file, search, git and command tools; writes and commands need approval unless you turn on auto-approve. |
| `/goal` | Long autonomous mode: plan, checklist, implement, run tests, then a mandatory self-audit before it stops. Every work request you type (modify, create, fix, implement...) starts as a `/goal` automatically (deterministic, no extra model call); questions and `/ask`, `/plan`, `/review` stay normal answers. `/approve` runs the approved plan as a goal; `continua` resumes an unfinished goal. |
| Git worktree | Create, switch and remove `git worktree` branches (`cuck/<name>`) from the UI to isolate agent work. |
| Vault Brain | Indexes an Obsidian-style Markdown vault (BM25 plus link graph, optional local-embedding hybrid search) and injects a small, budgeted amount of relevant notes into the prompt. Manual notes are never modified: memory, project hubs (with the commands that verified each project), plans, goal reports, verified fixes and decisions are written as linked notes under `_cuckCoDe/` only, with a trust label (user / verified / model), and edits made in Obsidian are read back. |
| Long-horizon memory | Persists verified `FAIL → edit → PASS` error fixes, user rules and cross-chat summaries locally (`memory_search`, `memory_read_chat`), plus session working memory and resilient `update_todo` checklist with `"continua"` resume. |
| Offline voice dictation | Microphone dictation transcribed locally with `whisper.cpp` on CPU, then cleaned up by the local model. |
| Beast Mode | Lists running apps, lets the local model pre-select ones you do not need, and closes them only after you confirm, to free RAM and VRAM. |
| Web research | `web_search` and `web_fetch` tools with an IPv4/IPv6 SSRF guard; results are labelled as untrusted external data. |

## Requirements

- Windows 10 or 11, x64
- NVIDIA GPU recommended. 12 GB VRAM is the tested target (about 11.6 GB used at 64K context). With 8 GB expect partial CPU offload and lower speed; with 16 GB or more more layers stay on the GPU. These two are guidance, not benchmarks. FirstSetup falls back to Vulkan (AMD/Intel) or CPU.
- 16 GB RAM (tested)
- 25 to 50 GB free disk depending on the model (about 26 GB for `qwen4-iq3`), SSD/NVMe strongly recommended because the engram file is read from disk on demand
- Node.js 22 only if you build from source

Reference numbers on RTX 3060 12 GB, 16 GB RAM, NVMe: 33 to 52 tokens/s generation with MTP speculative decoding, model load about 14 s.

## Quick start (1-click)

### Option A — Clone the repository and run `setup.bat`
```powershell
git clone https://github.com/Loverrider/cuckcode.git
cd cuckcode
.\setup.bat
```
Or simply **double-click `setup.bat`** in the cloned folder. It installs into the cloned directory, installs the Visual C++ runtime if missing, picks the right `llama.cpp` build for your GPU (CUDA / Vulkan / CPU), **asks which model you want**, downloads and SHA256-verifies that model and the vault embedding model (resumable), downloads `cuckCoDe.exe` from the latest GitHub Release (or builds it locally from source if Node.js 22 is installed), starts the server (port 8080, or the first free one up to 8099) and opens `cuckCoDe.exe`.

### Option B — Standalone installer (no Git, no Node.js)
1. Download `FirstSetup-QWEN4.bat` (and optionally `cuckCoDe.exe`) from the [latest release](https://github.com/Loverrider/cuckcode/releases/latest).
2. Check the files against `SHA256SUMS.txt` from the same release.
3. Double-click `FirstSetup-QWEN4.bat` and press Enter. If the download stops, run it again: it resumes automatically.

Useful options for both `setup.bat` and `FirstSetup-QWEN4.bat`: `-Model <name>` (skip the question), `-Yes` (no prompts), `-InstallDir "<install-dir>"`, `-SkipHash`, `-SkipEmbed`, `-DryRun -Yes` (simulate: shows files, sizes and the manifest). See `FirstSetup/LEGGIMI.txt` (Italian) for every detail.

**Which model?** After detecting your GPU and RAM the setup prints a numbered list and marks the recommended one. Press Enter to accept it, type a number, or type any Hugging Face model. `-Yes` uses the model that is already installed, or the recommended one.

| # | Id | Model | Files | Memory needed (RAM + VRAM) | Recommended on |
|---|----|-------|-------|----------------------------|----------------|
| 1 | `qwen4-iq2` | IQ2_S (GSQ-RCO) | 12.47 + 10.73 GiB | about 17 GB | 8 GB GPU + 16 GB RAM, or CPU only |
| 2 | `qwen4-iq3` | IQ3_XXS (GSQ-RCO) | 14.47 + 10.73 GiB | about 19 GB | 12 GB GPU + 16 GB RAM, 8 GB GPU + 32 GB RAM |
| 3 | `qwen4-ud-iq4xs` | UD-IQ4_XS (Unsloth Dynamic) | 19.11 + 10.73 GiB | about 24 GB | 16 GB GPU + 16 GB RAM |
| 4 | `qwen4-ud-q4km` | UD-Q4_K_M (Unsloth Dynamic) | 22.04 + 10.73 GiB | about 27 GB | 12 GB GPU + 32 GB RAM |
| 5 | `qwen4-ud-q4kxl` | UD-Q4_K_XL (Unsloth Dynamic) | 23.02 + 10.73 GiB | about 28 GB | a slightly more precise Q4_K_M (+1 GB) |
| 6 | `qwen4-ud-q5kxl` | UD-Q5_K_XL (Unsloth Dynamic) | 25.93 + 14.31 GiB | about 30 GB | 16 GB GPU + 32 GB RAM |
| 7 | `qwen4-ud-q6kxl` | UD-Q6_K_XL (Unsloth Dynamic) | 28.36 + 20.27 GiB | about 33 GB | 24 GB GPU + 32 GB RAM |

**How the recommendation works.** The setup adds up RAM and VRAM, minus about 5 GB of RAM for Windows and cuckCoDe and 1 GB of VRAM for the desktop. A Qwen4 model needs its main file in memory plus about 4.5 GB for the cache and a share of the second part (the PLE table, read from disk when needed); any other model needs all of its files. The recommended model is the largest that fits and leaves at most 13 GB of weights in system RAM: beyond that every token reads too much from RAM and generation slows down. Next to each model the list says whether it fits on your PC. If you pick one that does not fit, the setup warns you and asks before downloading it (with `-Yes` it warns and continues).

`-Model` (or the text you type) accepts: a number, a catalog id, `IQ2_S` / `IQ3_XXS` / `UD-IQ4_XS` / `UD-Q4_K_M` / `UD-Q4_K_XL` / `UD-Q5_K_XL` / `UD-Q6_K_XL`, `owner/repo`, `owner/repo:QUANT` (for example `SC117/Qwen4-35B-A3B-abliterated-UD-GGUF:UD-Q3_K_XL`), a `https://huggingface.co/owner/repo` link, or the link to one `.gguf` file. For a Hugging Face model the setup reads the repository file list and the GGUF header (only a few MiB) to learn the architecture, the maximum context and whether it has MTP, then downloads into `models\hf\<owner>__<repo>\<variant>\`. A missing second part is added automatically for Qwen4-35B-A3B and stops the setup with a clear message for any other model. `-Quant IQ2_S` / `-Quant IQ3_XXS` still work as shortcuts.

**What the setup writes.** `models\installed-model.json` (the manifest: id, name, alias, files with SHA256, shards, MTP, context, port) is written only after every file is complete and verified. `start-server.ps1` reads it, so the right files and flags are used for the model you chose. In a clone, the tracked `start-server.ps1` is used as is and is never overwritten.

**Already installed?** Re-running the setup repairs the installed model and never switches model by itself. It reads the `llama.cpp` build and replaces it with a clean copy (the old folder is kept as `llama.cpp.bak-<date>`) if it is not b13030; closes or asks you to close a `llama-server` that uses the folder it must replace; keeps a running server with the same model, restarts it for a different model, and picks the first free port from 8080 to 8099 if something else holds it. It fixes only a few keys of `%APPDATA%\cuckCoDe\settings.json` after backing it up (`qwenRoot`, `serverUrl`, `startScript`, `modelQuant`) and prints each change. It updates `cuckCoDe.exe` when the release is newer (the old one stays as `cuckCoDe-<version>.bak.exe`), warns if the install folder is inside OneDrive, and ends with a summary plus the size of the `models\` folders the chosen model no longer uses (it never deletes anything).

**Check what will run:** `.\start-server.ps1 -ShowCommand` prints the `llama-server` command (one argument per line) and exits without starting anything. `-Model <file.gguf>` runs one specific file. Without a manifest, `start-server.ps1` behaves exactly as before (`-Quant IQ2_S|IQ3_XXS`, default `IQ2_S`). It also accepts `-CtxSize`, `-CacheRamMiB` (default 2048) and `-ReasoningBudget`.

The setup also downloads `Qwen3-Embedding-0.6B-Q8_0.gguf` into `models\embed\` for the hybrid vault search (`-SkipEmbed` to skip it); turn the search on in the Vault panel.

**SmartScreen:** `cuckCoDe.exe` is not code-signed, so Windows shows "Windows protected your PC". Verify the SHA256, then choose "More info", "Run anyway".

## Quick start (manual build from source)

```powershell
git clone https://github.com/Loverrider/cuckcode.git
cd cuckcode\cuckCoDe
npm ci
npm run build
npm run dist      # portable exe in cuckCoDe\release\
```

The model and `llama.cpp` are not stored in Git. Run `setup.bat` once (or place them under `<install-dir>` yourself), then start the server directly with `start-server.cmd` (or open `cuckCoDe.exe` and let it start `start-server.ps1` automatically on `http://127.0.0.1:8080`).

### Vault configuration

- `CUCK_DEFAULT_VAULT`: default vault for cuckCoDe (none if unset).
- `CUCK_REAL_VAULT`: opt-in, enables tests/E2E against a real vault.
- Optional `<vault>/.cuckcode-vault.json` maps top-level folders to areas: `{ "areas": { "<folder>": "web|codice|agenti|ai|sicurezza|giochi" } }`.
- Running a vault's `vault-context.cjs` is opt-in: enable `vaultUseContextScript` (default off). It only runs for the global vault you explicitly approved, never for vaults discovered from a repo's `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`.

## Running the tests

```powershell
cd cuckCoDe; npm ci; npm run typecheck; npm test; npm run build
cd ..; node scripts/check-hygiene.mjs
```

Use `npm.cmd` if PowerShell's ExecutionPolicy blocks `npm`. CI runs the same steps on `windows-latest`. See [CONTRIBUTING.md](CONTRIBUTING.md).

## About the model (abliterated)

The setup catalog uses `SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF` (`IQ3_XXS`, 14.47 GiB, or `IQ2_S`, 12.47 GiB, plus the `engram-IQ4_NL` file, 10.73 GiB) and `SC117/Qwen4-35B-A3B-abliterated-UD-GGUF` (`UD-IQ4_XS` up to `UD-Q6_K_XL`); the recommended one depends on your GPU and RAM. "Abliterated" means the weights were edited to remove the model's built-in refusal behavior. It will not decline requests the original model would, so it also will not warn you about risky ones. cuckCoDe's approval prompts and command filter exist partly for this reason. If you prefer a model with its original safety tuning, use an official one from https://huggingface.co/Qwen and point the launch script at it; speed and VRAM use will differ from the numbers above.

## Security

Everything listens on `127.0.0.1`. Electron runs sandboxed with context isolation, terminal and agent commands share one command filter, and tool/web/vault output is treated as untrusted data. Details and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE), Copyright (c) 2026 Loverrider.
