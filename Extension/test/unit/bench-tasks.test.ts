import { describe, expect, it } from 'vitest';
import { ALL_TASKS } from '../bench/tasks/index.ts';

describe('bench tasks', () => {
  it('ports every task of the December 2026 eval and adds the new ones', () => {
    const ids = ALL_TASKS.map(t => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08', 'T08b', 'T09', 'T10', 'T10b', 'T11', 'T12']) {
      expect(ids).toContain(id);
    }
    expect(ids).toEqual(expect.arrayContaining(['T13', 'T14', 'T15', 'T16', 'T17']));
  });

  it('every task has checks, a prompt, a fixture page and a well-formed expectation', () => {
    for (const task of ALL_TASKS) {
      expect(task.checks.length, task.id).toBeGreaterThan(0);
      expect(task.turns.length, task.id).toBeGreaterThan(0);
      expect(task.page.startsWith('/'), task.id).toBe(true);
      expect(task.expected ?? 'pass', task.id).toMatch(/^(pass|fail-until [a-z][a-z-]+)$/);
    }
  });

  it('uses only obvious fake personal data', () => {
    const text = JSON.stringify(ALL_TASKS);
    for (const email of text.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? []) {
      expect(email).toMatch(/@example\.(test|com)$/);
    }
  });
});
