# cuckCoDe

**English** | [Italiano](README.it.md)

[![CI](https://github.com/Loverrider/cuckcode/actions/workflows/ci.yml/badge.svg)](https://github.com/Loverrider/cuckcode/actions/workflows/ci.yml)

cuckCoDe is a Windows desktop coding assistant (Electron) that talks to a language model running on your own PC through `llama.cpp`. It reads and edits files in a workspace you pick, runs tests and commands after your approval, and keeps everything on loopback: no cloud account, no API key. The repository also contains a dependency-free CLI agent (`qwen4-code`), a local web portal and a Brave extension that let the local model consult a web AI. The tested setup is a 35B mixture-of-experts Qwen model quantized to fit an NVIDIA GPU with 12 GB of VRAM.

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
    CLI["agent/<br/>qwen4-code CLI"]
    LLM["llama.cpp server<br/>127.0.0.1:8080"]
    PORTAL["web-portal<br/>127.0.0.1:8088"]
    COMM["/communication bridge"]
    EXT["brave-extension<br/>MV3"]
    VAULT[("Vault<br/>Markdown notes")]
  end
  WEBAI["Web AI in Brave"]
  IDE -->|OpenAI API| LLM
  CLI -->|OpenAI API| LLM
  PORTAL -->|proxy and web UI| LLM
  PORTAL --- COMM
  COMM <-->|/communication/* only| EXT
  EXT <--> WEBAI
  CLI -->|/communication| COMM
  IDE -.->|read-only notes| VAULT
  CLI -.->|QWEN4_VAULT| VAULT
```

## Features

| Feature | What it does |
|---|---|
| Agent loop | Tool-calling loop with file, search, git and command tools; writes and commands need approval unless you turn on auto-approve. |
| `/goal` | Long autonomous mode: plan, checklist, implement, run tests, then a mandatory self-audit before it stops. Also available in the CLI. |
| Git worktree | Create, switch and remove `git worktree` branches (`cuck/<name>`) from the UI to isolate agent work. |
| Vault Brain | Indexes an Obsidian-style Markdown vault (BM25 plus link graph) and injects a small, budgeted amount of relevant notes into the prompt. Manual notes are read-only; write-back goes to `_cuckCoDe/` only. |
| Long-horizon memory | Persists verified `FAIL → edit → PASS` error fixes, user rules and cross-chat summaries locally (`memory_search`, `memory_read_chat`), plus session working memory and resilient `update_todo` checklist with `"continua"` resume. |
| Offline voice dictation | Microphone dictation transcribed locally with `whisper.cpp` on CPU, then cleaned up by the local model. |
| Beast Mode | Lists running apps, lets the local model pre-select ones you do not need, and closes them only after you confirm, to free RAM and VRAM. |
| Web research | `web_search` and `web_fetch` tools with an IPv4/IPv6 SSRF guard; results are labelled as untrusted external data. |
| `/communication` bridge | The local model consults a web AI (DeepSeek, Gemini...) open in Brave via the extension, with a live dashboard at `http://127.0.0.1:8088/communication`. |

## Requirements

- Windows 10 or 11, x64
- NVIDIA GPU recommended. 12 GB VRAM is the tested target (about 11.6 GB used at 64K context). With 8 GB expect partial CPU offload and lower speed; with 16 GB or more more layers stay on the GPU. These two are guidance, not benchmarks. FirstSetup falls back to Vulkan (AMD/Intel) or CPU.
- 16 GB RAM (tested)
- About 27 GB free disk (about 24 GB download), SSD/NVMe strongly recommended because the engram file is read from disk on demand
- Node.js 22 only if you build from source

Reference numbers on RTX 3060 12 GB, 16 GB RAM, NVMe: 33 to 52 tokens/s generation with MTP speculative decoding, model load about 14 s.

## Quick start (1-click)

### Option A — Clone the repository and run `setup.bat`
```powershell
git clone https://github.com/Loverrider/cuckcode.git
cd cuckcode
.\setup.bat
```
Or simply **double-click `setup.bat`** in the cloned folder. It automatically targets the cloned directory, installs Visual C++ runtime if missing, picks the right `llama.cpp` build for your GPU (CUDA / Vulkan / CPU), downloads and SHA256-verifies the model (~24 GB, resumable), downloads `cuckCoDe.exe` from the latest GitHub Release (or builds it locally from source if Node.js 22 is installed), starts the server on `http://127.0.0.1:8080` and opens `cuckCoDe.exe`.

### Option B — Standalone installer (no Git, no Node.js)
1. Download `FirstSetup-QWEN4.bat` (and optionally `cuckCoDe.exe`) from the [latest release](https://github.com/Loverrider/cuckcode/releases/latest).
2. Check the files against `SHA256SUMS.txt` from the same release.
3. Double-click `FirstSetup-QWEN4.bat` and press Enter. If the download stops, run it again: it resumes automatically.

Useful options for both `setup.bat` and `FirstSetup-QWEN4.bat`: `-Yes` (no prompts), `-InstallDir "<install-dir>"`, `-SkipHash`, `-DryRun -Yes` (simulate). See `FirstSetup/LEGGIMI.txt` (Italian).

**SmartScreen:** `cuckCoDe.exe` is not code-signed, so Windows shows "Windows protected your PC". Verify the SHA256, then choose "More info", "Run anyway".

## Quick start (manual build from source)

```powershell
git clone https://github.com/Loverrider/cuckcode.git
cd cuckcode\cuckCoDe
npm ci
npm run build
npm run dist      # portable exe in cuckCoDe\release\
```

The model and `llama.cpp` are not stored in Git. Run `setup.bat` once (or place them under `<install-dir>` yourself), then use the launchers in the repository root:

- `start-all.cmd [project-folder]` starts the server, waits until it is ready and opens the CLI agent.
- `start-server.cmd` starts only the server (web chat at `http://127.0.0.1:8080`, OpenAI-compatible API).
- `start-agent.cmd [project-folder]` opens only the CLI agent.
- `node web-portal\server.mjs` starts the web portal on port 8088.

### CLI agent commands

`/goal`, `/plan`, `/approve`, `/code`, `/review`, `/debug`, `/ask`, `/grill-me`, `/boost`, `/compact`, `/think`, `/auto`, `/cd`, `/status`, `/save`, `/resume`, `/communication`, `/clear`, `/help`, `/exit`. Type `/help` in the CLI for descriptions.

### Vault configuration

- `CUCK_DEFAULT_VAULT`: default vault for cuckCoDe (none if unset).
- `QWEN4_VAULT`: vault used by the CLI agent.
- `CUCK_REAL_VAULT`: opt-in, enables tests/E2E against a real vault.
- Optional `<vault>/.cuckcode-vault.json` maps top-level folders to areas: `{ "areas": { "<folder>": "web|codice|agenti|ai|sicurezza|giochi" } }`.
- Running a vault's `vault-context.cjs` is opt-in: enable `vaultUseContextScript` (default off). It only runs for the global vault you explicitly approved, never for vaults discovered from a repo's `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`.

### Brave extension

Load `brave-extension/` from `brave://extensions` (Developer mode, "Load unpacked"). To build the store package: `node brave-extension/scripts/pack-store.mjs`, output in `brave-extension/store-package/` (manifest without `key`). The extension only talks to `/communication/*`; see `web-portal/communication/PROTOCOL.md`.

## Running the tests

```powershell
cd cuckCoDe; npm ci; npm run typecheck; npm test; npm run build
cd ..\agent; npm test
cd ..\web-portal; node --test test.mjs communication/test/*.test.mjs
cd ..\brave-extension; node --test test/extension.test.mjs
cd ..; node --test scripts/test/*.test.mjs
node scripts/check-hygiene.mjs
```

Use `npm.cmd` if PowerShell's ExecutionPolicy blocks `npm`. CI runs the same steps on `windows-latest`. See [CONTRIBUTING.md](CONTRIBUTING.md).

## About the model (abliterated)

The default model is `SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF` (`IQ2_S`, 12.47 GiB, plus the `engram-IQ4_NL` file, 10.73 GiB). "Abliterated" means the weights were edited to remove the model's built-in refusal behavior. It will not decline requests the original model would, so it also will not warn you about risky ones. cuckCoDe's approval prompts and command filter exist partly for this reason. If you prefer a model with its original safety tuning, use an official one from https://huggingface.co/Qwen and point the launch script at it; speed and VRAM use will differ from the numbers above.

## Security

Everything listens on `127.0.0.1`. Electron runs sandboxed with context isolation, terminal and agent commands share one command filter, tool/web/vault output is treated as untrusted data, and the web portal's mutating endpoints need a per-process token. Details and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE), Copyright (c) 2026 Loverrider.
