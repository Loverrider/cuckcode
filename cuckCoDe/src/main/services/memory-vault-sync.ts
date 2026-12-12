// MemoryVaultSync: keeps the linked, trust-labelled memory notes under <vault>/_cuckCoDe/ in step with memory.json, both ways.
//   app -> Obsidian: renders 00 - cuckCoDe.md, Preferenze.md and Projects/<Nome>.md (atomic, only when the content changed);
//   Obsidian -> app: before every rewrite, edits the user made to the fact lines are read back (deleted / edited / added / moved).
// Only the whitelisted managed notes are ever written (writeManagedNote); the user's own notes are never touched.
import fsp from 'node:fs/promises';
import type { MemoryFact } from '../../shared/types';
import {
  assignHubNames,
  contentHash,
  hubRel,
  parseEditable,
  planIngest,
  renderedBlockIds,
  renderMoc,
  renderPreferences,
  renderProjectHub,
  stripUpdatedLine,
  type NotesIndexView,
} from '../vault/memory-notes';
import { dateStamp } from '../vault/writeback';
import { MEMORY_MOC_REL, MEMORY_PREFS_REL, removeLegacyMemoryMirror, resolveInVault, writeManagedNote } from '../vault/vault-paths';
import { sameProject } from './chat-store';
import type { MemoryService, VaultNoteRecord } from './memory-service';

export interface VaultSyncView {
  root: string | null;
  writable: boolean;
  index: NotesIndexView | null;
}

export interface MemoryVaultSyncOptions {
  /** Debounce before a scheduled run (default 1000 ms). */
  debounceMs?: number;
  now?: () => Date;
}

interface Target {
  rel: string;
  kind: 'prefs' | 'hub';
  projectRoot: string | null;
}

const AREA_MOC_RE = /^00\s*-/;

export class MemoryVaultSync {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private lastSeen = '';

  constructor(
    private readonly memory: MemoryService,
    private readonly getVault: () => VaultSyncView,
    private readonly o: MemoryVaultSyncOptions = {},
  ) {}

  /** Debounced trigger (memory persisted, Vault note changed, usage counts batched). */
  schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run().catch(() => undefined);
    }, this.o.debounceMs ?? 1000);
    this.timer.unref?.();
  }

  /** Call on Vault `info` events: schedules a run only when the vault (or its writability) actually changed. */
  notifyVault(): void {
    const v = this.getVault();
    const key = `${v.root ?? ''}|${v.writable}`;
    if (key === this.lastSeen) return;
    this.lastSeen = key;
    this.schedule();
  }

  /** One sync pass, serialised with every other pass. */
  run(): Promise<void> {
    const r = this.chain.then(() => this.doRun());
    this.chain = r.catch(() => undefined);
    return r;
  }

  /** Runs now (cancelling a pending debounce) and waits for the queue: used by tests and at shutdown. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.run();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async readNote(root: string, rel: string): Promise<string | null> {
    try {
      return await fsp.readFile(resolveInVault(root, rel), 'utf8');
    } catch {
      return null;
    }
  }

  private targets(snapshot: ReturnType<MemoryService['getSnapshot']>): Target[] {
    const names = assignHubNames(snapshot.projects);
    return [
      { rel: MEMORY_PREFS_REL, kind: 'prefs', projectRoot: null },
      ...snapshot.projects.map((p): Target => ({ rel: hubRel(names.get(p.root)!), kind: 'hub', projectRoot: p.root })),
    ];
  }

  private scopeFacts(facts: readonly MemoryFact[], projectRoot: string | null): MemoryFact[] {
    return projectRoot
      ? facts.filter((f) => f.scope === 'project' && f.projectRoot && sameProject(f.projectRoot, projectRoot))
      : facts.filter((f) => f.scope === 'global');
  }

  private async doRun(): Promise<void> {
    const v = this.getVault();
    if (!v.root || !v.writable) {
      this.memory.setVaultMirrorPath(null);
      return;
    }
    const root = v.root;
    const records = this.memory.getVaultNoteRecords();
    const malformed = new Set<string>();

    // 1) Read back whatever the user changed in Obsidian since our last write, BEFORE rewriting anything.
    for (const t of this.targets(this.memory.getSnapshot())) {
      const disk = await this.readNote(root, t.rel);
      if (disk === null || contentHash(disk) === records[t.rel]?.hash) continue;
      const parsed = parseEditable(disk, t.kind);
      if (!parsed.ok) {
        malformed.add(t.rel); // empty / truncated / heading removed: change nothing and do not overwrite it either
        continue;
      }
      const facts = this.scopeFacts(this.memory.getSnapshot().facts, t.projectRoot);
      const plan = planIngest(parsed.lines, facts, t.kind === 'prefs' ? 'preference' : 'fact', records[t.rel]?.ids ?? []);
      if (plan.deletes.length + plan.updates.length + plan.adds.length === 0) continue;
      await this.memory.applyVaultEdits(t.projectRoot ? { scope: 'project', projectRoot: t.projectRoot } : { scope: 'global' }, plan);
    }

    // 2) Render from the (possibly updated) memory and write only what changed.
    const snap = this.memory.getSnapshot();
    const names = assignHubNames(snap.projects);
    const date = dateStamp(this.o.now?.() ?? new Date());
    const index = v.index;
    const outputs: Array<{ rel: string; content: string; ids: string[] | null }> = [
      { rel: MEMORY_PREFS_REL, content: renderPreferences(this.scopeFacts(snap.facts, null), date), ids: renderedBlockIds(this.scopeFacts(snap.facts, null)) },
    ];
    for (const p of snap.projects) {
      const hubName = names.get(p.root)!;
      const facts = this.scopeFacts(snap.facts, p.root);
      outputs.push({
        rel: hubRel(hubName),
        content: renderProjectHub({ project: p, hubName, facts, chats: snap.chats.filter((c) => sameProject(c.projectRoot, p.root)) }, index, date),
        ids: renderedBlockIds(facts),
      });
    }
    const areaMocs = snap.projects.flatMap((p) => Object.keys(p.vaultNotes ?? {})).filter((rel) => AREA_MOC_RE.test(rel.split('/').pop() ?? ''));
    outputs.push({
      rel: MEMORY_MOC_REL,
      content: renderMoc({ projects: snap.projects.map((p) => ({ name: p.name, hubName: names.get(p.root)! })), areaMocs }, index, date),
      ids: null,
    });

    const newRecords: Record<string, VaultNoteRecord> = {};
    let mocOk = false;
    for (const out of outputs) {
      if (malformed.has(out.rel)) continue;
      try {
        const disk = await this.readNote(root, out.rel);
        // Same content except the daily `aggiornato:` stamp: keep the file as it is (no pointless Sync traffic).
        const content = disk !== null && stripUpdatedLine(disk) === stripUpdatedLine(out.content) ? disk : out.content;
        await writeManagedNote(root, out.rel, content);
        if (out.ids) newRecords[out.rel] = { hash: contentHash(content), ids: out.ids };
        if (out.rel === MEMORY_MOC_REL) mocOk = true;
      } catch {
        /* one failing note (locked file, invalid name) must not stop the others */
      }
    }
    if (mocOk) await removeLegacyMemoryMirror(root).catch(() => false);
    await this.memory.setVaultNoteRecords(newRecords).catch(() => undefined);
    await this.memory.flushDirty().catch(() => undefined);
    this.memory.setVaultMirrorPath(mocOk ? MEMORY_MOC_REL : null);
  }
}
