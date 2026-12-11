// Night shift: keeps Windows awake while a /goal runs (Electron powerSaveBlocker 'prevent-app-suspension': the system stays
// active, the screen may still turn off). Without it a power plan with "sleep after N minutes" ends an unattended night.
// Pure: the blocker is injected, so the logic is tested without Electron.
import type { AgentEvent } from '../../shared/types';

export interface PowerBlocker {
  start(type: 'prevent-app-suspension'): number;
  stop(id: number): void;
}

/** From a 'state' event: true while a goal is working or in audit, false otherwise; null for any other event. */
export function goalKeepsAwake(e: AgentEvent): boolean | null {
  if (e.type !== 'state') return null;
  const phase = e.state.goal?.phase;
  return phase === 'working' || phase === 'audit';
}

export class SleepGuard {
  private id: number | null = null;

  constructor(private readonly blocker: PowerBlocker) {}

  get active(): boolean {
    return this.id !== null;
  }

  onAgentEvent(e: AgentEvent): void {
    const awake = goalKeepsAwake(e);
    if (awake === null) return;
    if (awake && this.id === null) this.id = this.blocker.start('prevent-app-suspension');
    else if (!awake) this.dispose();
  }

  dispose(): void {
    if (this.id === null) return;
    const id = this.id;
    this.id = null;
    this.blocker.stop(id);
  }
}
