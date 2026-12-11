// Night shift: the PC must not go to sleep while an unattended /goal is running.
import { describe, expect, it } from 'vitest';
import { goalKeepsAwake, SleepGuard, type PowerBlocker } from '../src/main/services/sleep-guard';
import type { AgentEvent, AgentState, GoalPhase } from '../src/shared/types';

function stateEvent(phase: GoalPhase | null): AgentEvent {
  const goal = phase ? { text: 'g', cycle: 1, maxCycles: 0, phase, worktreePath: null, startedAt: 0 } : null;
  return { type: 'state', state: { goal } as unknown as AgentState };
}

function fakeBlocker() {
  const calls: string[] = [];
  let next = 1;
  const live = new Set<number>();
  const blocker: PowerBlocker = {
    start: (type) => {
      const id = next++;
      live.add(id);
      calls.push(`start:${type}:${id}`);
      return id;
    },
    stop: (id) => {
      live.delete(id);
      calls.push(`stop:${id}`);
    },
  };
  return { blocker, calls, live };
}

describe('SleepGuard', () => {
  it('blocks system sleep once when a goal starts working, keeps it through the audit, releases it at the end', () => {
    const { blocker, calls, live } = fakeBlocker();
    const g = new SleepGuard(blocker);
    g.onAgentEvent(stateEvent(null));
    expect(g.active).toBe(false);
    g.onAgentEvent(stateEvent('working'));
    g.onAgentEvent(stateEvent('working'));
    g.onAgentEvent({ type: 'notice', level: 'info', text: 'x' });
    g.onAgentEvent(stateEvent('audit'));
    expect(g.active).toBe(true);
    expect(calls).toEqual(['start:prevent-app-suspension:1']);
    g.onAgentEvent(stateEvent('done'));
    expect(g.active).toBe(false);
    expect(live.size).toBe(0);
    expect(calls).toEqual(['start:prevent-app-suspension:1', 'stop:1']);
  });

  it.each(['blocked', 'stopped', 'max_cycles'] as const)('releases the block when the goal ends as %s', (phase) => {
    const { blocker, live } = fakeBlocker();
    const g = new SleepGuard(blocker);
    g.onAgentEvent(stateEvent('working'));
    g.onAgentEvent(stateEvent(phase));
    expect(live.size).toBe(0);
  });

  it('a new goal after the first one blocks again; dispose() is idempotent', () => {
    const { blocker, calls } = fakeBlocker();
    const g = new SleepGuard(blocker);
    g.onAgentEvent(stateEvent('working'));
    g.onAgentEvent(stateEvent('done'));
    g.onAgentEvent(stateEvent('working'));
    g.dispose();
    g.dispose();
    expect(calls).toEqual(['start:prevent-app-suspension:1', 'stop:1', 'start:prevent-app-suspension:2', 'stop:2']);
  });

  it('goalKeepsAwake ignores non-state events', () => {
    expect(goalKeepsAwake({ type: 'stats', tokPerSec: 1, completionTokens: 1, promptTokens: null })).toBeNull();
    expect(goalKeepsAwake(stateEvent(null))).toBe(false);
  });
});
