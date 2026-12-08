# cuckCoDe

[English](README.md) | **Italiano**

[![CI](https://github.com/Loverrider/cuckcode/actions/workflows/ci.yml/badge.svg)](https://github.com/Loverrider/cuckcode/actions/workflows/ci.yml)

cuckCoDe è un assistente di coding per Windows (Electron) che parla con un modello linguistico in esecuzione sul tuo PC tramite `llama.cpp`. Legge e modifica i file di una cartella di lavoro che scegli, esegue test e comandi dopo la tua approvazione e tiene tutto su loopback: nessun account cloud, nessuna API key. Il repository contiene anche un agente CLI senza dipendenze (`qwen4-code`), un portale web locale e un'estensione per Brave che permettono al modello locale di consultare un'IA web. La configurazione testata usa un Qwen MoE da 35B quantizzato per stare in una GPU NVIDIA con 12 GB di VRAM.

L'interfaccia di cuckCoDe è attualmente in italiano.

![cuckCoDe, tema scuro: chat con una modifica in attesa, albero file ed editor](docs/images/cuckcode-editor-dark.png)

| Tema chiaro | Pannello Modifiche (diff affiancato) |
|---|---|
| ![cuckCoDe, tema chiaro](docs/images/cuckcode-editor-light.png) | ![cuckCoDe, pannello Modifiche](docs/images/cuckcode-changes-dark.png) |

Gli screenshot usano dati demo fittizi.

## Architettura

```mermaid
flowchart LR
  subgraph PC["Il tuo PC (solo loopback)"]
    IDE["cuckCoDe<br/>IDE e agente Electron"]
    CLI["agent/<br/>CLI qwen4-code"]
    LLM["server llama.cpp<br/>127.0.0.1:8080"]
    PORTAL["web-portal<br/>127.0.0.1:8088"]
    COMM["ponte /communication"]
    EXT["brave-extension<br/>MV3"]
    VAULT[("Vault<br/>note Markdown")]
  end
  WEBAI["IA web in Brave"]
  IDE -->|API OpenAI| LLM
  CLI -->|API OpenAI| LLM
  PORTAL -->|proxy e web UI| LLM
  PORTAL --- COMM
  COMM <-->|solo /communication/*| EXT
  EXT <--> WEBAI
  CLI -->|/communication| COMM
  IDE -.->|note in sola lettura| VAULT
  CLI -.->|QWEN4_VAULT| VAULT
```

## Funzionalità

| Funzione | Cosa fa |
|---|---|
| Loop agente | Ciclo con tool per file, ricerca, git e comandi; scritture e comandi richiedono approvazione, salvo auto-approvazione attiva. |
| `/goal` | Modalità autonoma lunga: piano, checklist, implementazione, test, poi auto-audit obbligatorio prima di fermarsi. Disponibile anche nella CLI. |
| Git worktree | Crea, cambia e rimuove branch `git worktree` (`cuck/<nome>`) dalla UI per isolare il lavoro dell'agente. |
| Vault Brain | Indicizza un vault Markdown in stile Obsidian (BM25 più grafo dei link) e inietta nel prompt una piccola quantità di note rilevanti, con budget. Le note manuali sono in sola lettura; il write-back va solo in `_cuckCoDe/`. |
| Memoria a lungo termine | Salva automaticamente fix verificati (`FAIL → edit → PASS`), vincoli utente e riepiloghi cross-chat (`memory_search`, `memory_read_chat`), più Working Memory di sessione e checklist `update_todo` resiliente con ripresa `"continua"`. |
| Dettatura vocale offline | Dettatura dal microfono trascritta in locale con `whisper.cpp` su CPU, poi ripulita dal modello locale. |
| Beast Mode | Elenca le app in esecuzione, lascia che il modello locale preselezioni quelle non necessarie e le chiude solo dopo la tua conferma, per liberare RAM e VRAM. |
| Ricerca web | Tool `web_search` e `web_fetch` con protezione SSRF IPv4/IPv6; i risultati sono etichettati come dati esterni non fidati. |
| Ponte `/communication` | Il modello locale consulta un'IA web (DeepSeek, Gemini...) aperta in Brave tramite l'estensione, con cruscotto live su `http://127.0.0.1:8088/communication`. |

## Requisiti

- Windows 10 o 11, x64
- GPU NVIDIA consigliata. 12 GB di VRAM è il target testato (circa 11,6 GB usati con contesto 64K). Con 8 GB aspettati offload parziale su CPU e velocità inferiore; con 16 GB o più restano più layer su GPU. Questi due casi sono indicazioni, non benchmark. FirstSetup ripiega su Vulkan (AMD/Intel) o CPU.
- 16 GB di RAM (testato)
- Circa 27 GB liberi su disco (circa 24 GB di download); SSD/NVMe fortemente consigliato perché il file engram è letto dal disco on demand
- Node.js 22 solo se compili dai sorgenti

Numeri di riferimento su RTX 3060 12 GB, 16 GB RAM, NVMe: 33-52 token/s in generazione con MTP speculative decoding, caricamento modello circa 14 s.

## Avvio rapido (1 click)

### Opzione A — Clona il repository e apri `setup.bat`
```powershell
git clone https://github.com/Loverrider/cuckcode.git
cd cuckcode
.\setup.bat
```
Oppure fai semplicemente **doppio click su `setup.bat`** nella cartella clonata. Installa tutto direttamente nel repository clonato: runtime Visual C++ se manca, build di `llama.cpp` adatta alla tua GPU (CUDA / Vulkan / CPU), modello Qwen4 verificato con SHA256 (~24 GB, riprende se cade la linea), `cuckCoDe.exe` dall’ultima GitHub Release (o compilato automaticamente dai sorgenti se hai Node.js 22), avvia il server su `http://127.0.0.1:8080` e apre `cuckCoDe.exe`.

### Opzione B — Installer standalone (senza Git né Node.js)
1. Scarica `FirstSetup-QWEN4.bat` (e, se vuoi, `cuckCoDe.exe`) dall'[ultima release](https://github.com/Loverrider/cuckcode/releases/latest).
2. Controlla i file con `SHA256SUMS.txt` della stessa release.
3. Doppio click su `FirstSetup-QWEN4.bat` e premi Invio. Se il download si interrompe, rilancialo: riprende automaticamente.

Opzioni utili per `setup.bat` e `FirstSetup-QWEN4.bat`: `-Yes` (nessuna domanda), `-InstallDir "<install-dir>"`, `-SkipHash`, `-DryRun -Yes` (simulazione). Vedi `FirstSetup/LEGGIMI.txt`.

**SmartScreen:** `cuckCoDe.exe` non è firmato digitalmente, quindi Windows mostra "Windows ha protetto il PC". Verifica lo SHA256, poi scegli "Ulteriori informazioni", "Esegui comunque".

## Avvio rapido (build manuale dai sorgenti)

```powershell
git clone https://github.com/Loverrider/cuckcode.git
cd cuckcode\cuckCoDe
npm ci
npm run build
npm run dist      # exe portable in cuckCoDe\release\
```

Modello e `llama.cpp` non sono tracciati in Git. Esegui una volta `setup.bat` (oppure mettili tu in `<install-dir>`), poi usa i launcher nella radice:

- `start-all.cmd [cartella-progetto]` avvia il server, attende che sia pronto e apre l'agente CLI.
- `start-server.cmd` avvia solo il server (chat web su `http://127.0.0.1:8080`, API compatibile OpenAI).
- `start-agent.cmd [cartella-progetto]` apre solo l'agente CLI.
- `node web-portal\server.mjs` avvia il portale web sulla porta 8088.

### Comandi dell'agente CLI

`/goal`, `/plan`, `/approve`, `/code`, `/review`, `/debug`, `/ask`, `/grill-me`, `/boost`, `/compact`, `/think`, `/auto`, `/cd`, `/status`, `/save`, `/resume`, `/communication`, `/clear`, `/help`, `/exit`. Digita `/help` nella CLI per le descrizioni.

### Configurazione del vault

- `CUCK_DEFAULT_VAULT`: vault predefinito per cuckCoDe (nessuno se non impostata).
- `QWEN4_VAULT`: vault usato dall'agente CLI.
- `CUCK_REAL_VAULT`: opt-in, abilita test/E2E su un vault reale.
- `<vault>/.cuckcode-vault.json` (facoltativo) associa le cartelle di primo livello alle aree: `{ "areas": { "<cartella>": "web|codice|agenti|ai|sicurezza|giochi" } }`.
- L'esecuzione di `vault-context.cjs` è opt-in: attiva `vaultUseContextScript` (default off). Parte solo per il vault globale approvato esplicitamente, mai per vault scoperti dal `CLAUDE.md`, `AGENTS.md` o `GEMINI.md` di un repository.

### Estensione Brave

Carica `brave-extension/` da `brave://extensions` (Modalità sviluppatore, "Carica estensione non pacchettizzata"). Per il pacchetto store: `node brave-extension/scripts/pack-store.mjs`, output in `brave-extension/store-package/` (manifest senza `key`). L'estensione parla solo con `/communication/*`; vedi `web-portal/communication/PROTOCOL.md`.

## Eseguire i test

```powershell
cd cuckCoDe; npm ci; npm run typecheck; npm test; npm run build
cd ..\agent; npm test
cd ..\web-portal; node --test test.mjs communication/test/*.test.mjs
cd ..\brave-extension; node --test test/extension.test.mjs
cd ..; node --test scripts/test/*.test.mjs
node scripts/check-hygiene.mjs
```

Usa `npm.cmd` se la ExecutionPolicy di PowerShell blocca `npm`. La CI esegue gli stessi passi su `windows-latest`. Vedi [CONTRIBUTING.md](CONTRIBUTING.md) (in inglese).

## Sul modello (abliterated)

Il modello predefinito è `SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF` (`IQ2_S`, 12,47 GiB, più il file `engram-IQ4_NL`, 10,73 GiB). "Abliterated" significa che i pesi sono stati modificati per rimuovere il comportamento di rifiuto integrato del modello. Non rifiuta richieste che il modello originale rifiuterebbe, quindi non ti avvisa nemmeno su quelle rischiose. Le approvazioni e il filtro comandi di cuckCoDe esistono anche per questo. Se preferisci un modello con la taratura di sicurezza originale, usa uno ufficiale da https://huggingface.co/Qwen e punta lo script di avvio a quello; velocità e uso di VRAM saranno diversi dai numeri sopra.

## Sicurezza

Tutto ascolta su `127.0.0.1`. Electron gira in sandbox con context isolation, i comandi del terminale e dell'agente passano dallo stesso filtro, l'output di tool/web/vault è trattato come dato non fidato e gli endpoint mutanti del portale web richiedono un token per processo. Dettagli e come segnalare una vulnerabilità: [SECURITY.md](SECURITY.md) (in inglese).

## Licenza

[MIT](LICENSE), Copyright (c) 2026 Loverrider.
