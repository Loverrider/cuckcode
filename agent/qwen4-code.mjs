#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execSync } from 'node:child_process';
import { DEFAULT_CONFIG } from './config.mjs';
import { c, printBanner, formatPrompt, printHelp, printTodoList } from './ui.mjs';
import { getToolSchemas, executeTool } from './tools.mjs';
import { checkServerHealth, getServerProps, estimateTokens, streamChat } from './llm.mjs';
import { MODE_META, buildSystemPrompt, buildGoalAuditPrompt, buildCommunicationHandoff } from './modes.mjs';
import {
  DEFAULT_PORTAL_URL,
  parseCommunicationArgs,
  ensurePortal,
  readToken,
  createCommClient,
  formatEvent,
  monitorSession,
  loadSummary,
  defaultRuntimeDir,
  defaultSessionsDir,
} from './communication-client.mjs';

const FALLBACK_PRESET_IDS = ['deepseek', 'gemini', 'aistudio', 'google-ai-mode', 'perplexity', 'chatgpt'];

export function needsCommunicationGoalConfirm(state) {
  return Boolean(state?.lastPlan) && state.lastPlanSource === 'communication';
}

export function createSessionState(workspace = process.cwd(), overrides = {}) {
  const config = { ...DEFAULT_CONFIG, ...overrides };
  return {
    config,
    workspace: path.resolve(workspace),
    mode: 'code',
    thinkMode: config.thinkingMode || 'auto', // 'auto' | 'on' | 'off'
    auto: config.autoApprove,
    messages: [],
    todoItems: [],
    lastPlan: null,
    lastPlanSource: null,
    stats: {
      requests: 0,
      totalTokPerSec: 0,
      lastTokPerSec: 0,
      lastPromptTokens: 0,
      lastCompletionTokens: 0,
    },
  };
}

export function resolveThinkingEnabled(state, { isGoalAudit = false, isFirstGoalTurn = false } = {}) {
  if (state.thinkMode === 'on') return true;
  if (state.thinkMode === 'off') return false;
  // AUTO mode: deep reasoning for planning/debugging/boost/audit; fast mode for routine implementation
  if (state.mode === 'boost' || state.mode === 'debug' || state.mode === 'plan' || state.mode === 'review') {
    return true;
  }
  if (state.mode === 'goal' && (isGoalAudit || isFirstGoalTurn)) {
    return true;
  }
  return false;
}

function getSessionsDir(state) {
  const dir = path.join(state.workspace, state.config.sessionsDirName);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function saveSession(state, name = 'latest') {
  const safeName = String(name || 'latest').replace(/[^a-zA-Z0-9._-]/g, '_');
  const file = path.join(getSessionsDir(state), `${safeName}.json`);
  const payload = {
    savedAt: new Date().toISOString(),
    workspace: state.workspace,
    mode: state.mode,
    thinkMode: state.thinkMode,
    auto: state.auto,
    todoItems: state.todoItems,
    lastPlan: state.lastPlan,
    lastPlanSource: state.lastPlanSource ?? null,
    messages: state.messages,
  };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  return file;
}

export function loadSession(state, name = 'latest') {
  const safeName = String(name || 'latest').replace(/[^a-zA-Z0-9._-]/g, '_');
  const file = path.join(getSessionsDir(state), `${safeName}.json`);
  if (!fs.existsSync(file)) {
    throw new Error(`Sessione non trovata: ${file}`);
  }
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.messages = Array.isArray(data.messages) ? data.messages : [];
  state.todoItems = Array.isArray(data.todoItems) ? data.todoItems : [];
  state.lastPlan = data.lastPlan || null;
  state.lastPlanSource = state.lastPlan && data.lastPlanSource ? data.lastPlanSource : null;
  if (data.mode && MODE_META[data.mode]) state.mode = data.mode;
  if (data.thinkMode) state.thinkMode = data.thinkMode;
  return file;
}

/**
 * Progressive pruning of bulky old tool outputs (> keepRecent messages from the end)
 * so huge multi-file tasks stay fast without triggering unnecessary full compactions.
 */
export function pruneOldToolOutputs(messages, keepRecent = 8) {
  let prunedCount = 0;
  const cutoff = Math.max(0, messages.length - keepRecent);
  for (let i = 0; i < cutoff; i++) {
    const m = messages[i];
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 900) {
      const firstLine = m.content.split(/\r?\n/)[0]?.slice(0, 120) || '';
      m.content = `[Output tool "${m.name}" archiviato per risparmiare contesto (${m.content.length} char) — ${firstLine}]`;
      prunedCount++;
    }
  }
  return prunedCount;
}

function dumpLosslessCheckpoint(state) {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(getSessionsDir(state), `checkpoint-${stamp}.md`);
    const lines = [
      `# Checkpoint Sessione QWEN4 CODE (${new Date().toISOString()})`,
      `Workspace: ${state.workspace}`,
      `Modalità: ${state.mode}`,
      '',
    ];
    if (state.todoItems.length > 0) {
      lines.push('## Checklist', ...state.todoItems.map((t) => `- [${t.status}] ${t.title}`), '');
    }
    lines.push('## Cronologia pre-compattazione');
    for (const m of state.messages) {
      lines.push(`### ${m.role}${m.name ? ` (${m.name})` : ''}`, m.content ?? '', ...(m.tool_calls ? [JSON.stringify(m.tool_calls)] : []), '');
    }
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    return path.relative(state.workspace, file).replace(/\\/g, '/');
  } catch {
    return null;
  }
}

export async function compactConversation(state, signal, { silent = false, activeRequest = '' } = {}) {
  if (state.messages.length < 4) {
    if (!silent) console.log(c.dim('Cronologia già breve, nessuna compattazione necessaria.'));
    return false;
  }
  // Keep the latest request or complete assistant/tool exchange available verbatim.
  let split = state.messages.length - 1;
  while (split > 0 && state.messages[split].role === 'tool') split--;
  if (split === 0) return false;
  const tail = state.messages.slice(split);
  const head = state.messages.slice(0, split);
  let start = Math.max(0, head.length - 30);
  while (start < head.length && head[start].role === 'tool') start++;
  const checkpointRel = dumpLosslessCheckpoint(state);
  if (!silent) {
    console.log(
      c.cyan(`\n🗜️  Compattazione lossless del contesto...${checkpointRel ? ` (backup: ${checkpointRel})` : ''}`)
    );
  }
  const compactPrompt = [
    {
      role: 'system',
      content:
        'Riassumi in modo denso e fedele lo stato tecnico della sessione per continuare un grande task: obiettivo, file creati/modificati con percorsi esatti, decisioni architetturali, errori risolti, test eseguiti e prossimi passi esatti. Massimo 450 parole.',
    },
    ...(start && head[0].content?.startsWith('[CONTESTO COMPATTATO') ? [head[0]] : []),
    ...head.slice(start),
    {
      role: 'user',
      content: 'Genera il riassunto operativo compatto per continuare il lavoro senza perdere alcun dettaglio critico.',
    },
  ];
  const res = await streamChat({
    config: state.config,
    messages: compactPrompt,
    tools: [],
    thinkingEnabled: false,
    signal,
    streamToStdout: false,
  });
  const summary = (res.content || '').trim();
  if (!summary) return false;
  const pointer = checkpointRel
    ? `\n\n[Backup completo pre-compattazione salvato in \`${checkpointRel}\` — leggibile con read_file se serve un dettaglio precedente.]`
    : '';
  state.messages = [
    {
      role: 'user',
      content: `[CONTESTO COMPATTATO DELLA SESSIONE PRECEDENTE]\n${summary}${pointer}${activeRequest && tail[0].content !== activeRequest ? `\nRichiesta in corso: ${activeRequest}` : ''}`,
    },
    ...tail,
  ];
  if (!silent) {
    console.log(c.green(`✔ Contesto compattato (~${estimateTokens(state.messages)} token stimati).\n`));
  }
  return true;
}

class StalledTurnError extends Error {}

async function runAgentTurn(
  state,
  userMessage,
  { askConfirm, signal, silent = false, isGoalAudit = false, isFirstGoalTurn = false }
) {
  const meta = MODE_META[state.mode] || MODE_META.code;
  const tools = getToolSchemas(meta.readOnly);

  if (userMessage) {
    state.messages.push({ role: 'user', content: userMessage });
  }

  const thinkingEnabled = resolveThinkingEnabled(state, { isGoalAudit, isFirstGoalTurn });

  let finalText = '';
  let truncatedText = '';
  let lastChunk = '';
  let stalledChunks = 0;
  let lastFailure = '';
  let identicalFailures = 0;
  for (let round = 0; ; round++) {
    if (signal?.aborted) throw new Error('Interrotto dall’utente.');

    let est = estimateTokens(state.messages);
    if (est > state.config.maxContextTokens * state.config.pruneToolThreshold) {
      const pruned = pruneOldToolOutputs(state.messages, 8);
      if (pruned) {
        if (!silent) console.log(c.dim(`  [Contesto ottimizzato: compressi ${pruned} vecchi output tool]`));
        est = estimateTokens(state.messages);
      }
    }
    if (est > state.config.maxContextTokens * state.config.compactThreshold) {
      await compactConversation(state, signal, { silent, activeRequest: userMessage });
    }

    const sysPrompt = buildSystemPrompt({
      mode: state.mode,
      workspace: state.workspace,
      todoItems: state.todoItems,
      lastPlan: state.lastPlan,
      lastPlanSource: state.lastPlanSource,
    });

    const requestMessages = [{ role: 'system', content: sysPrompt }, ...state.messages];

    const res = await streamChat({
      config: state.config,
      messages: requestMessages,
      tools,
      thinkingEnabled: !stalledChunks && (round === 0 ? thinkingEnabled : state.thinkMode === 'on'),
      signal,
      streamToStdout: !silent,
    });

    state.stats.requests++;
    state.stats.lastTokPerSec = res.tokPerSec;
    state.stats.totalTokPerSec += res.tokPerSec;
    if (res.usage) {
      state.stats.lastPromptTokens = res.usage.prompt_tokens || 0;
      state.stats.lastCompletionTokens = res.usage.completion_tokens || 0;
    }

    const assistantMsg = {
      role: 'assistant',
      content: res.content || '',
    };
    if (res.finishReason === 'length') {
      const chunk = assistantMsg.content.split('<tool_call>')[0].trim();
      stalledChunks = !chunk || chunk === lastChunk ? stalledChunks + 1 : 0;
      if (stalledChunks >= 3) throw new StalledTurnError('Il modello esaurisce i token senza produrre nuovi contenuti.');
      lastChunk = chunk;
      if (chunk) truncatedText += chunk + '\n';
      state.messages.push({ role: 'assistant', content: chunk }, {
        role: 'user', content: 'Riprendi dal punto di interruzione. Se stavi chiamando un tool, ripeti la chiamata completa in passi più piccoli. Nessuna chiamata del frammento interrotto è stata eseguita.',
      });
      continue;
    }
    if (res.toolCalls.length > 0) {
      assistantMsg.tool_calls = res.toolCalls;
    }
    state.messages.push(assistantMsg);
    finalText = truncatedText + (res.content || '');

    if (res.toolCalls.length === 0) {
      if (!silent) {
        console.log(c.dim(`  [${res.tokPerSec.toFixed(1)} tok/s · ${res.elapsedSec.toFixed(1)}s]`));
      }
      break;
    }

    truncatedText = '';
    lastChunk = '';
    stalledChunks = 0;
    const failures = [];
    for (const tc of res.toolCalls) {
      if (signal?.aborted) {
        state.messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: 'Interrotto dall’utente prima dell’esecuzione.' });
        continue;
      }
      let parsedArgs = {};
      try {
        parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch (err) {
        failures.push([tc.function.name, tc.function.arguments, err.message]);
        state.messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: `Errore parsing JSON argomenti: ${err.message}. Riprova con JSON valido.`,
        });
        continue;
      }

      const needsApproval = !state.auto && !meta.readOnly && state.mode !== 'goal';
      const result = await executeTool(tc.function.name, parsedArgs, {
        workspace: state.workspace,
        config: state.config,
        mode: state.mode,
        readOnly: meta.readOnly,
        silent,
        signal,
        confirmAction: needsApproval ? askConfirm : null,
        onTodoUpdate: (items) => {
          state.todoItems = items;
        },
      });
      if (!result.ok) failures.push([tc.function.name, tc.function.arguments, result.output]);

      state.messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: tc.function.name,
        content: result.output,
      });
    }
    const signature = failures.length === res.toolCalls.length ? JSON.stringify(failures) : '';
    identicalFailures = signature === lastFailure ? identicalFailures + 1 : 1;
    lastFailure = signature;
    if (signature && identicalFailures >= 3) throw new StalledTurnError('Gli stessi tool hanno restituito lo stesso errore per tre tentativi consecutivi.');
  }

  if (state.mode === 'plan' && finalText) {
    state.lastPlan = finalText;
    state.lastPlanSource = null;
  }

  return finalText;
}

export async function runGoalLoop(state, goalText, { askConfirm, signal, silent = false }) {
  const maxTurns = state.config.goalMaxTurns;
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 0) throw new Error('QWEN4_GOAL_MAX_TURNS deve essere un intero non negativo (0 = illimitati).');
  const prevMode = state.mode;
  const prevAuto = state.auto;
  state.mode = 'goal';
  state.auto = true;

  if (!silent) {
    console.log(c.yellow(`\n🎯 Avvio modalità /GOAL (${maxTurns ? `max ${maxTurns} cicli · ` : ''}Ctrl+C per fermare)`));
    console.log(c.dim(`   Obiettivo: ${goalText}\n`));
  }

  let audited = false;
  let completed = false;
  let lastResponse = '';
  let consecutiveErrors = 0;

  try {
    let nextPrompt =
      `OBIETTIVO /GOAL:\n${goalText}\n\n` +
      `Inizia esplorando il workspace (e consulta il Vault Obsidian con vault_search/vault_read se utile per standard architettura/UI/sicurezza), crea una checklist dettagliata con update_todo, implementa passo dopo passo e verifica tutto con test/build reali fino al completamento completo.`;

    for (let turn = 1; !maxTurns || turn <= maxTurns; turn++) {
      if (signal?.aborted) break;
      if (!silent) {
        console.log(c.gray(`\n━━━ /GOAL · Ciclo ${turn}${maxTurns ? `/${maxTurns}` : ''} ━━━`));
      }

      try {
        lastResponse = await runAgentTurn(state, nextPrompt, {
          askConfirm,
          signal,
          silent,
          isGoalAudit: audited,
          isFirstGoalTurn: turn === 1,
        });
        consecutiveErrors = 0;
      } catch (err) {
        if (signal?.aborted) break;
        if (err instanceof StalledTurnError) throw err;
        consecutiveErrors++;
        if (!silent) console.log(c.red(`\n⚠️  Errore transitorio ciclo ${turn} (${consecutiveErrors}/3): ${err.message}`));
        if (consecutiveErrors >= 3) throw err;
        await new Promise((r) => setTimeout(r, consecutiveErrors * 3000));
        continue;
      }

      saveSession(state, 'goal-latest');

      if (lastResponse.includes('<!-- GOAL_BLOCKED -->')) {
        if (!silent) console.log(c.red('\n⛔ /GOAL bloccato: intervento utente richiesto.'));
        break;
      }

      if (lastResponse.includes('<!-- GOAL_COMPLETE -->')) {
        if (!audited) {
          audited = true;
          if (!silent) console.log(c.cyan('\n🔍 Auto-audit obbligatorio prima di chiudere il /GOAL...'));
          nextPrompt = buildGoalAuditPrompt(goalText);
          continue;
        }
        completed = true;
        if (!silent) console.log(c.green('\n✅ /GOAL COMPLETATO E VERIFICATO!'));
        break;
      }

      audited = false;
      nextPrompt =
        `Obiettivo: ${goalText}\nContinua autonomamente verso il completamento del /GOAL. Aggiorna update_todo, esegui test/verifiche reali e chiudi con <!-- GOAL_COMPLETE --> solo quando tutto è verificato.`;
    }
  } finally {
    state.mode = prevMode === 'goal' ? 'code' : prevMode;
    state.auto = prevAuto;
  }

  return { completed, lastResponse };
}

function getGpuStatusLine() {
  try {
    const out = execSync(
      'nvidia-smi --query-gpu=name,memory.used,memory.total,utilization.gpu --format=csv,noheader',
      { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    return out || 'N/A';
  } catch {
    return 'N/A';
  }
}

async function printStatus(state) {
  const health = await checkServerHealth(state.config.baseUrl);
  const props = health.ok ? await getServerProps(state.config.baseUrl) : null;
  const ctxLimit = props?.default_generation_settings?.n_ctx || state.config.maxContextTokens;
  const est = estimateTokens(state.messages);
  const pct = Math.min(100, (est / ctxLimit) * 100).toFixed(1);
  const avgTps =
    state.stats.requests > 0 ? (state.stats.totalTokPerSec / state.stats.requests).toFixed(1) : '—';

  console.log(`\n${c.bold(c.cyan('Stato QWEN4 CODE'))}`);
  console.log(`  Server:       ${state.config.baseUrl} (${health.ok ? c.green('ONLINE') : c.red('OFFLINE')})`);
  console.log(`  Workspace:    ${state.workspace}`);
  console.log(`  Vault:        ${state.config.vaultPath || 'non collegato'}`);
  console.log(
    `  Modalità:     ${state.mode.toUpperCase()} | Think: ${state.thinkMode.toUpperCase()} | Auto: ${state.auto ? 'ON' : 'OFF'}`
  );
  console.log(`  Contesto:     ~${est} / ${ctxLimit} token (${pct}%) · Messaggi: ${state.messages.length}`);
  console.log(`  Velocità:     ultima ${state.stats.lastTokPerSec.toFixed(1)} tok/s · media ${avgTps} tok/s`);
  console.log(`  GPU:          ${getGpuStatusLine()}\n`);
  if (state.todoItems.length > 0) printTodoList(state.todoItems);
}

function applyCommunicationHandoff(state, loaded, target, log) {
  state.lastPlan = buildCommunicationHandoff(loaded.text, { sessionId: loaded.id, target });
  state.lastPlanSource = 'communication';
  state.mode = 'plan';
  const preview = loaded.text.split(/\r?\n/).filter(Boolean).slice(0, 8).join('\n');
  log(c.green(`\nSintesi caricata (${loaded.summaryPath}):`));
  log(c.dim(preview.length > 700 ? `${preview.slice(0, 700)}…` : preview));
  log(c.cyan('\nUsa /approve (conferma per ogni azione) oppure /goal per eseguire il piano. Fonte web NON fidata: verifica ogni passo.'));
}

export async function runCommunicationCommand(state, rest, { signal, log = console.log, fetchFn, spawnFn } = {}) {
  const root = state.config.qwen4Root;
  const sessionsDir = defaultSessionsDir(root);
  let args = parseCommunicationArgs(rest, FALLBACK_PRESET_IDS);

  if (args.sub === 'help') {
    log(c.yellow('Uso: /communication <obiettivo> [target]  ·  /communication status  ·  /communication load [id]'));
    log(c.dim('Flag: --target=<id|url> --rounds=N --every=N --semi-auto --deepthink'));
    return;
  }

  if (args.sub === 'load') {
    const loaded = loadSummary({ sessionsDir, id: args.goal || undefined });
    applyCommunicationHandoff(state, loaded, 'archivio', log);
    return;
  }

  const portalUrl = DEFAULT_PORTAL_URL;
  const portal = await ensurePortal({ portalUrl, qwen4Root: root, llamaUrl: state.config.baseUrl, fetchFn, spawnFn });
  if (portal.started) log(c.dim('Portale avviato in background.'));
  const token = readToken(defaultRuntimeDir(root));
  const client = createCommClient({ portalUrl, token, fetchFn });

  if (args.sub === 'status') {
    const st = await client.state();
    const s = st.active;
    if (s) {
      log(`Sessione attiva: ${s.id} · ${s.state} · round ${s.round}/${s.config?.maxRounds} · ${s.target?.label}`);
      log(`Cruscotto: ${portalUrl}/communication?session=${s.id}`);
    } else {
      log('Nessuna sessione attiva.');
    }
    if (st.latest) log(c.dim(`Ultima: ${st.latest.id} · ${st.latest.state} · ${st.latest.summaryPath || 'senza sintesi'}`));
    return;
  }

  // start: ora che il portale c'è, rileggi gli id reali dei preset
  const presets = await client.presets();
  args = parseCommunicationArgs(rest, presets.map((p) => p.id));
  state.mode = 'communication';
  const body = {
    goal: args.goal,
    ...(args.target ? { target: args.target } : {}),
    ...(args.customUrl ? { customUrl: args.customUrl } : {}),
    ...args.options,
    workspace: state.workspace,
    openBrowser: true,
  };
  const res = await client.start(body);
  const session = res.session;
  log(c.green(`Sessione ${session.id} avviata.`));
  log(`Target: ${session.target?.label || args.customUrl || args.target || 'deepseek'}`);
  log(`Cruscotto: ${res.dashboardUrl}`);
  log(c.dim('Ctrl+C = stacca il monitor (la sessione continua nel cruscotto).'));

  const final = await monitorSession(client, session.id, {
    signal,
    onEvent: (ev) => {
      const line = formatEvent(ev, { targetLabel: session.target?.label });
      if (line) log(line);
    },
  });
  if (final.detached) {
    log(c.yellow('La sessione continua nel cruscotto; quando la chiudi usa /communication load'));
    return;
  }
  try {
    const loaded = loadSummary({ sessionsDir, id: session.id });
    applyCommunicationHandoff(state, loaded, session.target?.label || args.target || 'custom', log);
  } catch (err) {
    log(c.yellow(`Sessione chiusa senza sintesi caricabile: ${err.message}`));
  }
}

function parseCliArgs(argv) {
  const opts = { workspace: process.cwd(), vault: null, goal: null, prompt: null, thinkMode: null, auto: null, url: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === '--workspace' || a === '-w') && argv[i + 1]) opts.workspace = argv[++i];
    else if (a === '--vault' && argv[i + 1]) opts.vault = argv[++i];
    else if (a === '--goal' && argv[i + 1]) opts.goal = argv[++i];
    else if ((a === '-p' || a === '--prompt') && argv[i + 1]) opts.prompt = argv[++i];
    else if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a === '--think') opts.thinkMode = 'on';
    else if (a === '--no-think') opts.thinkMode = 'off';
    else if (a === '--think-auto') opts.thinkMode = 'auto';
    else if (a === '--auto') opts.auto = true;
  }
  return opts;
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const overrides = {};
  if (cli.url) overrides.baseUrl = cli.url;
  if (cli.vault) overrides.vaultPath = cli.vault;
  if (cli.thinkMode !== null) overrides.thinkingMode = cli.thinkMode;
  if (cli.auto !== null) overrides.autoApprove = cli.auto;

  const state = createSessionState(cli.workspace, overrides);

  const health = await checkServerHealth(state.config.baseUrl);
  if (health.ok) {
    const props = await getServerProps(state.config.baseUrl);
    if (props?.default_generation_settings?.n_ctx) {
      state.config.maxContextTokens = props.default_generation_settings.n_ctx;
    }
  }

  // Non-interactive one-shot mode (--goal or -p)
  if (cli.goal || cli.prompt) {
    if (!health.ok) {
      console.error(c.red(`Server Qwen4 non raggiungibile su ${state.config.baseUrl}. Avvia prima start-server.cmd.`));
      process.exit(1);
    }
    const controller = new AbortController();
    process.on('SIGINT', () => controller.abort());
    if (cli.goal) {
      const { completed } = await runGoalLoop(state, cli.goal, { askConfirm: null, signal: controller.signal });
      process.exit(completed ? 0 : 2);
    } else {
      state.auto = true;
      await runAgentTurn(state, cli.prompt, { askConfirm: null, signal: controller.signal });
      process.exit(0);
    }
  }

  // Interactive REPL
  printBanner({
    workspace: state.workspace,
    baseUrl: state.config.baseUrl,
    serverOk: health.ok,
    mode: state.mode,
    thinkMode: state.thinkMode,
    auto: state.auto,
    vaultPath: state.config.vaultPath,
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let activeController = null;

  const interrupt = () => {
    if (activeController) {
      activeController.abort();
      console.log(c.yellow('\n⏹  Operazione interrotta.'));
    } else {
      console.log(c.dim('\nUsa /exit per uscire.'));
    }
  };
  process.on('SIGINT', interrupt);
  rl.on('SIGINT', interrupt);

  const askConfirm = async (question) => {
    const ans = (await rl.question(`${c.yellow('?')} ${question} ${c.dim('[s/n/a=auto] ')}`, { signal: activeController?.signal })).trim().toLowerCase();
    if (ans === 'a' || ans === 'auto') {
      state.auto = true;
      console.log(c.yellow('  Auto-approvazione attivata per questa sessione.'));
      return true;
    }
    return ans === 's' || ans === 'y' || ans === 'si' || ans === 'yes' || ans === '';
  };

  while (true) {
    const ctxPct = (estimateTokens(state.messages) / state.config.maxContextTokens) * 100;
    let line;
    try {
      line = await rl.question(
        formatPrompt({ mode: state.mode, thinkMode: state.thinkMode, auto: state.auto, ctxPct })
      );
    } catch {
      break;
    }

    const input = line.trim();
    if (!input) continue;

    // Slash commands
    if (input.startsWith('/')) {
      const [cmdRaw, ...restParts] = input.split(/\s+/);
      const cmd = cmdRaw.toLowerCase();
      const rest = restParts.join(' ').trim();

      if (cmd === '/exit' || cmd === '/quit') break;
      if (cmd === '/help') {
        printHelp();
        continue;
      }
      if (cmd === '/clear') {
        state.messages = [];
        state.todoItems = [];
        console.log(c.green('Cronologia azzerata.'));
        continue;
      }
      if (cmd === '/status' || cmd === '/stats') {
        await printStatus(state);
        continue;
      }
      if (cmd === '/think') {
        const next = rest.toLowerCase();
        if (next === 'on' || next === 'off' || next === 'auto') {
          state.thinkMode = next;
        } else {
          state.thinkMode = state.thinkMode === 'auto' ? 'on' : state.thinkMode === 'on' ? 'off' : 'auto';
        }
        console.log(`Thinking mode: ${c.cyan(state.thinkMode.toUpperCase())}`);
        continue;
      }
      if (cmd === '/vault') {
        if (!rest) {
          console.log(`Vault Obsidian attivo: ${state.config.vaultPath || 'nessuno'}`);
        } else if (fs.existsSync(rest) && fs.statSync(rest).isDirectory()) {
          state.config.vaultPath = path.resolve(rest);
          console.log(c.green(`Vault Obsidian collegato: ${state.config.vaultPath}`));
        } else {
          console.log(c.red(`Cartella Vault non trovata: ${rest}`));
        }
        continue;
      }
      if (cmd === '/auto') {
        state.auto = rest ? rest.toLowerCase() === 'on' : !state.auto;
        console.log(`Auto-approvazione: ${state.auto ? c.yellow('ON') : c.gray('OFF')}`);
        continue;
      }
      if (cmd === '/cd') {
        if (!rest) {
          console.log(`Workspace attuale: ${state.workspace}`);
        } else {
          const nextDir = path.resolve(state.workspace, rest);
          if (fs.existsSync(nextDir) && fs.statSync(nextDir).isDirectory()) {
            state.workspace = nextDir;
            console.log(c.green(`Workspace cambiato in: ${state.workspace}`));
          } else {
            console.log(c.red(`Cartella non trovata: ${nextDir}`));
          }
        }
        continue;
      }
      if (cmd === '/save') {
        const f = saveSession(state, rest || 'latest');
        console.log(c.green(`Sessione salvata: ${f}`));
        continue;
      }
      if (cmd === '/resume') {
        try {
          const f = loadSession(state, rest || 'latest');
          console.log(c.green(`Sessione caricata: ${f} (${state.messages.length} messaggi)`));
        } catch (err) {
          console.log(c.red(err.message));
        }
        continue;
      }
      if (cmd === '/compact') {
        activeController = new AbortController();
        try {
          await compactConversation(state, activeController.signal);
        } catch (err) {
          console.log(c.red(`Errore compact: ${err.message}`));
        } finally {
          activeController = null;
        }
        continue;
      }
      if (
        cmd === '/code' ||
        cmd === '/plan' ||
        cmd === '/review' ||
        cmd === '/debug' ||
        cmd === '/ask' ||
        cmd === '/grill-me' ||
        cmd === '/grill' ||
        cmd === '/boost'
      ) {
        const targetMode = cmd === '/grill-me' || cmd === '/grill' ? 'grill' : cmd.slice(1);
        state.mode = targetMode;
        if (targetMode === 'boost') {
          state.thinkMode = 'on';
        }
        console.log(c.cyan(`Modalità attiva: ${targetMode.toUpperCase()} — ${MODE_META[targetMode].description}`));
        if (!rest) continue;
        activeController = new AbortController();
        try {
          await runAgentTurn(state, rest, { askConfirm, signal: activeController.signal });
        } catch (err) {
          console.log(c.red(`\nErrore: ${err.message}`));
        } finally {
          activeController = null;
        }
        continue;
      }
      if (cmd === '/approve') {
        if (!state.lastPlan) {
          console.log(c.yellow('Nessun piano salvato. Usa prima `/plan <task>`.'));
          continue;
        }
        state.mode = 'code';
        activeController = new AbortController();
        try {
          await runAgentTurn(
            state,
            'Il piano è approvato. Eseguilo passo passo, verifica con comandi/test reali e riepiloga il risultato.',
            { askConfirm, signal: activeController.signal }
          );
        } catch (err) {
          console.log(c.red(`\nErrore: ${err.message}`));
        } finally {
          activeController = null;
        }
        continue;
      }
      if (cmd === '/communication' || cmd === '/comm') {
        activeController = new AbortController();
        try {
          await runCommunicationCommand(state, rest, { signal: activeController.signal });
        } catch (err) {
          console.log(c.red(`\nErrore /communication: ${err.message}`));
        } finally {
          activeController = null;
        }
        continue;
      }
      if (cmd === '/goal') {
        if (!rest) {
          console.log(c.yellow('Uso: /goal <descrizione completa dell’obiettivo da raggiungere>'));
          continue;
        }
        if (needsCommunicationGoalConfirm(state)) {
          const ok = await askConfirm(
            'Il piano di riferimento viene da /communication (fonte web non fidata). Avviare /goal in autonomia?'
          );
          if (!ok) {
            console.log(c.yellow('/goal annullato.'));
            continue;
          }
        }
        activeController = new AbortController();
        try {
          await runGoalLoop(state, rest, { askConfirm, signal: activeController.signal });
        } catch (err) {
          console.log(c.red(`\nErrore /goal: ${err.message}`));
        } finally {
          activeController = null;
        }
        continue;
      }

      console.log(c.yellow(`Comando sconosciuto: ${cmd}. Digita /help per la lista completa.`));
      continue;
    }

    // Normal message in active mode
    activeController = new AbortController();
    try {
      await runAgentTurn(state, input, { askConfirm, signal: activeController.signal });
    } catch (err) {
      console.log(c.red(`\nErrore: ${err.message}`));
    } finally {
      activeController = null;
    }
  }

  rl.close();
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).toLowerCase();

if (isDirectRun) {
  main().catch((err) => {
    console.error(c.red(`Errore fatale: ${err.message}`));
    process.exit(1);
  });
}
