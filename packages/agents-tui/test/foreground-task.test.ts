import assert from 'node:assert/strict';
import test from 'node:test';
import type { DetachResult } from 'operon-agents';
import { moveToolCallsToBackground, pickDetachableToolCalls } from '../src/utils/foreground-task.ts';
import { formatBackgroundTaskTranscript } from '../src/utils/background-task-status.ts';
import type { ToolCallBlockData } from '../src/types.ts';

function bashCall(id: string, overrides: Partial<ToolCallBlockData> = {}): ToolCallBlockData {
  return { id, name: 'Bash', args: {}, ...overrides };
}

test('Ctrl-B only offers calls the engine announced as detachable and that have not finished', () => {
  const detachable = pickDetachableToolCalls([
    bashCall('a'),
    bashCall('b', { executionId: 'attempt', streamingStartedAtMs: 1 }),
    bashCall('c', { executionId: 'attempt', streamingStartedAtMs: 2 }),
    bashCall('d', { executionId: 'attempt', result: { tool_call_id: 'd', output: 'done' } }),
  ]);
  // Most recently started first, so Ctrl-B reaches for what is most likely still running.
  assert.deepEqual(detachable.map((item) => item.id), ['c', 'b']);
});

const call = (id: string) => ({ id, name: 'RunCode', args: {}, executionId: 'exec-' + id });

test('Ctrl+B waits for admission and leaves the full call available for retry', async () => {
  const a = call('a');
  const b = call('b');
  const gate = Promise.withResolvers<DetachResult>();
  const action = moveToolCallsToBackground([a, b], {
    async requestDetach(id, attempt) {
      assert.equal(attempt, 'exec-' + id);
      return id === 'a' ? gate.promise : { moved: false, reason: 'capacity' };
    },
  });
  assert.ok(a.executionId);
  gate.resolve({ moved: true, taskId: 'code-a' });
  const hint = await action;
  assert.match(hint, /Moved 1 call/);
  assert.match(hint, /Retry/);
  assert.deepEqual(pickDetachableToolCalls([a, b]), [b]);
});

test('a late confirmation cannot consume a later offer for the same call id', async () => {
  const a = call('same');
  const hint = await moveToolCallsToBackground([a], {
    async requestDetach() {
      a.executionId = 'new';
      return { moved: true, taskId: 'old' };
    },
  });
  assert.match(hint, /Moved/);
  assert.ok(a.executionId);
  const waiting = await moveToolCallsToBackground([a], {
    async requestDetach() { return { moved: false, reason: 'input' }; },
  });
  assert.match(waiting, /pending request/);
  assert.ok(a.executionId);
});

test('the status card shows an output failure independently of task success', () => {
  const result = formatBackgroundTaskTranscript({
    taskId: 'code-1', kind: 'code', program: 'report', description: 'report', status: 'completed',
    startedAt: 0, endedAt: 1, outputIncomplete: true,
  });
  assert.equal(result.phase, 'completed');
  assert.match(result.detail!, /output log incomplete/);
});
