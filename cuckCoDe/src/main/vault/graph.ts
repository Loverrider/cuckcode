// Bidirectional note link graph (pure): outLinks / backLinks keyed by vault-relative note path.

export class LinkGraph {
  private out = new Map<string, Set<string>>();
  private back = new Map<string, Set<string>>();

  /** Replaces all outgoing edges of `from` (self links are ignored). */
  setOut(from: string, targets: Iterable<string>): void {
    this.clearOut(from);
    const set = new Set<string>();
    for (const t of targets) if (t !== from) set.add(t);
    this.out.set(from, set);
    for (const t of set) {
      let b = this.back.get(t);
      if (!b) this.back.set(t, (b = new Set()));
      b.add(from);
    }
  }

  private clearOut(from: string): void {
    const prev = this.out.get(from);
    if (!prev) return;
    for (const t of prev) {
      const b = this.back.get(t);
      b?.delete(from);
      if (b && b.size === 0) this.back.delete(t);
    }
    this.out.delete(from);
  }

  /** Removes a note: its outgoing edges and every edge pointing at it. */
  removeNode(path: string): void {
    this.clearOut(path);
    const incoming = this.back.get(path);
    if (incoming) {
      for (const from of incoming) this.out.get(from)?.delete(path);
      this.back.delete(path);
    }
  }

  outLinks(path: string): string[] {
    return [...(this.out.get(path) ?? [])];
  }

  backLinks(path: string): string[] {
    return [...(this.back.get(path) ?? [])];
  }

  /** Notes within one hop in either direction (excluding `path`). */
  neighbors(path: string): string[] {
    return [...new Set([...this.outLinks(path), ...this.backLinks(path)])];
  }

  get edgeCount(): number {
    let n = 0;
    for (const s of this.out.values()) n += s.size;
    return n;
  }

  clear(): void {
    this.out.clear();
    this.back.clear();
  }
}
