// Deterministic intent of a plain (non-slash) user message: is it a work request (starts as /goal) or a question / chat remark?
// Pure and LLM-free on purpose: the decision must be reproducible, never a model guess.

export type UserIntent = 'work' | 'question';

const CLITIC = '(?:mi|ti|ci|vi|lo|la|li|le|ne|gli|si|melo|mela|meli|mele|telo|tela|celo|cela|cene|mene)';
/** "genera"/"integra" + le/li would collide with the plain words "generale", "integrali". */
const SAFE_CLITIC = '(?:mi|ti|ci|lo|la|ne|gli|melo|mela|telo|tela)';

const IT_IMPERATIVES = [
  'crea', 'aggiungi', 'modifica', 'cambia', 'correggi', 'sistema', 'fixa', 'implementa', 'scrivi', 'riscrivi', 'rifai',
  'rifattorizza', 'elimina', 'rimuovi', 'cancella', 'aggiorna', 'installa', 'configura', 'migliora', 'ottimizza', 'testa',
  'compila', 'risolvi', 'debugga', 'converti', 'metti', 'sposta', 'rinomina', 'collega', 'completa', 'finisci', 'prepara',
  'imposta', 'ripara', 'applica', 'esegui', 'lancia', 'avvia', 'inserisci', 'togli', 'rendi', 'costruisci', 'sviluppa',
  'aggiusta', 'pulisci', 'fai',
];
const IT_SAFE_IMPERATIVES = ['genera', 'integra'];
const IT_INFINITIVES = [
  'creare', 'aggiungere', 'modificare', 'cambiare', 'correggere', 'sistemare', 'fixare', 'implementare', 'scrivere',
  'riscrivere', 'rifare', 'rifattorizzare', 'eliminare', 'rimuovere', 'cancellare', 'aggiornare', 'installare', 'configurare',
  'migliorare', 'ottimizzare', 'testare', 'compilare', 'risolvere', 'debuggare', 'convertire', 'mettere', 'spostare',
  'rinominare', 'collegare', 'completare', 'finire', 'preparare', 'impostare', 'riparare', 'applicare', 'eseguire', 'lanciare',
  'avviare', 'inserire', 'togliere', 'rendere', 'costruire', 'sviluppare', 'aggiustare', 'pulire',
];
const IT_SAFE_INFINITIVES = ['generare', 'integrare'];

const EN_VERBS = [
  'create', 'add', 'fix', 'implement', 'write', 'rewrite', 'refactor', 'remove', 'delete', 'update', 'upgrade', 'install',
  'configure', 'build', 'migrate', 'rename', 'optimize', 'optimise', 'generate', 'make', 'change', 'modify', 'move', 'replace',
  'run', 'convert', 'port', 'debug', 'resolve', 'deploy', 'integrate', 'complete', 'finish', 'set up', 'setup', 'implement',
];

const IT_VERB_RE = new RegExp(
  `(?<![a-z0-9])(?:` +
    [
      ...IT_IMPERATIVES.map((v) => `${v}${CLITIC}?`),
      ...IT_SAFE_IMPERATIVES.map((v) => `${v}${SAFE_CLITIC}?`),
      ...IT_INFINITIVES.map((v) => `${v.slice(0, -1)}(?:e|${CLITIC})`),
      ...IT_SAFE_INFINITIVES.map((v) => `${v.slice(0, -1)}(?:e|${SAFE_CLITIC})`),
      'fammi', 'facci', 'setup', 'port(?:a|are)(?:lo|la|li|le)?(?=[^.?!\\n]*\\s(?:a|in|su|da|verso)\\s)',
    ].join('|') +
    `)(?![a-z0-9])`,
  'g',
);

const EN_VERB_SRC = EN_VERBS.map((v) => v.replace(' ', '\\s+')).join('|');
/** English verbs are often nouns too ("the build is green"): they count only as the clause opener or after a modal / "to". */
const EN_VERB_RE = new RegExp(
  `(?:^(?:(?:please|now|just|also|then|so|ok|okay|and|first|next|finally)\\s+)*(?:${EN_VERB_SRC})(?![a-z0-9]))|` +
    `(?:(?<![a-z0-9])(?:to|please|let's|lets|should|must|need\\s+to|want\\s+to|going\\s+to|can\\s+you|could\\s+you|would\\s+you|will\\s+you|you)\\s+(?:${EN_VERB_SRC})(?![a-z0-9]))`,
);

/** "voglio un bottone rosso" / "i need a form": a stated need for something new is a work request even without a verb. */
const WANT_RE =
  /(?<![a-z0-9])(?:voglio|vorrei|mi serve|mi servirebbe|ho bisogno di|i want|i need|i'd like)\s+(?:che\s+)?(?:un|una|uno|il|lo|la|l'|i|gli|le|dei|degli|delle|nuov[oaie]|the|a|an|some)(?![a-z0-9])/;

// A problem report stated as a fact ("il login non funziona") is a request to fix it.
const PROBLEM_RE =
  /(?<![a-z0-9])(?:non\s+(?:funziona|funzionano|va|vanno|parte|partono|compila|compilano|passa|passano|si\s+avvia|si\s+apre|carica|caricano)|errore|errori|crash|crasha|crashano|bug|fallisce|falliscono|si\s+blocca|si\s+bloccano|e\s+rott[oa]|sono\s+rott[ie]|is\s+broken|are\s+broken|doesn't\s+work|does\s+not\s+work|not\s+working|fails|is\s+failing|throws)(?![a-z0-9])/g;
// ...unless the problem word is negated ("senza errori") or the user only asks for an analysis ("dimmi cosa non va").
const PROBLEM_NEGATED_BEFORE = /(?:^|[^a-z0-9])(?:senza|nessun|nessuna|zero|no|without)\s+$/;
const INSIGHT_RE = /(?<![a-z0-9])(?:dimmi|spiegami|spiega|spiegare|descrivi|analizza|analizzare|riassumi|tell me|explain|describe|analy[sz]e)(?![a-z0-9])/;

function reportsProblem(sentence: string): boolean {
  if (INSIGHT_RE.test(sentence)) return false;
  for (const m of sentence.matchAll(PROBLEM_RE)) {
    if (!PROBLEM_NEGATED_BEFORE.test(sentence.slice(0, m.index))) return true;
  }
  return false;
}

const NEGATION_BEFORE =/(?:^|[^a-z0-9])(?:non|senza|mai|not|never|without|dont|don't)\s+(?:[a-z0-9']+\s+)?$/;

const FILLER_RE = /^(?:ciao|salve|buongiorno|buonasera|hey|hi|hello|ehi|scusa|scusami|senti|dunque|allora|ok|okay|ma|beh|ah|oh)(?![a-z0-9])[\s,!.:;-]*/;
const INTERROGATIVE_RE =
  /^(?:come|perche|perch|cosa|cos'e|cos e|che|quale|quali|quando|dove|chi|quanto|quanti|quante|e possibile|si puo|what|how|why|which|where|when|who|is it|is there|are there|does|do|can i|should i)(?![a-z0-9])/;
const POLITE_RE = /(?<![a-z0-9])(?:puoi|potresti|riesci a|riusciresti a|mi fai|mi faresti|can you|could you|would you|please|per favore|per piacere)(?![a-z0-9])/;
const EXPLAIN_RE =
  /^(?:(?:mi\s+)?(?:puoi|potresti|riesci a|sapresti|can you|could you|would you|please|per favore)\s+)?(?:spiega|spiegami|spiegarmi|spiegare|dimmi|dirmi|dire|descrivi|descrivimi|descrivere|riassumi|riassumimi|riassumere|illustra|illustrami|elenca|explain|tell me|describe|summari[sz]e)(?![a-z0-9])/;
const CLAUSE_SPLIT_RE = /\s*(?:,|;|\be poi\b|\bpoi\b|\be\b|\band then\b|\bthen\b|\band\b)\s*/;
const CLAUSE_LEAD_RE = /^(?:(?:e|poi|ora|quindi|dopo|then|and|now)\s+)+/;

/** Lowercase, accent-free, quotes / code / paths / quoted text removed: what is left is what the user actually asked. */
function normalize(text: string): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/["“”][^"“”\n]*["“”]/g, ' ')
    .replace(/«[^»\n]*»/g, ' ')
    .replace(/[‘’´]/g, "'")
    .replace(/\S*[\\/]\S*/g, ' ')
    .replace(/\b[\w-]+\.[a-z]{1,5}\b/gi, ' ')
    .toLowerCase();
}

function hasActionVerb(clause: string): boolean {
  if (WANT_RE.test(clause)) return true;
  for (const m of clause.matchAll(IT_VERB_RE)) {
    if (!NEGATION_BEFORE.test(clause.slice(0, m.index))) return true;
  }
  // The English opener / modal group must also not be negated ("don't fix").
  const en = EN_VERB_RE.exec(clause);
  return Boolean(en && !NEGATION_BEFORE.test(clause.slice(0, en.index)));
}

/** A sentence that only asks for information (interrogative + "?", or an explain verb), unless it is a polite request. */
function isInformational(sentence: string, endsWithQuestion: boolean): boolean {
  if (EXPLAIN_RE.test(sentence)) return true;
  if (!endsWithQuestion || !INTERROGATIVE_RE.test(sentence)) return false;
  return !POLITE_RE.test(sentence);
}

export function classifyUserMessage(text: string): UserIntent {
  const sentences = normalize(text).match(/[^.!?\n]+[.!?]*/g) ?? [];
  for (const raw of sentences) {
    let s = raw.replace(/[.!?]+$/, '').trim();
    const endsWithQuestion = /\?\s*$/.test(raw);
    for (let prev = ''; prev !== s; ) {
      prev = s;
      s = s.replace(FILLER_RE, '').trim();
    }
    if (!s) continue;
    if (isInformational(s, endsWithQuestion)) {
      // "spiegami cosa fa e crealo": only a later clause that OPENS with an action verb turns an information request into work.
      const clauses = s.split(CLAUSE_SPLIT_RE);
      if (clauses.slice(1).some((c) => hasActionVerb(c.replace(CLAUSE_LEAD_RE, '').split(/\s+/).slice(0, 1).join(' ')))) return 'work';
      continue;
    }
    if (s.split(CLAUSE_SPLIT_RE).some(hasActionVerb)) return 'work';
    if (!endsWithQuestion && reportsProblem(s)) return 'work';
  }
  return 'question';
}
