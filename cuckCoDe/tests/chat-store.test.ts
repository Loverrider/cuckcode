import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ChatStore,
  DEFAULT_TITLE,
  TITLE_MAX,
  cleanTitle,
  deriveTitle,
  isValidChatId,
  newChatId,
  normalizeProjectKey,
  projectDirName,
  repairDanglingToolCalls,
  type ChatFile,
} from '../src/main/services/chat-store';
import { makeTempDir, removeDir } from './helpers/harness';

const dirs: string[] = [];
function tempDir(prefix = 'cuck-chatstore'): string {
  const d = makeTempDir(prefix);
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
});

function sampleChat(overrides: Partial<ChatFile> = {}): ChatFile {
  const now = Date.now();
  return {
    version: 1,
    id: overrides.id ?? newChatId(now),
    projectRoot: overrides.projectRoot ?? 'C:\\repo\\alpha',
    title: overrides.title ?? 'Titolo di prova',
    titleCustom: overrides.titleCustom ?? false,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    messages: overrides.messages ?? [
      { role: 'user', content: 'ciao' },
      { role: 'assistant', content: 'risposta' },
    ],
    ui: overrides.ui ?? [
      { id: 'u1', kind: 'user', ts: now, text: 'ciao', mode: 'code' },
      { id: 'a1', kind: 'assistant', ts: now + 1, text: 'risposta', reasoning: '', streaming: false, thinking: true, tokPerSec: 40 },
    ],
    todos: overrides.todos ?? [],
    lastPlan: overrides.lastPlan ?? null,
    planReady: overrides.planReady ?? false,
    goal: overrides.goal ?? null,
    compactions: overrides.compactions ?? 0,
  };
}

describe('deriveTitle & cleanTitle', () => {
  it('strips leading, mid-message, and trailing slash commands and [[wikilinks]], collapses whitespace', () => {
    expect(deriveTitle('/goal   [[goal]]   sistema   il\n  login')).toBe('sistema il login');
    expect(deriveTitle('/plan [[Spec Auth]] scrivi il piano')).toBe('scrivi il piano');
    expect(deriveTitle('/grill-me   nuovo   modulo   di   cache')).toBe('nuovo modulo di cache');
    expect(deriveTitle('Aggiorna [[Button]] e [[Token]] in css')).toBe('Aggiorna e in css');
    expect(deriveTitle('fammi questa feature /plan')).toBe('fammi questa feature');
    expect(deriveTitle('controlla [[Spec]] /review il modulo')).toBe('controlla il modulo');
    expect(deriveTitle('leggi https://example.com/plan')).toBe('leggi https://example.com/plan');
  });

  it('truncates to max 60 characters with ellipsis', () => {
    const long = 'a'.repeat(100);
    const title = deriveTitle(long);
    expect(title.length).toBeLessThanOrEqual(TITLE_MAX);
    expect(title.endsWith('…')).toBe(true);
  });

  it('falls back to "Nuova chat" for empty, whitespace or bare slash inputs', () => {
    expect(deriveTitle('')).toBe(DEFAULT_TITLE);
    expect(deriveTitle('   \n\t  ')).toBe(DEFAULT_TITLE);
    expect(deriveTitle(null)).toBe(DEFAULT_TITLE);
    expect(deriveTitle(undefined)).toBe(DEFAULT_TITLE);
    expect(deriveTitle('/plan')).toBe(DEFAULT_TITLE);
    expect(deriveTitle('/review   ')).toBe(DEFAULT_TITLE);
  });

  it('keeps the wikilink name when the entire message is just a wikilink', () => {
    expect(deriveTitle('[[Contrasto e Tipografia]]')).toBe('Contrasto e Tipografia');
  });

  it('cleanTitle trims and rejects empty titles', () => {
    expect(cleanTitle('  Titolo   pulito \n ')).toBe('Titolo pulito');
    expect(() => cleanTitle('   ')).toThrow(/vuoto/);
  });
});

describe('project key hashing and chat IDs', () => {
  it('normalizes project keys case-insensitively on win32 and hashes to 12 hex chars', () => {
    const k1 = normalizeProjectKey('C:\\Users\\Dev\\MyRepo\\', 'win32');
    const k2 = normalizeProjectKey('c:/users/dev/myrepo', 'win32');
    expect(k1).toBe(k2);
    expect(projectDirName('C:\\Users\\Dev\\MyRepo', 'win32')).toBe(projectDirName('c:\\users\\dev\\myrepo\\', 'win32'));
    expect(projectDirName('C:\\Users\\Dev\\MyRepo', 'win32')).toMatch(/^[0-9a-f]{12}$/);
    expect(projectDirName('C:\\Users\\Dev\\RepoA', 'win32')).not.toBe(projectDirName('C:\\Users\\Dev\\RepoB', 'win32'));
  });

  it('newChatId produces time-sortable valid ids and rejects unsafe ids', () => {
    const a = newChatId(1_700_000_000_000);
    const b = newChatId(1_700_000_005_000);
    expect(a < b).toBe(true);
    expect(isValidChatId(a)).toBe(true);
    expect(isValidChatId(b)).toBe(true);
    for (const bad of ['', '../evil', 'a/b', 'a\\b', '.hidden', 'ab']) {
      expect(isValidChatId(bad)).toBe(false);
    }
  });
});

describe('ChatStore persistence', () => {
  it('saves atomically per-project, loads full state, and keeps no leftover .tmp files', async () => {
    const chatsDir = tempDir();
    const store = new ChatStore(chatsDir);
    const rootA = path.join(chatsDir, 'projA');
    const rootB = path.join(chatsDir, 'projB');
    const chatA = sampleChat({
      projectRoot: rootA,
      title: 'Chat A',
      todos: [{ id: 't1', title: 'Passo 1', status: 'done' }],
      lastPlan: '1. Fai X',
      planReady: true,
      compactions: 2,
    });
    const chatB = sampleChat({ projectRoot: rootB, title: 'Chat B' });

    await store.save(chatA);
    await store.save(chatB);

    const dirA = store.dirFor(rootA);
    const dirB = store.dirFor(rootB);
    expect(dirA).not.toBe(dirB);
    expect(path.basename(dirA)).toBe(projectDirName(rootA));
    expect(fs.readdirSync(dirA)).toEqual([`${chatA.id}.json`]);

    const loaded = await store.load(rootA, chatA.id);
    expect(loaded).toEqual(chatA);
    expect(await store.list(rootA)).toHaveLength(1);
    expect(await store.list(rootB)).toHaveLength(1);
  });

  it('orders chats newest updatedAt first, renames without changing order (even same-length title), and deletes', async () => {
    const chatsDir = tempDir();
    const store = new ChatStore(chatsDir);
    const root = 'C:\\proj\\order';
    const c1 = sampleChat({ id: newChatId(1_700_000_001_000), projectRoot: root, title: 'AAA', updatedAt: 1000 });
    const c2 = sampleChat({ id: newChatId(1_700_000_002_000), projectRoot: root, title: 'BBB', updatedAt: 3000 });
    const c3 = sampleChat({ id: newChatId(1_700_000_003_000), projectRoot: root, title: 'CCC', updatedAt: 2000 });
    await store.save(c1);
    await store.save(c2);
    await store.save(c3);

    expect((await store.list(root)).map((c) => c.id)).toEqual([c2.id, c3.id, c1.id]);

    // Same byte length rename immediately after list() must invalidate cache and preserve updatedAt order
    await store.rename(root, c1.id, 'ZZZ');
    const afterRename = await store.list(root);
    expect(afterRename.map((c) => c.id)).toEqual([c2.id, c3.id, c1.id]);
    expect(afterRename.find((c) => c.id === c1.id)?.title).toBe('ZZZ');
    expect((await store.load(root, c1.id)).titleCustom).toBe(true);

    await store.delete(root, c2.id);
    expect(await store.exists(root, c2.id)).toBe(false);
    expect((await store.list(root)).map((c) => c.id)).toEqual([c3.id, c1.id]);
  });

  it('skips corrupt, mismatched, or stray .tmp files without crashing', async () => {
    const chatsDir = tempDir();
    const store = new ChatStore(chatsDir);
    const root = 'C:\\proj\\corrupt';
    const good = sampleChat({ projectRoot: root, title: 'Valida' });
    await store.save(good);

    const dir = store.dirFor(root);
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not valid json', 'utf8');
    fs.writeFileSync(path.join(dir, 'wrong-schema.json'), JSON.stringify({ version: 99, id: 'wrong-schema' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'mismatch.json'), JSON.stringify({ ...good, id: 'other-id-123' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'leftover.json.abcd1234.tmp'), '{}', 'utf8');

    const listed = await store.list(root);
    expect(listed.map((c) => c.id)).toEqual([good.id]);
    await expect(store.load(root, 'broken')).rejects.toThrow(/non valido/);
    await expect(store.load(root, 'missing-chat')).rejects.toThrow(/non trovata/);
  });

  it('repairDanglingToolCalls fills synthetic results for unanswered calls only', () => {
    const repaired = repairDanglingToolCalls([
      { role: 'user', content: 'fai X' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          { id: 'c2', type: 'function', function: { name: 'write_file', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'ok' },
      { role: 'user', content: 'prosegui' },
    ]);
    expect(repaired).toHaveLength(5);
    expect(repaired[3]).toMatchObject({ role: 'tool', tool_call_id: 'c2', name: 'write_file' });
    expect(repaired[4]).toEqual({ role: 'user', content: 'prosegui' });
  });
});
