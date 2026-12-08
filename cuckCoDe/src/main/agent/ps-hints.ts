/**
 * PowerShell 5.1 syntax hints for failing `run_command` calls.
 * Pure and non-blocking: only produces text appended to the tool output.
 */

/** Removes quoted strings / here-strings so bash constructs are only searched "outside quotes". */
function stripQuoted(text: string): string {
  return text
    .replace(/@'[\s\S]*?'@/g, '')
    .replace(/@"[\s\S]*?"@/g, '')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"`]|`[\s\S])*"/g, '""');
}

/** A bash tool name used at command position (start, or after `|`, `;`, `(`, `&`, `{`). */
function usesTool(cmd: string, name: string): RegExpMatchArray | null {
  return cmd.match(new RegExp(`(?:^|[|;(&{])\\s*${name}(?=\\s|$)`, 'i'));
}

const NOT_FOUND_RE = /CommandNotFoundException|is not recognized|non è riconosciut|non e' riconosciut/i;
const PARAM_RE = /NamedParameterNotFound|AmbiguousParameter|ParameterBindingException|parametro/i;

function notFound(out: string, name: string): boolean {
  return NOT_FOUND_RE.test(out) && new RegExp(`['"‘’“”]?\\b${name}\\b`, 'i').test(out);
}

export function powerShellHints(command: string, output: string): string[] {
  const hints: string[] = [];
  const add = (h: string): void => {
    if (hints.length < 2) hints.push(h);
  };
  const raw = command;
  const cmd = stripQuoted(command);
  const out = output;

  const hasAnd = /&&/.test(cmd);
  const hasOr = /\|\|/.test(cmd);
  if (hasAnd || hasOr || (/InvalidEndOfLine/i.test(out) && /&&|\|\|/.test(raw))) {
    const andText = 'PowerShell 5.1 non supporta `&&` né `||`: usa `cmd1; cmd2` oppure `cmd1; if ($?) { cmd2 }` (per `||`: `cmd1; if (-not $?) { cmd2 }`).';
    add(andText);
  }

  if (/<<-?\s*['"]?\w+/.test(cmd) || (/RedirectionNotSupported|MissingFileSpecification/i.test(out) && /<</.test(raw))) {
    add('`<<EOF` (heredoc) non esiste in PowerShell: usa un here-string `@\'` … `\'@` (la chiusura `\'@` deve stare a inizio riga, colonna 0), es. `@\'\ntesto\n\'@ | Set-Content file.txt`.');
  }

  if (/TerminatorExpectedAtEndOfString|MissingEndCurlyBrace|MissingEndParenthesisInExpression|MissingEndSquareBracket|UnexpectedToken.*\}|manca il carattere di terminazione|missing the terminator/i.test(out)) {
    add('Virgolette o parentesi non chiuse: chiudi ogni `\'`, `"`, `{`, `(`; per testo multi-riga usa un here-string `@\'` … `\'@`, e dentro stringhe a apici singoli raddoppia l\'apice (`\'\'`).');
  }

  if (/(?:^|[;|&(]\s*)export\s+\w+=/i.test(cmd)) {
    const m = raw.match(/export\s+(\w+)=(?:'([^']*)'|"([^"]*)"|(\S+))/);
    const v = m ? `\`$env:${m[1]} = '${m[2] ?? m[3] ?? m[4] ?? ''}'\`` : '`$env:NOME = \'valore\'`';
    add(`\`export X=1\` è bash: in PowerShell usa ${v}.`);
  }

  if (/\/dev\/null/.test(cmd)) {
    add('`/dev/null` non esiste su Windows: usa `2>$null` (stderr) o `| Out-Null` (stdout).');
  }

  const head = usesTool(cmd, 'head') || /\|\s*head\b/i.test(cmd);
  if (head && notFound(out, 'head')) {
    const n = raw.match(/\bhead\s+(?:-n\s*)?-?(\d+)/i)?.[1] ?? 'N';
    add(`\`head\` non esiste: usa \`| Select-Object -First ${n}\` (oppure \`Get-Content file -TotalCount ${n}\`).`);
  }
  if ((usesTool(cmd, 'tail') || /\|\s*tail\b/i.test(cmd)) && notFound(out, 'tail')) {
    const n = raw.match(/\btail\s+(?:-n\s*)?-?(\d+)/i)?.[1] ?? 'N';
    add(`\`tail\` non esiste: usa \`| Select-Object -Last ${n}\` oppure \`Get-Content file -Tail ${n}\`.`);
  }
  if ((usesTool(cmd, 'grep') || /\|\s*grep\b/i.test(cmd)) && notFound(out, 'grep')) {
    add('`grep` non esiste: usa `Select-String -Pattern "testo" file` (o `... | Select-String "testo"`).');
  }
  if (usesTool(cmd, 'sed') && notFound(out, 'sed')) {
    const m = raw.match(/\bsed\s+(?:-i\s+)?'s\/([^/']*)\/([^/']*)\/g?'\s+(\S+)/);
    add(
      m
        ? `\`sed\` non esiste: usa \`(Get-Content ${m[3]}) -replace '${m[1]}','${m[2]}' | Set-Content ${m[3]}\`.`
        : "`sed` non esiste: usa `(Get-Content f) -replace 'a','b' | Set-Content f` (oppure edit_file).",
    );
  }
  if (/\brm\s+-[a-z]*[rf]/i.test(cmd) && PARAM_RE.test(out)) {
    add('`rm -rf` è bash: usa `Remove-Item -Recurse -Force percorso`.');
  }
  if (/\bmkdir\s+-p\b/i.test(cmd) && PARAM_RE.test(out)) {
    add('`mkdir -p` è bash: usa `New-Item -ItemType Directory -Force percorso` (crea anche le cartelle intermedie).');
  }
  if (usesTool(cmd, 'touch') && notFound(out, 'touch')) {
    add('`touch` non esiste: usa `New-Item -ItemType File -Force file`.');
  }
  if (usesTool(cmd, 'which') && notFound(out, 'which')) {
    add('`which x` non esiste: usa `(Get-Command x).Source`.');
  }
  if (usesTool(cmd, 'wc') && notFound(out, 'wc')) {
    add('`wc -l` non esiste: usa `Get-Content file | Measure-Object -Line`.');
  }
  return hints;
}

export function formatPowerShellHints(hints: string[]): string {
  if (hints.length === 0) return '';
  return ['[SUGGERIMENTO POWERSHELL 5.1]', ...hints.map((h) => `- ${h}`)].join('\n');
}
