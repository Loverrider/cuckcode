const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
  bgDark: '\x1b[48;5;236m',
};

export const c = {
  bold: (s) => `${ANSI.bold}${s}${ANSI.reset}`,
  dim: (s) => `${ANSI.dim}${s}${ANSI.reset}`,
  gray: (s) => `${ANSI.gray}${s}${ANSI.reset}`,
  red: (s) => `${ANSI.red}${s}${ANSI.reset}`,
  green: (s) => `${ANSI.green}${s}${ANSI.reset}`,
  yellow: (s) => `${ANSI.yellow}${s}${ANSI.reset}`,
  blue: (s) => `${ANSI.blue}${s}${ANSI.reset}`,
  cyan: (s) => `${ANSI.cyan}${s}${ANSI.reset}`,
  white: (s) => `${ANSI.white}${s}${ANSI.reset}`,
};

export function printBanner({ workspace, baseUrl, serverOk, mode, thinkMode, auto, vaultPath }) {
  const line = c.gray('─'.repeat(72));
  console.log('');
  console.log(line);
  console.log(
    `  ${c.bold(c.cyan('QWEN4 CODE'))} ${c.dim('· Agente di Coding Locale (64K Context · Grandi Task /goal)')}`
  );
  console.log(line);
  console.log(`  ${c.dim('Workspace:')}  ${c.white(workspace)}`);
  console.log(`  ${c.dim('Vault:')}      ${vaultPath ? c.cyan(vaultPath) : c.gray('non collegato')}`);
  console.log(
    `  ${c.dim('Server:')}     ${baseUrl}  ${serverOk ? c.green('● ONLINE') : c.red('● OFFLINE (avvia start-server.cmd)')}`
  );
  console.log(
    `  ${c.dim('Stato:')}      Modalità ${c.bold(c.yellow(mode.toUpperCase()))} | Think ${thinkMode === 'on' ? c.green('ON') : thinkMode === 'auto' ? c.cyan('AUTO') : c.gray('OFF')} | Auto ${auto ? c.yellow('ON') : c.gray('OFF')}`
  );
  console.log(
    `  ${c.dim('Comandi:')}    ${c.cyan('/goal')} ${c.cyan('/plan')} ${c.cyan('/code')} ${c.cyan('/review')} ${c.cyan('/debug')} ${c.cyan('/grill-me')} ${c.cyan('/boost')} ${c.cyan('/communication')} ${c.cyan('/compact')} ${c.cyan('/think')} ${c.cyan('/help')}`
  );
  console.log(line);
  console.log('');
}

export function formatPrompt({ mode, thinkMode, auto, ctxPct }) {
  const modeColor =
    mode === 'goal'
      ? c.yellow
      : mode === 'plan'
        ? c.blue
        : mode === 'review'
          ? c.cyan
          : mode === 'debug'
            ? c.red
            : c.green;
  const badge = modeColor(`[${mode.toUpperCase()}]`);
  const flags = [];
  if (thinkMode === 'on') flags.push(c.green('think:on'));
  else if (thinkMode === 'auto') flags.push(c.dim('think:auto'));
  if (auto) flags.push(c.yellow('auto'));
  if (typeof ctxPct === 'number' && ctxPct > 0) {
    const pctStr = `${Math.min(100, Math.round(ctxPct))}%`;
    flags.push(ctxPct > 75 ? c.red(`ctx:${pctStr}`) : c.dim(`ctx:${pctStr}`));
  }
  const suffix = flags.length ? ` ${c.gray('(')}${flags.join(c.gray('·'))}${c.gray(')')}` : '';
  return `${badge}${suffix} ${c.bold('>')} `;
}

export function printToolHeader(name, summary) {
  const icons = {
    read_file: '📄',
    write_file: '📝',
    edit_file: '✏️ ',
    list_dir: '📁',
    search_files: '🔎',
    run_command: '⚡',
    update_todo: '☑️ ',
    vault_search: '🧠',
    vault_read: '📚',
  };
  const icon = icons[name] || '🔧';
  console.log(`\n${c.gray('┌─')} ${icon} ${c.bold(c.cyan(name))} ${c.dim(summary || '')}`);
}

export function printToolFooter(ok, message) {
  const tag = ok ? c.green('OK') : c.red('ERR');
  const preview = message ? ` ${c.dim(message)}` : '';
  console.log(`${c.gray('└─')} ${tag}${preview}`);
}

export function printTodoList(items) {
  if (!Array.isArray(items) || items.length === 0) return;
  console.log(`\n${c.bold(c.cyan('📋 Checklist attività:'))}`);
  for (const item of items) {
    const st = item.status || 'pending';
    const mark =
      st === 'done'
        ? c.green('✔')
        : st === 'in_progress'
          ? c.yellow('▶')
          : st === 'failed'
            ? c.red('✖')
            : c.gray('○');
    const title = st === 'done' ? c.dim(item.title) : st === 'in_progress' ? c.bold(item.title) : item.title;
    console.log(`   ${mark} ${title}`);
  }
  console.log('');
}

export function printCompactDiff(target, replacement, maxLines = 18) {
  const oldLines = String(target).split(/\r?\n/);
  const newLines = String(replacement).split(/\r?\n/);
  let shown = 0;
  for (const l of oldLines) {
    if (shown >= maxLines) {
      console.log(c.gray('   ... (diff troncato)'));
      return;
    }
    console.log(c.red(`   - ${l}`));
    shown++;
  }
  for (const l of newLines) {
    if (shown >= maxLines) {
      console.log(c.gray('   ... (diff troncato)'));
      return;
    }
    console.log(c.green(`   + ${l}`));
    shown++;
  }
}

export function printHelp() {
  console.log(`
${c.bold(c.cyan('Modalità di lavoro:'))}
  ${c.yellow('/goal <obiettivo>')}   Modalità autonoma stile Antigravity /goal:
                       esplora → pianifica → implementa → testa → auto-audit
                       fino al completamento reale (Ctrl+C per interrompere).
  ${c.blue('/plan <richiesta>')}    Modalità pianificazione (sola lettura): produce un
                       piano operativo dettagliato prima di modificare file.
  ${c.green('/approve')}             Esegue l'ultimo piano creato con /plan.
  ${c.green('/code')}                Torna alla modalità coding interattiva standard.
  ${c.cyan('/review [percorso]')}   Revisione codice, bug, edge case e sicurezza.
  ${c.red('/debug <errore>')}      Debugging scientifico: riproduci → causa radice → fix.
  ${c.white('/ask <domanda>')}       Domande sulla codebase in sola lettura.
  ${c.yellow('/grill-me <idea>')}     Intervista interattiva per chiarire architettura e requisiti.
  ${c.cyan('/boost <task>')}        Attiva Thinking ON + analisi profonda e verifica rigorosa.
  ${c.yellow('/communication <obiettivo> [target]')}
                       Consulenza con un'IA web in Brave + verdetti di Qwen4
                       (default DeepSeek; cruscotto su http://127.0.0.1:8088/communication).
  ${c.yellow('/communication status')}   Sessione attiva e ultima sessione.
  ${c.yellow('/communication load [id]')} Carica la sintesi di una sessione chiusa come piano.

${c.bold(c.cyan('Controllo contesto, modello e sessione:'))}
  ${c.cyan('/compact')}             Riassume la conversazione per liberare contesto.
  ${c.cyan('/think [on|off]')}      Attiva/disattiva ragionamento esteso Qwen4 (OFF = più veloce).
  ${c.cyan('/auto [on|off]')}       Auto-approva scrittura file e comandi sicuri.
  ${c.cyan('/cd <cartella>')}       Cambia directory workspace attiva.
  ${c.cyan('/status')}              Stato server Qwen4, uso contesto, velocità tok/s e VRAM.
  ${c.cyan('/save [nome]')}         Salva la sessione corrente in .qwen4-sessions/.
  ${c.cyan('/resume [nome]')}       Riprende una sessione salvata.
  ${c.cyan('/clear')}               Azzera la cronologia della chat.
  ${c.cyan('/exit')}                Esce da QWEN4 CODE.
`);
}
