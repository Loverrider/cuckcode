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
- About 30 GB free disk (about 28 GB download), SSD/NVMe strongly recommended because the engram file is read from disk on demand
- Node.js 22 only if you build from source

Reference numbers on RTX 3060 12 GB, 16 GB RAM, NVMe: 33 to 52 tokens/s generation with MTP speculative decoding, model load about 14 s.

## Quick start (1-click)

### Option A — Clone the repository and run `setup.bat`
```powershell
git clone https://github.com/Loverrider/cuckcode.git
cd cuckcode
.\setup.bat
```
Or simply **double-click `setup.bat`** in the cloned folder. It automatically targets the cloned directory, installs Visual C++ runtime if missing, picks the right `llama.cpp` build for your GPU (CUDA / Vulkan / CPU), downloads and SHA256-verifies the model (`IQ3_XXS`), the engram file and the vault embedding model (~28 GB, resumable), downloads `cuckCoDe.exe` from the latest GitHub Release (or builds it locally from source if Node.js 22 is installed), starts the server on `http://127.0.0.1:8080` and opens `cuckCoDe.exe`.

### Option B — Standalone installer (no Git, no Node.js)
1. Download `FirstSetup-QWEN4.bat` (and optionally `cuckCoDe.exe`) from the [latest release](https://github.com/Loverrider/cuckcode/releases/latest).
2. Check the files against `SHA256SUMS.txt` from the same release.
3. Double-click `FirstSetup-QWEN4.bat` and press Enter. If the download stops, run it again: it resumes automatically.

Useful options for both `setup.bat` and `FirstSetup-QWEN4.bat`: `-Yes` (no prompts), `-InstallDir "<install-dir>"`, `-SkipHash`, `-DryRun -Yes` (simulate). See `FirstSetup/LEGGIMI.txt` (Italian).

The setup downloads the `IQ3_XXS` quant (14.47 GiB). On a PC with less than 8 GB of VRAM and less than 32 GB of RAM it picks the lighter `IQ2_S` (12.47 GiB) instead; `-Quant IQ3_XXS` or `-Quant IQ2_S` forces one. It also downloads `Qwen3-Embedding-0.6B-Q8_0.gguf` into `models\embed\` for the hybrid vault search (`-SkipEmbed` to skip it); turn the search on in the Vault panel. cuckCoDe picks `IQ3_XXS` automatically when it is present (setting `modelQuant: auto`). The generated `start-server.ps1` accepts `-Quant IQ2_S|IQ3_XXS`, `-CtxSize`, `-CacheRamMiB` (default 2048) and `-ReasoningBudget`, the same as the one in the repository.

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

The default model is `SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF` (`IQ3_XXS`, 14.47 GiB, or `IQ2_S`, 12.47 GiB, on low-memory PCs, plus the `engram-IQ4_NL` file, 10.73 GiB). "Abliterated" means the weights were edited to remove the model's built-in refusal behavior. It will not decline requests the original model would, so it also will not warn you about risky ones. cuckCoDe's approval prompts and command filter exist partly for this reason. If you prefer a model with its original safety tuning, use an official one from https://huggingface.co/Qwen and point the launch script at it; speed and VRAM use will differ from the numbers above.

## Security

Everything listens on `127.0.0.1`. Electron runs sandboxed with context isolation, terminal and agent commands share one command filter, and tool/web/vault output is treated as untrusted data. Details and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE), Copyright (c) 2026 Loverrider.
