// Optional semantic search for the vault: owns the CPU embedding server, the vector store and the sync that keeps it
// current. Never blocks a turn: every query has a hard timeout and degrades to "no semantic hits" (= plain BM25).
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type { Settings, VaultSemanticStatus } from '../../shared/types';
import { EmbedServer, type EmbedServerOptions, type EmbedServerStatus } from '../services/embed-server';
import { embedProfileFor, type SemanticProfile } from './embed-profiles';
import { EmbeddingClient, EmbeddingStore, embedQuery, storeName, syncStore, textHash } from './embeddings';
import type { VaultIndex } from './indexer';
import { semanticSections } from './semantic-sections';

export const SEMANTIC_PORT = 8091;
export const SEMANTIC_CANDIDATES = 120;

export interface SemanticHit {
  /** Section key as produced by `semanticSections` (equals IndexedSection.id unless a heading repeats in a note). */
  sectionId: string;
  cosine: number;
}

/** What SemanticIndex needs from an embedding server (EmbedServer, or a fake in tests). */
export interface EmbedServerHandle {
  start(): Promise<EmbedServerStatus>;
  stop(): Promise<void>;
  readonly pid: number | undefined;
  readonly baseUrl: string;
}

export interface SemanticIndexOptions {
  getSettings(): Pick<Settings, 'vaultSemantic' | 'vaultEmbedModel'>;
  /** QWEN4 root (holds llama.cpp/llama-server.exe and models/embed/), null when unknown. */
  qwenRoot(): string | null;
  /** Directory of the persistent vector stores (<userData>/vault-embeddings). */
  storeDir: string;
  /** The agent is running a turn/goal: no embedding batch starts while this is true. */
  isBusy(): boolean;
  onStatus(status: VaultSemanticStatus): void;
  /** Hard cap on the query embedding (default 1500 ms). */
  queryTimeoutMs?: number;
  /** Quiet period after a file change before the incremental re-sync (default 10 s). */
  resyncDebounceMs?: number;
  batchSize?: number;
  port?: number;
  threads?: number;
  /** Poll interval of the idle wait inside the sync (tests). */
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  createServer?: (o: EmbedServerOptions) => EmbedServerHandle;
  /** true when something already listens on the port (it would not be our child). */
  isPortBusy?: (port: number) => Promise<boolean>;
  /** Model registry override (tests: a calibrated relevance floor). Default: EMBED_PROFILES. */
  profileFor?: (file: string) => SemanticProfile | null;
}

interface Plan {
  kind: 'off' | 'unavailable' | 'run';
  reason?: string;
  key?: string;
  file?: string;
  profile?: SemanticProfile;
  qwenRoot?: string;
}

function defaultPortBusy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    const done = (busy: boolean) => {
      sock.destroy();
      resolve(busy);
    };
    sock.setTimeout(700, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

const firstLine = (s: string): string => (s.split(/\r?\n/).find((l) => l.trim()) ?? s).trim().slice(0, 200);

export class SemanticIndex {
  private index: VaultIndex | null = null;
  private status: VaultSemanticStatus = { state: 'off' };
  /** Bumped by every teardown: work started under an older value is stale and must not touch the state. */
  private gen = 0;
  private runKey: string | null = null;
  private startup: Promise<void> = Promise.resolve();
  private abort: AbortController | null = null;
  private server: EmbedServerHandle | null = null;
  private store: EmbeddingStore | null = null;
  private storeId = '';
  private profile: SemanticProfile | null = null;
  private model = '';
  private syncClient: EmbeddingClient | null = null;
  private queryClient: EmbeddingClient | null = null;
  private started = false;
  private complete = false;
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly o: SemanticIndexOptions) {}

  getStatus(): VaultSemanticStatus {
    return { ...this.status };
  }

  /** The vault index changed (vault selected, switched or rebuilt; null = no vault). */
  attach(index: VaultIndex | null): Promise<void> {
    this.index = index;
    return this.reconcile();
  }

  /** vaultSemantic / vaultEmbedModel changed. */
  onSettingsChanged(): Promise<void> {
    return this.reconcile();
  }

  /** Files of the vault changed on disk (already applied to the index): re-sync after a quiet period. */
  noteChanged(): void {
    if (this.started) this.scheduleSync(this.o.resyncDebounceMs ?? 10_000);
  }

  /** Resolves when startup and every queued sync have finished (tests, shutdown). */
  async settled(): Promise<void> {
    await this.startup.catch(() => undefined);
    while (this.syncing) await this.syncing.catch(() => undefined);
  }

  dispose(): Promise<void> {
    this.index = null;
    const done = this.teardown();
    this.status = { state: 'off' };
    return done;
  }

  // ------------------------------------------------------------ query
  /** Top sections by cosine similarity (>= the model's relevance floor). [] when not ready, on error or after the timeout. */
  async semanticHits(query: string, k = SEMANTIC_CANDIDATES): Promise<SemanticHit[]> {
    const { store, profile, queryClient } = this;
    if (this.status.state !== 'ready' || !this.complete || !store || !profile || !queryClient || !query.trim()) return [];
    const gen = this.gen;
    let vec: Float32Array;
    try {
      vec = await embedQuery(queryClient, profile, query.slice(0, profile.maxChars));
    } catch (e) {
      this.log(`ricerca semantica: ${firstLine(e instanceof Error ? e.message : String(e))}; uso solo BM25`);
      return [];
    }
    if (gen !== this.gen || store !== this.store) return [];
    return store
      .topK(vec, k)
      .filter((h) => h.score >= profile.minCosine)
      .map((h) => ({ sectionId: h.key, cosine: h.score }));
  }

  // ------------------------------------------------------------ lifecycle
  private log(line: string): void {
    try {
      (this.o.log ?? ((l: string) => console.warn(l)))(line);
    } catch {
      /* logging is best effort */
    }
  }

  private setStatus(next: VaultSemanticStatus): void {
    if (JSON.stringify(next) === JSON.stringify(this.status)) return;
    this.status = next;
    try {
      this.o.onStatus({ ...next });
    } catch {
      /* a failing listener must never break the vault */
    }
  }

  private plan(): Plan {
    const s = this.o.getSettings();
    const index = this.index;
    if (!s.vaultSemantic || !index) return { kind: 'off' };
    const profile = (this.o.profileFor ?? embedProfileFor)(s.vaultEmbedModel);
    if (!profile) return { kind: 'unavailable', reason: `modello non riconosciuto: ${s.vaultEmbedModel}` };
    const qwenRoot = this.o.qwenRoot();
    if (!qwenRoot) return { kind: 'unavailable', reason: 'cartella QWEN4 non trovata' };
    return { kind: 'run', key: `${path.resolve(index.root)}|${s.vaultEmbedModel}|${qwenRoot}`, file: s.vaultEmbedModel, profile, qwenRoot };
  }

  private reconcile(): Promise<void> {
    const plan = this.plan();
    if (plan.kind === 'run' && plan.key === this.runKey) {
      if (this.started) void this.runSync(this.gen); // same vault + model (index rebuilt): the section diff is all that is needed
      return this.startup;
    }
    const tearing = this.teardown();
    if (plan.kind !== 'run') {
      this.setStatus(plan.kind === 'off' ? { state: 'off' } : { state: 'unavailable', reason: plan.reason });
      this.startup = tearing;
      return tearing;
    }
    const gen = this.gen;
    this.runKey = plan.key ?? null;
    this.setStatus({ state: 'starting', model: plan.file });
    this.startup = tearing.then(() => this.start(gen, plan)).catch((e) => this.fail(gen, firstLine(e instanceof Error ? e.message : String(e))));
    return this.startup;
  }

  /** Synchronous part first (abort + ask the child to stop), so a quitting app never waits on it. */
  private teardown(): Promise<void> {
    this.gen++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.abort?.abort();
    this.abort = null;
    const server = this.server;
    const syncing = this.syncing;
    this.server = null;
    this.store = null;
    this.syncClient = null;
    this.queryClient = null;
    this.runKey = null;
    this.started = false;
    this.complete = false;
    this.syncAgain = false;
    const stopping = server ? server.stop().catch(() => undefined) : Promise.resolve();
    return Promise.all([stopping, syncing?.catch(() => undefined)]).then(() => undefined);
  }

  private async fail(gen: number, reason: string): Promise<void> {
    if (gen !== this.gen) return;
    this.log(`ricerca semantica non disponibile: ${reason}`);
    const done = this.teardown(); // also lets the next reconcile retry (runKey = null)
    this.setStatus({ state: 'unavailable', model: this.model || undefined, reason });
    await done;
  }

  private async start(gen: number, plan: Plan): Promise<void> {
    const stale = () => gen !== this.gen;
    const { profile, file, qwenRoot } = plan as Required<Pick<Plan, 'profile' | 'file' | 'qwenRoot'>>;
    const index = this.index;
    if (!index) return;
    this.model = file;
    let real = path.resolve(index.root);
    try {
      real = await fsp.realpath(real);
    } catch {
      /* the vault root vanished: the server start / store load below degrade on their own */
    }
    if (stale()) return;
    const port = this.o.port ?? SEMANTIC_PORT;
    // A listener that is not our child (another app, a stale embedding server) must never be used as ours.
    if (await (this.o.isPortBusy ?? defaultPortBusy)(port).catch(() => false)) {
      return this.fail(gen, `la porta ${port} è occupata da un altro processo`);
    }
    if (stale()) return;
    const opts: EmbedServerOptions = {
      exePath: path.join(qwenRoot, 'llama.cpp', 'llama-server.exe'),
      modelPath: path.join(qwenRoot, 'models', 'embed', file),
      profile,
      port,
      threads: this.o.threads ?? 2,
      onStatus: (st) => this.onServerStatus(gen, st),
    };
    const server = (this.o.createServer ?? ((x) => new EmbedServer(x)))(opts);
    this.server = server;
    const st = await server.start();
    if (stale()) return;
    if (st.state !== 'ready') return this.fail(gen, firstLine(st.reason ?? 'avvio del server di embedding non riuscito'));
    if (server.pid === undefined) return this.fail(gen, `la porta ${port} risponde un processo non avviato da cuckCoDe`);

    this.syncClient = new EmbeddingClient(server.baseUrl, { timeoutMs: 60_000 });
    this.queryClient = new EmbeddingClient(server.baseUrl, { timeoutMs: this.o.queryTimeoutMs ?? 1500 });
    this.storeId = storeName(real, profile.id);
    const store = await EmbeddingStore.load(this.o.storeDir, this.storeId, profile.id);
    if (stale()) return;
    this.store = store;
    this.profile = profile;
    this.abort = new AbortController();
    this.started = true;
    await this.runSync(gen);
  }

  private onServerStatus(gen: number, st: EmbedServerStatus): void {
    if (gen !== this.gen || !this.started) return;
    if (st.state === 'failed') {
      this.log(`ricerca semantica: server di embedding terminato (${firstLine(st.reason ?? '')})`);
      this.setStatus({ state: 'unavailable', model: this.model, reason: firstLine(st.reason ?? 'server di embedding terminato') });
    } else if (st.state === 'ready') {
      void this.runSync(gen); // restarted by EmbedServer: back to ready once the store is verified
    }
  }

  // ------------------------------------------------------------ sync
  private scheduleSync(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    const gen = this.gen;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (gen === this.gen) void this.runSync(gen);
    }, delayMs);
    this.timer.unref?.();
  }

  private runSync(gen: number): Promise<void> {
    if (this.syncing) {
      this.syncAgain = true;
      return this.syncing;
    }
    const p: Promise<void> = (async () => {
      do {
        this.syncAgain = false;
        await this.doSync(gen);
      } while (this.syncAgain && gen === this.gen);
    })().finally(() => {
      if (this.syncing === p) this.syncing = null;
    });
    this.syncing = p;
    return p;
  }

  private async doSync(gen: number): Promise<void> {
    const { index, store, syncClient, profile, abort } = this;
    if (gen !== this.gen || !index || !store || !syncClient || !profile || !abort) return;
    const stale = () => gen !== this.gen;
    const sections = semanticSections(index).map((s) => ({ key: s.key, text: s.text }));
    const pending = sections.filter((s) => !store.has(s.key, textHash(profile.docPrefix + s.text.slice(0, profile.maxChars)))).length;
    if (!this.complete && pending > 0) this.setStatus({ state: 'indexing', model: this.model, done: 0, total: pending });
    try {
      const r = await syncStore(store, sections, syncClient, profile, {
        batchSize: this.o.batchSize ?? 8,
        signal: abort.signal,
        isBusy: this.o.isBusy,
        sleep: this.o.sleep,
        onProgress: (done, total) => {
          if (!stale() && !this.complete) this.setStatus({ state: 'indexing', model: this.model, done, total });
        },
      });
      // Also after an abort: what was embedded so far is kept for the next start.
      if (r.embedded > 0 || r.removed > 0) await store.save(this.o.storeDir, this.storeId).catch((e) => this.log(`ricerca semantica: salvataggio indice non riuscito (${firstLine(String(e))})`));
      if (stale() || r.aborted) return;
      this.complete = true;
      this.setStatus({ state: 'ready', model: this.model, sections: store.size });
    } catch (e) {
      if (stale()) return;
      const reason = firstLine(e instanceof Error ? e.message : String(e));
      this.log(`ricerca semantica: indicizzazione interrotta (${reason})`);
      this.complete = false;
      this.setStatus({ state: 'unavailable', model: this.model, reason });
    }
  }
}
