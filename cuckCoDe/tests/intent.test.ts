// classifyUserMessage: deterministic work/question split behind the automatic /goal (no LLM, accent-insensitive, code and quotes ignored).
import { describe, expect, it } from 'vitest';
import { classifyUserMessage } from '../src/main/agent/intent';

const WORK: string[] = [
  'crea un bottone nella home',
  'Aggiungi il logout alla navbar',
  'modifica il file di configurazione',
  'cambia il colore dei pulsanti',
  'correggi il bug del login',
  'sistema la funzione di parsing',
  'fixa il crash all\'avvio',
  'implementa la ricerca full text',
  'scrivi i test per il parser',
  'riscrivi il modulo in TypeScript',
  'rifai la schermata impostazioni',
  'rifattorizza il servizio di autenticazione',
  'elimina i file temporanei',
  'rimuovi la dipendenza inutile',
  'cancella la cartella dist',
  'aggiorna le dipendenze',
  'installa eslint e configuralo',
  'configura il linter',
  'migliora le prestazioni della lista',
  'ottimizza la query',
  'compila il progetto e risolvi gli errori',
  'convertimi lo script in Python',
  'porta il progetto a Vite',
  'genera la documentazione',
  'fammi un esempio di test',
  'sposta la logica nel service',
  'rinomina la classe Foo in Bar',
  'collega il form al backend',
  'completa la funzione e finisci il refactor',
  'preparami un setup di vitest',
  'creami una pagina di login',
  'puoi aggiungere un bottone?',
  'Potresti correggere il test che fallisce?',
  'riesci a sistemare lo stile?',
  'mi fai un nuovo componente?',
  'il test fallisce, sistemalo',
  'perché il test fallisce? correggilo',
  'spiegami cosa fa questa funzione e poi riscrivila',
  'vorrei un bottone rosso in alto',
  'è tutto lento, ottimizzalo per favore',
  'create a login page',
  'add a button to the navbar',
  'fix the failing test',
  'Please implement the search',
  'can you add a button?',
  'could you refactor this module?',
  'I want to remove the legacy code',
  'why does it fail? fix it',
  'ok, now update the README',
  'AGGIUNGI UN BOTTONE',
  // a problem stated as a fact is a request to fix it
  'il bottone non funziona',
  'il login non funziona',
  'la build fallisce con un errore',
  'l\'app crasha all\'avvio',
  'il test non passa più',
  'the login page is broken',
];

const QUESTION: string[] = [
  'ciao',
  'grazie, perfetto',
  'ok',
  'buongiorno',
  'come aggiungo un bottone?',
  'come si crea un componente?',
  'perché il test fallisce?',
  'cos\'è un hook?',
  'che cos\'è TypeScript?',
  'qual è la differenza tra let e const?',
  'quali file modifichi per aggiungere il login?',
  'quando conviene rifattorizzare?',
  'dove si trova la configurazione?',
  'chi ha scritto questo modulo?',
  'quanto è veloce la query?',
  'è possibile aggiungere un plugin?',
  'si può installare senza admin?',
  'spiegami come funziona il parser',
  'spiegami come creare un componente',
  'dimmi cosa fa questa funzione',
  'descrivi l\'architettura del progetto',
  'riassumi il file README',
  'puoi spiegarmi come si configura il linter?',
  'perfetto, funziona',
  'la build è passata senza errori',
  'nessun errore nei test, grazie',
  'analizza il progetto e dimmi cosa non va',
  'c\'è un errore nel log, cosa significa?',
  'what does this function do?',
  'how do I add a button?',
  'why is the build slow?',
  'which file contains the config?',
  'explain how the parser works',
  'tell me what changed',
  'is it possible to update the cache?',
  'non modificare nulla, dimmi solo cosa vedi',
  'senza cambiare il codice, spiegami il flusso',
  'the build is green, thanks',
  'questo `crea` è una funzione',
  'guarda "aggiungi un bottone" nel testo',
  '```\nfix the bug\n```',
  'apri src/fix.ts e dimmi cosa contiene',
  '',
  '   ',
];

describe('classifyUserMessage', () => {
  it('has a table of at least 40 cases per intent', () => {
    expect(WORK.length).toBeGreaterThanOrEqual(40);
    expect(QUESTION.length).toBeGreaterThanOrEqual(40);
  });
  it.each(WORK)('work: %s', (text) => {
    expect(classifyUserMessage(text)).toBe('work');
  });
  it.each(QUESTION)('question: %j', (text) => {
    expect(classifyUserMessage(text)).toBe('question');
  });
  it('handles the tricky pairs of the spec', () => {
    expect(classifyUserMessage('come aggiungo un bottone?')).toBe('question');
    expect(classifyUserMessage('puoi aggiungere un bottone?')).toBe('work');
  });
  it('is accent-insensitive and never throws on odd input', () => {
    expect(classifyUserMessage('perche il test fallisce? correggilo')).toBe('work');
    expect(classifyUserMessage('PERCHÉ IL TEST FALLISCE?')).toBe('question');
    expect(classifyUserMessage(undefined as unknown as string)).toBe('question');
  });
});
