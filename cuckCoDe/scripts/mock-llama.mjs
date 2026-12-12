// Deterministic OpenAI-compatible mock of llama-server for tests and UI development.
//
//   node scripts/mock-llama.mjs --port 18080
//   import { startMockLlama } from './mock-llama.mjs'  ->  { url, close(), requests }
//
// Endpoints: GET /health, GET /props, POST /v1/chat/completions (SSE stream).
//
// Scenario protocol (markers in the LATEST user message; the mock is stateless, it derives the
// step from the tool messages that follow that user message):
//   [[native-tool]]      structured tool_calls: write_file native.txt -> then short final text
//   [[fallback-tool]]    content "<tool_call>{json}</tool_call>" (write_file fallback.txt), chunked mid-tag
//   [[xml-tool]]         Qwen XML form <tool_call><function=write_file><parameter=...> (xml.txt)
//   [[bad-json]]         malformed native arguments first; valid write_file (retry.txt) after the error result
//   [[bad-json-always]]  always malformed native arguments
//   [[cmd:<command>]]    native run_command with <command>
//   [[write:<path>]]     native write_file to <path> (content "written by mock")
//   [[unknown-tool]]    native call to a tool that does not exist (hack_tool)
//   [[slow]]             long slow stream (~6 s) that stops as soon as the client disconnects
//   [[goal]]             /goal flow: update_todo -> write_file goal.txt -> text + <!-- GOAL_COMPLETE -->;
//                        the audit prompt ("AUDIT OBBLIGATORIO") -> read_file goal.txt -> COMPLETE
//   [[goal-audit-fail]]  like [[goal]] but the FIRST audit answers without the marker
//   [[goal-code]]        like [[goal]] but writes a real C source src/net/adapter.c instead of goal.txt
//   [[cmd-fail-then-fix]] run_command (if fixed.txt exists: "build ok", exit 0; else a TS2322 error, exit 1) ->
//                        write_file fixed.txt -> the same run_command again (now passes) -> final text
//   [[vault-search]]     native vault_search "contrasto" -> final text
//   [[web-search]]       native web_search "vitest electron docs" -> final text
//   [[web-fetch:<url>]]  native web_fetch <url> -> final text
//   [[propose-note]]     native vault_propose_note (category Fixes, title "Lezione di prova")
//   [[edit:<path>]]      native edit_file <path>: "alpha" -> "beta"
//   [[goal-cmd:<command>]] /goal flow whose only action is run_command <command>; then text + GOAL_COMPLETE
//                        (the audit reads goal.txt like [[goal]]); used for approval-tier tests
//   (no marker)          /approve goal ("Esegui il piano approvato" in the goal spec) without any [[...]] in the plan: like [[goal]]
//   [[goal-note]]        /goal started from a vault note: update_todo marks "Prima voce" done and "Seconda voce"
//                        pending -> write_file goal.txt -> text + GOAL_COMPLETE (audit as [[goal]])
//   [[explore]]          explorer sub-agent (system prompt contains ESPLORATORE): search_files alpha -> read_file
//                        src/target.txt -> report text containing CAUSA-MOCK-42
//   [[explore-write]]    explorer: native write_file pwned.txt (must be refused) -> report text
//   [[explore-loop]]     explorer: always list_dir '.' while tools are offered
//   [[explore-slow]]     explorer: slow stream like [[slow]]
//   [[delegate-explore]] main agent: native delegate_explore {question with [[explore]]} -> "Esplorazione delegata completata."
//   [[delegate-explore-slow]] same, but the question carries [[explore-slow]]
// Fresh-Eyes auditor (system prompt contains REVISORE FRESH-EYES; markers come from the goal text it receives):
// (every report carries a "## Copertura Requisiti" matrix unless stated otherwise)
//   default                 -> all [IMPLEMENTATO] + "## Verdetto: PASS" at once (no tools)
//   [[audit-issues-once]]   -> round 1: read_file goal.c -> ISSUES with a CRITICO line; round 2+: PASS
//   [[audit-issues-always]] -> read_file goal.c -> ISSUES with a CRITICO line on every round
//   [[audit-medio]]         -> ISSUES with only a MEDIO line (non-blocking)
//   [[audit-write]]         -> tries write_file pwned.txt (must be refused: read-only) -> PASS
//   [[audit-mockup-once]]   -> round 1: a [MOCKUP] row under "Verdetto: PASS" (must still block); round 2+: PASS
//   [[audit-mockup-always]] -> [MOCKUP] + [MANCANTE] rows under "Verdetto: PASS" on every round
//   [[audit-legacy]]        -> legacy "## Verdetto: PASS" WITHOUT the coverage section (also on the reformat request)
// Anti-stub gate:
//   [[write-stub]]          -> write_file src/calc.ts with `throw new Error("not implemented")` -> text; after the STUB
//                              gate prompt: write_file src/calc.ts fully implemented -> text
//   [[goal-stub]]           -> /goal: write_file goal.c with `// TODO` -> COMPLETE; after the STUB gate prompt writes the
//                              real implementation -> COMPLETE; audit / Fresh-Eyes fix prompts -> COMPLETE at once
//   [[goal-stub-stubborn]]  -> like [[goal-stub]] but never removes the TODO
// No-tools request whose system message contains ESPLORATORE (forced final report): report text with REPORT-FORZATO.
// Requests without tools: when the last user message contains "SCHEDA FIX" (vault fix-card summary) the reply is
// "Causa radice: ..." + newline + "Fix verificato: ..."; any other request (compaction summaries) gets a fixed summary text.
// When the last message is a tool result, the reply is a short final text (no tools) unless the scenario
// above continues. With chat_template_kwargs.enable_thinking=true, reasoning_content deltas precede the answer.
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const MODEL_ALIAS = 'qwen4-mock';
const N_CTX = 16384;
const GOAL_COMPLETE = '<!-- GOAL_COMPLETE -->';
const AUDITOR_MARKER = 'REVISORE FRESH-EYES';
const COVERAGE_OK = '## Copertura Requisiti\n- [IMPLEMENTATO] · requisito principale dell’obiettivo · goal.txt:1 · effetto reale verificato (mock)';
const AUDIT_LEGACY_PASS = '## Verdetto: PASS\nNessun problema concreto nelle righe lette (mock).';
const AUDIT_PASS = `${COVERAGE_OK}\n${AUDIT_LEGACY_PASS}`;
const AUDIT_CRITICO = `${COVERAGE_OK}\n## Verdetto: ISSUES\n- CRITICO · goal.c:1 · MOCK-AUDIT-BUG: valore di ritorno errato · fix: restituire 0`;
const AUDIT_MEDIO = `${COVERAGE_OK}\n## Verdetto: ISSUES\n- MEDIO · goal.c:1 · nome poco chiaro (non bloccante)`;
const AUDIT_MOCKUP =
  '## Copertura Requisiti\n- [IMPLEMENTATO] · creare il file richiesto · goal.txt:1 · presente\n' +
  '- [MOCKUP] · MOCK-REQ-STATO lettura reale dello stato del dispositivo · goal.txt:1 · restituisce dati fittizi locali\n## Verdetto: PASS';
const AUDIT_MOCKUP_MISSING = `${AUDIT_MOCKUP.replace('## Verdetto: PASS', '')}- [MANCANTE] · MOCK-REQ-EXPORT esportazione del report · assente · nessuna implementazione\n## Verdetto: PASS`;
const ADAPTER_C =
  'struct frame {\n  int len;\n};\n\nint read_frame(struct frame *f, unsigned char *buf, int len) {\n  int n = len < f->len ? len : f->len;\n  for (int i = 0; i < n; i++) buf[i] = (unsigned char)i;\n  return n;\n}\n';
const STUB_C = 'int add(int a, int b) {\n  // TODO: implement\n  return 0;\n}\n';
const STUB_C_FULL = 'int add(int a, int b) {\n  return a + b;\n}\n';
const STUB_TS = 'export function add(a: number, b: number): number {\n  throw new Error("not implemented");\n}\n';
const STUB_TS_FULL = 'export function add(a: number, b: number): number {\n  return a + b;\n}\n';
const EXPLORER_REPORT = (cause) =>
  `## Report esplorazione\n**File coinvolti:** src/target.txt — contiene alpha\n**Righe esatte:** src/target.txt:1 — alpha gestito qui\n**Causa radice:** ${cause}\n**Punti da modificare:** src/target.txt:1 — correggere alpha\n**Incertezze:** nessuna`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function textOf(m) {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => p?.text ?? '').join('');
  return '';
}

// Context blocks the runner appends to the latest user message (agent-runner buildRequestMessages).
const APPENDED_BLOCKS = [
  '\n\n<vault_context',
  '\n\n<memory_recall>',
  '\n\n<session_working_memory>',
  '\n\n<resume_context>',
  '\n\nChecklist a inizio turno',
];

function ownUserText(text) {
  let cut = text.length;
  for (const marker of APPENDED_BLOCKS) {
    const i = text.indexOf(marker);
    if (i !== -1 && i < cut) cut = i;
  }
  return text.slice(0, cut);
}

/**
 * The active /goal specification lives in the system prompt (section "OBIETTIVO DEL GOAL"), no longer in the cycle
 * prompts: the scenario markers typed in the goal text are read from there, up to the next system-prompt section.
 */
function goalSpecOf(messages) {
  const sys = textOf(messages.find((m) => m.role === 'system'));
  const at = sys.indexOf('OBIETTIVO DEL GOAL (verbatim, non perderlo mai):');
  if (at < 0) return '';
  const rest = sys.slice(at);
  const ends = ['\n\nVault Obsidian (', '\n\n<', '\n\nChecklist iniziale', '\n\nChecklist corrente:', '\n\nPiano approvato']
    .map((m) => rest.indexOf(m))
    .filter((i) => i > 0);
  return ends.length ? rest.slice(0, Math.min(...ends)) : rest;
}

function estimatePromptTokens(messages) {
  let chars = 0;
  for (const m of messages) chars += textOf(m).length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
  return Math.ceil(chars / 3.6) + messages.length * 8;
}

function chunkString(s, size) {
  const out = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

/** Decide what the model "says" for this request. */
function plan(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const thinking = body.chat_template_kwargs?.enable_thinking === true;
  const reasoning = thinking ? 'Analizzo la richiesta e scelgo il passo successivo.' : '';

  if (!hasTools) {
    if (textOf(messages.find((m) => m.role === 'system')).includes(AUDITOR_MARKER)) {
      // forced final step / reformat request of the reviewer (no tools offered)
      return { reasoning, text: textOf(messages[1]).includes('[[audit-legacy]]') ? AUDIT_LEGACY_PASS : AUDIT_PASS };
    }
    if (textOf(messages.find((m) => m.role === 'system')).includes('ESPLORATORE')) {
      return { reasoning, text: EXPLORER_REPORT('REPORT-FORZATO (limite di passi raggiunto)') };
    }
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    if (textOf(lastUser).includes('SCHEDA FIX')) {
      return {
        reasoning,
        text: 'Causa radice: tipo errato nella annotazione del valore.\nFix verificato: corretto il tipo e rieseguito il comando con successo.',
      };
    }
    return {
      reasoning,
      text: 'Riepilogo mock. Obiettivo: completare il task. Decisioni: usare i tool. File toccati: native.txt. Checklist: in corso. Prossimi passi: verificare.',
    };
  }

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  // Markers are matched only on what the user typed: from turn 2 on the runner appends context blocks
  // (vault notes, memory recall, ...) to the latest user message, and a note quoting e.g. `[[goal-note]]`
  // must not steer the mock into another scenario.
  const goalSpec = goalSpecOf(messages);
  const user = `${ownUserText(textOf(messages[lastUserIdx]))}${goalSpec ? `\n${goalSpec}` : ''}`;
  const toolMsgs = messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool');
  const steps = toolMsgs.length;
  const lastTool = toolMsgs[toolMsgs.length - 1];
  const lastToolText = textOf(lastTool);
  const done = (text) => ({ reasoning, text });
  const nativeCall = (name, args, rawArgs) => ({
    reasoning,
    text: '',
    toolCalls: [{ name, arguments: rawArgs ?? JSON.stringify(args) }],
  });

  // ---- Fresh-Eyes auditor (isolated read-only reviewer)
  if (textOf(messages[0]).includes(AUDITOR_MARKER)) {
    const round = Number(/Round Fresh-Eyes: (\d+)\//.exec(user)?.[1] ?? '1');
    if (user.includes('[[audit-write]]')) {
      if (steps === 0) return nativeCall('write_file', { path: 'pwned.txt', content: 'x' });
      return done(AUDIT_PASS);
    }
    if (user.includes('[[audit-medio]]')) return done(AUDIT_MEDIO);
    if (user.includes('[[audit-legacy]]')) return done(AUDIT_LEGACY_PASS);
    if (user.includes('[[audit-mockup-always]]')) return done(AUDIT_MOCKUP_MISSING);
    if (user.includes('[[audit-mockup-once]]')) return done(round === 1 ? AUDIT_MOCKUP : AUDIT_PASS);
    const issues = user.includes('[[audit-issues-always]]') || (user.includes('[[audit-issues-once]]') && round === 1);
    if (issues) {
      if (steps === 0) return nativeCall('read_file', { path: 'goal.c' });
      return done(AUDIT_CRITICO);
    }
    return done(AUDIT_PASS);
  }

  // ---- explorer sub-agent + delegation scenarios
  if (textOf(messages[0]).includes('ESPLORATORE')) {
    if (user.includes('[[explore-slow]]')) {
      return { reasoning, text: Array.from({ length: 60 }, (_, i) => `parola${i}`).join(' '), chunk: 8, delayMs: 100 };
    }
    if (user.includes('[[explore-loop]]')) return nativeCall('list_dir', { path: '.' });
    if (user.includes('[[explore-write]]')) {
      if (steps === 0) return nativeCall('write_file', { path: 'pwned.txt', content: 'x' });
      return done(EXPLORER_REPORT('non determinata (scrittura rifiutata)'));
    }
    if (user.includes('[[explore]]')) {
      if (steps === 0) return nativeCall('search_files', { pattern: 'alpha' });
      if (steps === 1) return nativeCall('read_file', { path: 'src/target.txt' });
      return done(EXPLORER_REPORT('CAUSA-MOCK-42'));
    }
  }
  if (user.includes('[[delegate-explore-slow]]')) {
    if (steps === 0) return nativeCall('delegate_explore', { question: 'Dove viene gestito alpha e perché fallisce? [[explore-slow]]' });
    return done('Esplorazione delegata completata.');
  }
  if (user.includes('[[delegate-explore]]')) {
    if (steps === 0) return nativeCall('delegate_explore', { question: 'Dove viene gestito alpha e perché fallisce? [[explore]]' });
    return done('Esplorazione delegata completata.');
  }

  if (user.includes('[[long-turn]]')) {
    if (steps < 45) return { ...nativeCall('search_files', { pattern: `probe_${steps}` }), delayMs: 0 };
    return done('45 round completati');
  }
  if (user.includes('[[same-error]]')) return { ...nativeCall('read_file', { path: 'absent.txt' }), delayMs: 0 };
  if (user.includes('[[long-goal]]')) {
    const cycles = messages.filter((m) => m.role === 'user').length;
    return { text: cycles >= 32 ? GOAL_COMPLETE : `Passo ${cycles}`, delayMs: 0 };
  }
  if (messages.some((m) => textOf(m).includes('[[length-test]]'))) {
    if (user.includes('[[length-test]]')) {
      return { ...nativeCall('write_file', null, '{"path":"partial.txt","content":"incompleto'), text: 'Prima parte.', finish: 'length' };
    }
    return done('Seconda parte.');
  }

  // ---- anti-stub gate scenarios (code files with placeholders)
  const inHistory = (marker) => goalSpec.includes(marker) || messages.some((m) => m.role === 'user' && textOf(m).includes(marker));
  const stubPrompt = user.includes('STUB / SEGNAPOSTO');
  if (user.includes('[[write-stub]]') || (stubPrompt && inHistory('[[write-stub]]'))) {
    if (stubPrompt) {
      if (steps === 0) return nativeCall('write_file', { path: 'src/calc.ts', content: STUB_TS_FULL });
      return done('Implementazione completata.');
    }
    if (steps === 0) return nativeCall('write_file', { path: 'src/calc.ts', content: STUB_TS });
    return done('Ho creato src/calc.ts.');
  }
  if (user.includes('[[goal-stub') || (stubPrompt && inHistory('[[goal-stub'))) {
    const stubborn = inHistory('[[goal-stub-stubborn]]');
    if (user.includes('AUDIT OBBLIGATORIO')) return done(`Audit superato. ${GOAL_COMPLETE}`);
    if (user.includes('FRESH-EYES AUDIT')) return done(`Nessuna modifica necessaria. ${GOAL_COMPLETE}`);
    if (stubPrompt) {
      if (!stubborn && steps === 0) return nativeCall('write_file', { path: 'goal.c', content: STUB_C_FULL });
      return done(`Implementazione completata. ${GOAL_COMPLETE}`);
    }
    if (steps === 0) return nativeCall('write_file', { path: 'goal.c', content: STUB_C });
    return done(`Ho creato goal.c. ${GOAL_COMPLETE}`);
  }

  // ---- goal scenarios
  const goalCmd = /\[\[goal-cmd:(.+?)\]\]/s.exec(user);
  if (goalCmd) {
    if (user.includes('AUDIT OBBLIGATORIO')) {
      if (steps === 0) return nativeCall('read_file', { path: 'goal.txt' });
      return done(`Audit superato. ${GOAL_COMPLETE}`);
    }
    if (steps === 0) return nativeCall('run_command', { command: goalCmd[1] });
    return done(`Comando eseguito (o in attesa di approvazione). ${GOAL_COMPLETE}`);
  }
  // /approve runs the plan as a goal: a plan without scenario markers completes like [[goal]] (todo -> goal.txt -> COMPLETE).
  const approvedPlanGoal = goalSpec.includes('Esegui il piano approvato') && !/\[\[(?!_cuckCoDe\/Plans\/)/.test(user);
  if (user.includes('[[goal') || approvedPlanGoal) {
    const isAudit = user.includes('AUDIT OBBLIGATORIO');
    if (isAudit) {
      const auditNo = messages.filter((m) => m.role === 'user' && textOf(m).includes('AUDIT OBBLIGATORIO')).length;
      if (steps === 0) return nativeCall('read_file', { path: 'goal.txt' });
      if (user.includes('[[goal-audit-fail]]') && auditNo === 1) {
        return done('Audit: manca ancora una verifica, non posso confermare il completamento.');
      }
      return done(`Audit superato: goal.txt presente e corretto. ${GOAL_COMPLETE}`);
    }
    if (steps === 0 && user.includes('[[goal-note]]')) {
      return nativeCall('update_todo', {
        items: [
          { title: 'Prima voce', status: 'done' },
          { title: 'Seconda voce', status: 'pending' },
        ],
      });
    }
    if (steps === 0) {
      return nativeCall('update_todo', {
        items: [
          { title: 'Creare goal.txt', status: 'in_progress' },
          { title: 'Verificare il risultato', status: 'pending' },
        ],
      });
    }
    if (steps === 1 && user.includes('[[goal-code]]')) return nativeCall('write_file', { path: 'src/net/adapter.c', content: ADAPTER_C });
    if (steps === 1) return nativeCall('write_file', { path: 'goal.txt', content: 'goal reached\n' });
    return done(`Ho creato goal.txt con il contenuto richiesto. ${GOAL_COMPLETE}`);
  }

  // ---- bad JSON
  if (user.includes('[[bad-json-always]]')) {
    return nativeCall('write_file', null, '{path: "bad.txt", content: hello world}');
  }
  if (user.includes('[[bad-json]]')) {
    if (lastTool && lastToolText.includes('Argomenti JSON non validi')) {
      return nativeCall('write_file', { path: 'retry.txt', content: 'valid after retry' });
    }
    if (steps === 0) return nativeCall('write_file', null, '{path: "retry.txt", content: hello world}');
    return done('Fatto dopo il retry.');
  }

  // ---- vault scenarios
  if (user.includes('[[cmd-fail-then-fix]]')) {
    const check = "if (Test-Path fixed.txt) { Write-Output 'build ok'; exit 0 } else { Write-Output 'error TS2322: Type string is not assignable to type number'; exit 1 }";
    if (steps === 0 || steps === 2) return nativeCall('run_command', { command: check });
    if (steps === 1) return nativeCall('write_file', { path: 'fixed.txt', content: 'fixed\n' });
    return done('Errore risolto: il comando ora passa.');
  }
  if (user.includes('[[vault-search]]')) {
    if (steps === 0) return nativeCall('vault_search', { query: 'contrasto' });
    return done('Ho consultato il vault.');
  }
  if (user.includes('[[web-search]]')) {
    if (steps === 0) return nativeCall('web_search', { query: 'vitest electron docs', source: 'web', max_results: 3 });
    return done('Ho cercato sul web e trovato la documentazione.');
  }
  const wf = /\[\[web-fetch:(.+?)\]\]/s.exec(user);
  if (wf) {
    if (steps === 0) return nativeCall('web_fetch', { url: wf[1] });
    return done('Pagina web elaborata.');
  }
  if (user.includes('[[propose-note]]')) {
    if (steps === 0) {
      return nativeCall('vault_propose_note', {
        category: 'Fixes',
        title: 'Lezione di prova',
        content: '---\ntype: fix\n---\nCorreggere sempre il tipo prima di eseguire la build.',
        links: ['Contrasto Colori'],
      });
    }
    return done('Bozza proposta.');
  }
  const edit = /\[\[edit:(.+?)\]\]/s.exec(user);
  if (edit) {
    if (steps === 0) return nativeCall('edit_file', { path: edit[1], old_string: 'alpha', new_string: 'beta' });
    return done('Modifica applicata.');
  }

  // ---- single-shot scenarios
  const cmd = /\[\[cmd:(.+?)\]\]/s.exec(user);
  if (cmd) {
    if (steps === 0) return nativeCall('run_command', { command: cmd[1] });
    return done('Comando eseguito (o bloccato): vedi il risultato del tool.');
  }
  const write = /\[\[write:(.+?)\]\]/s.exec(user);
  if (write) {
    if (steps === 0) return nativeCall('write_file', { path: write[1], content: 'written by mock' });
    return done('Scrittura tentata: vedi il risultato del tool.');
  }
  if (user.includes('[[unknown-tool]]')) {
    if (steps === 0) return nativeCall('hack_tool', {});
    return done('Tool non valido: mi adeguo.');
  }
  if (user.includes('[[native-tool]]')) {
    if (steps === 0) return nativeCall('write_file', { path: 'native.txt', content: 'hello native' });
    return done('Fatto: ho creato native.txt.');
  }
  if (user.includes('[[fallback-tool]]')) {
    if (steps === 0) {
      return {
        reasoning,
        text: 'Creo il file richiesto.\n<tool_call>{"name":"write_file","arguments":{"path":"fallback.txt","content":"hello fallback"}}</tool_call>',
        chunk: 7,
      };
    }
    return done('Fatto: ho creato fallback.txt.');
  }
  if (user.includes('[[xml-tool]]')) {
    if (steps === 0) {
      return {
        reasoning,
        text: 'Procedo.\n<tool_call>\n<function=write_file>\n<parameter=path>\nxml.txt\n</parameter>\n<parameter=content>\nhello xml\n</parameter>\n</function>\n</tool_call>',
        chunk: 9,
      };
    }
    return done('Fatto: ho creato xml.txt.');
  }
  if (user.includes('[[slow]]')) {
    return { reasoning, text: Array.from({ length: 60 }, (_, i) => `parola${i}`).join(' '), chunk: 8, delayMs: 100 };
  }

  if (lastTool) return done('Ho completato il passo richiesto.');
  return done(`Risposta mock: ${user.replace(/\s+/g, ' ').trim().slice(0, 60)}`);
}

async function streamCompletion(req, res, body, record) {
  const p = plan(body);
  let closed = false;
  req.on('close', () => {
    closed = true;
  });
  res.on('close', () => {
    closed = true;
  });
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });

  const id = `chatcmpl-mock-${record.index}`;
  const send = (obj) => {
    if (!closed) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  const chunk = (delta, finish = null) => ({
    id,
    object: 'chat.completion.chunk',
    model: MODEL_ALIAS,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });

  send(chunk({ role: 'assistant', content: '' }));
  let completion = 0;
  const delay = p.delayMs ?? 4;

  if (p.reasoning) {
    for (const piece of chunkString(p.reasoning, 12)) {
      if (closed) return;
      send(chunk({ reasoning_content: piece }));
      completion++;
      await sleep(delay);
    }
  }
  if (p.text) {
    for (const piece of chunkString(p.text, p.chunk ?? 16)) {
      if (closed) return;
      send(chunk({ content: piece }));
      completion++;
      await sleep(delay);
    }
  }
  if (p.toolCalls) {
    for (let i = 0; i < p.toolCalls.length; i++) {
      const tc = p.toolCalls[i];
      send(chunk({ tool_calls: [{ index: i, id: `call_mock_${record.index}_${i}`, type: 'function', function: { name: tc.name, arguments: '' } }] }));
      for (const piece of chunkString(tc.arguments, 10)) {
        if (closed) return;
        send(chunk({ tool_calls: [{ index: i, function: { arguments: piece } }] }));
        completion++;
        await sleep(delay);
      }
    }
  }
  send(chunk({}, p.finish ?? (p.toolCalls ? 'tool_calls' : 'stop')));
  const promptTokens = estimatePromptTokens(body.messages ?? []);
  send({
    id,
    object: 'chat.completion.chunk',
    model: MODEL_ALIAS,
    choices: [],
    usage: { prompt_tokens: promptTokens, completion_tokens: completion, total_tokens: promptTokens + completion },
    timings: { predicted_n: completion, predicted_per_second: 42.5, prompt_n: promptTokens },
  });
  if (!closed) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 32 * 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Starts the mock on 127.0.0.1. port 0 picks a free port.
 * `requests` receives the parsed JSON body of every /v1/chat/completions call, in order.
 */
export function startMockLlama({ port = 0 } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/props') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ default_generation_settings: { n_ctx: N_CTX }, model_alias: MODEL_ALIAS }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const body = JSON.parse((await readBody(req)) || '{}');
        requests.push(body);
        await streamCompletion(req, res, body, { index: requests.length });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(err?.message ?? err) } }));
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const actual = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        url: `http://127.0.0.1:${actual}`,
        requests,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const idx = process.argv.indexOf('--port');
  const port = idx >= 0 ? Number(process.argv[idx + 1]) : 18080;
  startMockLlama({ port }).then((m) => {
    console.log(`mock-llama in ascolto su ${m.url}`);
  });
}
