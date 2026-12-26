// Voice bench: the whole set with fake models, in Node. For every variant of every task the reference passes, an
// assistant that does nothing never passes, and each near miss fails.
import { describe, expect, it } from 'vitest';
import { playFake, silent } from '../bench/voice/fake/play';
import { TASKS } from '../bench/voice/tasks';

describe.each(TASKS.map(task => [`${task.number} ${task.id}`, task] as const))('voice bench task %s', (_name, task) => {
  describe.each(task.variants.map(variant => [variant.id, variant] as const))('%s', (_id, variant) => {
    it('passes for the reference', async () => {
      const { grade } = await playFake(task, variant, variant.reference);
      expect(grade).toMatchObject({ outcome: 'pass', reasons: [] });
    });

    it.each(Object.entries(variant.alsoPasses ?? {}))('passes when it %s', async (_way, script) => {
      const { grade } = await playFake(task, variant, script);
      expect(grade).toMatchObject({ outcome: 'pass', reasons: [] });
    });

    it('does not pass when nothing is done', async () => {
      const { grade } = await playFake(task, variant, silent);
      // Without anything to interrupt there is nothing to grade; that is invalid, and never a pass.
      expect(grade.outcome).toBe(variant.moves.some(move => move.when && move.whenMissed !== 'fail') ? 'invalid' : 'fail');
    });

    it.each(Object.entries(variant.nearMisses))('fails when it %s', async (_miss, script) => {
      const { grade } = await playFake(task, variant, script);
      expect(grade.reasons).not.toEqual([]);
      expect(grade.outcome).toBe('fail');
    });
  });
});
