# cuckCoDe

[English](README.md) | **Italiano**

[![CI](https://github.com/Loverrider/cuckcode/actions/workflows/ci.yml/badge.svg)](https://github.com/Loverrider/cuckcode/actions/workflows/ci.yml)

cuckCoDe è un assistente di coding per Windows (Electron) che parla con un modello linguistico in esecuzione sul tuo PC tramite `llama.cpp`. Legge e modifica i file di una cartella di lavoro che scegli, esegue test e comandi dopo la tua approvazione e tiene tutto su loopback: nessun account cloud, nessuna API key. La configurazione testata usa un Qwen MoE da 35B quantizzato per stare in una GPU NVIDIA con 12 GB di VRAM.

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
    LLM["server llama.cpp<br/>127.0.0.1:8080"]
    STT["whisper.cpp<br/>dettatura vocale offline"]
    VAULT[("Vault<br/>note Markdown")]
  end
  IDE -->|API OpenAI| LLM
  IDE -->|CLI locale| STT
  IDE -.->|note in sola lettura| VAULT
```

## Funzionalità

| Funzione | Cosa fa |
|---|---|
| Loop agente | Ciclo con tool per file, ricerca, git e comandi; scritture e comandi richiedono approvazione, salvo auto-approvazione attiva. |
| `/goal` | Modalità autonoma lunga: piano, checklist, implementazione, test, poi auto-audit obbligatorio prima di fermarsi. Ogni richiesta di lavoro (modifica, crea, correggi, implementa...) parte da sola come `/goal` (deterministico, nessuna chiamata extra al modello); domande e `/ask`, `/plan`, `/review` restano risposte normali. `/approve` esegue il piano approvato come goal; `continua` riprende un goal non finito. |
| Git worktree | Crea, cambia e rimuove branch `git worktree` (`cuck/<nome>`) dalla UI per isolare il lavoro dell'agente. |
| Vault Brain | Indicizza un vault Markdown in stile Obsidian (BM25 più grafo dei link, ricerca ibrida opzionale con embedding locali) e inietta nel prompt una piccola quantità di note rilevanti, con budget. Le note manuali non vengono mai modificate: memoria, hub di progetto (con i comandi che hanno verificato ogni progetto), piani, report dei goal, fix e decisioni verificate sono scritti come note collegate solo in `_cuckCoDe/`, con un livello di fiducia (utente / verificato / modello), e le modifiche fatte in Obsidian vengono rilette. |
| Memoria a lungo termine | Salva automaticamente fix verificati (`FAIL → edit → PASS`), vincoli utente e riepiloghi cross-chat (`memory_search`, `memory_read_chat`), più Working Memory di sessione e checklist `update_todo` resiliente con ripresa `"continua"`. |
| Dettatura vocale offline | Dettatura dal microfono trascritta in locale con `whisper.cpp` su CPU, poi ripulita dal modello locale. |
| Beast Mode | Elenca le app in esecuzione, lascia che il modello locale preselezioni quelle non necessarie e le chiude solo dopo la tua conferma, per liberare RAM e VRAM. |
| Ricerca web | Tool `web_search` e `web_fetch` con protezione SSRF IPv4/IPv6; i risultati sono etichettati come dati esterni non fidati. |

## Requisiti

- Windows 10 o 11, x64
- GPU NVIDIA consigliata. 12 GB di VRAM è il target testato (circa 11,6 GB usati con contesto 64K). Con 8 GB aspettati offload parziale su CPU e velocità inferiore; con 16 GB o più restano più layer su GPU. Questi due casi sono indicazioni, non benchmark. FirstSetup ripiega su Vulkan (AMD/Intel) o CPU.
- 16 GB di RAM (testato)
- Da 25 a 50 GB liberi su disco a seconda del modello (circa 26 GB per `qwen4-iq3`); SSD/NVMe fortemente consigliato perché il file engram è letto dal disco on demand
- Node.js 22 solo se compili dai sorgenti

Numeri di riferimento su RTX 3060 12 GB, 16 GB RAM, NVMe: 33-52 token/s in generazione con MTP speculative decoding, caricamento modello circa 14 s.

## Avvio rapido (1 click)

### Opzione A — Clona il repository e apri `setup.bat`
```powershell
git clone https://github.com/Loverrider/cuckcode.git
cd cuckcode
.\setup.bat
```
Oppure fai semplicemente **doppio click su `setup.bat`** nella cartella clonata. Installa tutto direttamente nel repository clonato: runtime Visual C++ se manca, build di `llama.cpp` adatta alla tua GPU (CUDA / Vulkan / CPU), **ti chiede quale modello vuoi**, scarica e verifica con SHA256 quel modello e il modello di embedding per il vault (riprende se cade la linea), `cuckCoDe.exe` dall’ultima GitHub Release (o compilato automaticamente dai sorgenti se hai Node.js 22), avvia il server (porta 8080, o la prima libera fino alla 8099) e apre `cuckCoDe.exe`.

### Opzione B — Installer standalone (senza Git né Node.js)
1. Scarica `FirstSetup-QWEN4.bat` (e, se vuoi, `cuckCoDe.exe`) dall'[ultima release](https://github.com/Loverrider/cuckcode/releases/latest).
2. Controlla i file con `SHA256SUMS.txt` della stessa release.
3. Doppio click su `FirstSetup-QWEN4.bat` e premi Invio. Se il download si interrompe, rilancialo: riprende automaticamente.

Opzioni utili per `setup.bat` e `FirstSetup-QWEN4.bat`: `-Model <nome>` (salta la domanda), `-Yes` (nessuna domanda), `-InstallDir "<install-dir>"`, `-SkipHash`, `-SkipEmbed`, `-DryRun -Yes` (simulazione: mostra file, dimensioni e manifest). Tutti i dettagli sono in `FirstSetup/LEGGIMI.txt`.

**Quale modello?** Dopo aver letto scheda video e RAM, il setup stampa un elenco numerato e segna il consigliato. Premi Invio per accettarlo, scrivi un numero, oppure scrivi un modello qualsiasi di Hugging Face. Con `-Yes` usa il modello già installato, o il consigliato.

| N. | Id | Modello | File | Memoria necessaria (RAM + VRAM) | Consigliato con |
|----|----|---------|------|---------------------------------|-----------------|
| 1 | `qwen4-iq2` | IQ2_S (GSQ-RCO) | 12,47 + 10,73 GiB | circa 17 GB | GPU da 8 GB + 16 GB di RAM, oppure solo CPU |
| 2 | `qwen4-iq3` | IQ3_XXS (GSQ-RCO) | 14,47 + 10,73 GiB | circa 19 GB | GPU da 12 GB + 16 GB di RAM, GPU da 8 GB + 32 GB di RAM |
| 3 | `qwen4-ud-iq4xs` | UD-IQ4_XS (Unsloth Dynamic) | 19,11 + 10,73 GiB | circa 24 GB | GPU da 16 GB + 16 GB di RAM |
| 4 | `qwen4-ud-q4km` | UD-Q4_K_M (Unsloth Dynamic) | 22,04 + 10,73 GiB | circa 27 GB | GPU da 12 GB + 32 GB di RAM |
| 5 | `qwen4-ud-q4kxl` | UD-Q4_K_XL (Unsloth Dynamic) | 23,02 + 10,73 GiB | circa 28 GB | un Q4_K_M un po' più preciso (+1 GB) |
| 6 | `qwen4-ud-q5kxl` | UD-Q5_K_XL (Unsloth Dynamic) | 25,93 + 14,31 GiB | circa 30 GB | GPU da 16 GB + 32 GB di RAM |
| 7 | `qwen4-ud-q6kxl` | UD-Q6_K_XL (Unsloth Dynamic) | 28,36 + 20,27 GiB | circa 33 GB | GPU da 24 GB + 32 GB di RAM |

**Come sceglie il consigliato.** Il setup somma RAM e VRAM, tolti circa 5 GB di RAM per Windows e cuckCoDe e 1 GB di VRAM per il desktop. A un modello Qwen4 serve in memoria il file principale più circa 4,5 GB per la cache e per una quota della seconda parte (la tabella PLE, letta dal disco quando serve); a qualsiasi altro modello servono tutti i suoi file. Il consigliato è il modello più grande che ci sta e che lascia al massimo 13 GB di pesi nella RAM di sistema: oltre, a ogni token legge troppi dati dalla RAM e la generazione rallenta molto. Accanto a ogni modello l'elenco dice se ci sta sul tuo PC. Se ne scegli uno che non ci sta, il setup ti avvisa e chiede conferma prima di scaricarlo (con `-Yes` avvisa e continua).

`-Model` (o il testo che scrivi) accetta: un numero, un id del catalogo, `IQ2_S` / `IQ3_XXS` / `UD-IQ4_XS` / `UD-Q4_K_M` / `UD-Q4_K_XL` / `UD-Q5_K_XL` / `UD-Q6_K_XL`, `utente/repo`, `utente/repo:QUANT` (per esempio `SC117/Qwen4-35B-A3B-abliterated-UD-GGUF:UD-Q3_K_XL`), un link `https://huggingface.co/utente/repo`, oppure il link di un file `.gguf`. Per un modello di Hugging Face il setup legge l'elenco dei file del repo e l'intestazione GGUF (pochi MiB) per capire architettura, contesto massimo e se ha MTP, poi scarica in `models\hf\<utente>__<repo>\<variante>\`. Se manca la seconda parte, per Qwen4-35B-A3B la aggiunge da solo; per qualsiasi altro modello si ferma con un messaggio chiaro. `-Quant IQ2_S` / `-Quant IQ3_XXS` restano come scorciatoie.

**Cosa scrive il setup.** `models\installed-model.json` (il manifest: id, nome, alias, file con SHA256, shard, MTP, contesto, porta) viene scritto solo quando tutti i file sono completi e verificati. `start-server.ps1` lo legge, così usa i file e le opzioni giusti per il modello scelto. In un clone si usa lo `start-server.ps1` del repository così com'è, senza mai sovrascriverlo.

**Hai già qualcosa installato?** Rilanciare il setup ripara il modello installato e non cambia modello da solo. Legge la build di `llama.cpp` e, se non è la b13030, la sostituisce con una copia pulita (la vecchia cartella resta come `llama.cpp.bak-<data>`); chiude, o ti chiede di chiudere, un `llama-server` che usa la cartella da sostituire; tiene un server già attivo con lo stesso modello, lo riavvia se il modello è diverso, e usa la prima porta libera da 8080 a 8099 se un altro programma occupa la porta. Dopo averne fatto una copia, corregge solo poche chiavi di `%APPDATA%\cuckCoDe\settings.json` (`qwenRoot`, `serverUrl`, `startScript`, `modelQuant`) e stampa ogni modifica. Aggiorna `cuckCoDe.exe` se la release è più nuova (il vecchio resta come `cuckCoDe-<versione>.bak.exe`), avvisa se la cartella è dentro OneDrive e chiude con un riepilogo e con la dimensione delle cartelle in `models\` che il modello scelto non usa più (non cancella nulla).

**Controllare cosa parte:** `.\start-server.ps1 -ShowCommand` stampa il comando di `llama-server` (un argomento per riga) e termina senza avviare niente. `-Model <file.gguf>` avvia un file preciso. Senza manifest, `start-server.ps1` si comporta esattamente come prima (`-Quant IQ2_S|IQ3_XXS`, default `IQ2_S`). Accetta anche `-CtxSize`, `-CacheRamMiB` (default 2048) e `-ReasoningBudget`.

Il setup scarica anche `Qwen3-Embedding-0.6B-Q8_0.gguf` in `models\embed\` per la ricerca ibrida nel vault (`-SkipEmbed` per saltarlo); la ricerca si attiva dal pannello Vault.

**SmartScreen:** `cuckCoDe.exe` non è firmato digitalmente, quindi Windows mostra "Windows ha protetto il PC". Verifica lo SHA256, poi scegli "Ulteriori informazioni", "Esegui comunque".

## Avvio rapido (build manuale dai sorgenti)

```powershell
git clone https://github.com/Loverrider/cuckcode.git
cd cuckcode\cuckCoDe
npm ci
npm run build
npm run dist      # exe portable in cuckCoDe\release\
```

Modello e `llama.cpp` non sono tracciati in Git. Esegui una volta `setup.bat` (oppure mettili tu in `<install-dir>`), poi avvia il server con `start-server.cmd` (oppure apri direttamente `cuckCoDe.exe` che gestisce `start-server.ps1` automaticamente su `http://127.0.0.1:8080`).

### Configurazione del vault

- `CUCK_DEFAULT_VAULT`: vault predefinito per cuckCoDe (nessuno se non impostata).
- `CUCK_REAL_VAULT`: opt-in, abilita test/E2E su un vault reale.
- `<vault>/.cuckcode-vault.json` (facoltativo) associa le cartelle di primo livello alle aree: `{ "areas": { "<cartella>": "web|codice|agenti|ai|sicurezza|giochi" } }`.
- L'esecuzione di `vault-context.cjs` è opt-in: attiva `vaultUseContextScript` (default off). Parte solo per il vault globale approvato esplicitamente, mai per vault scoperti dal `CLAUDE.md`, `AGENTS.md` o `GEMINI.md` di un repository.

## Eseguire i test

```powershell
cd cuckCoDe; npm ci; npm run typecheck; npm test; npm run build
cd ..; node scripts/check-hygiene.mjs
```

Usa `npm.cmd` se la ExecutionPolicy di PowerShell blocca `npm`. La CI esegue gli stessi passi su `windows-latest`. Vedi [CONTRIBUTING.md](CONTRIBUTING.md) (in inglese).

## Sul modello (abliterated)

Il catalogo del setup usa `SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF` (`IQ3_XXS`, 14,47 GiB, oppure `IQ2_S`, 12,47 GiB, più il file `engram-IQ4_NL`, 10,73 GiB) e `SC117/Qwen4-35B-A3B-abliterated-UD-GGUF` (da `UD-IQ4_XS` a `UD-Q6_K_XL`); quello consigliato dipende da GPU e RAM. "Abliterated" significa che i pesi sono stati modificati per rimuovere il comportamento di rifiuto integrato del modello. Non rifiuta richieste che il modello originale rifiuterebbe, quindi non ti avvisa nemmeno su quelle rischiose. Le approvazioni e il filtro comandi di cuckCoDe esistono anche per questo. Se preferisci un modello con la taratura di sicurezza originale, usa uno ufficiale da https://huggingface.co/Qwen e punta lo script di avvio a quello; velocità e uso di VRAM saranno diversi dai numeri sopra.

## Sicurezza

Tutto ascolta su `127.0.0.1`. Electron gira in sandbox con context isolation, i comandi del terminale e dell'agente passano dallo stesso filtro e l'output di tool/web/vault è trattato come dato non fidato. Dettagli e come segnalare una vulnerabilità: [SECURITY.md](SECURITY.md) (in inglese).

## Licenza

[MIT](LICENSE), Copyright (c) 2026 Loverrider.
