import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BackgroundTaskInfo, TaskOutputSource } from 'operon-agents/advanced';
import { TaskOutputWindow } from '../src/utils/task-output.ts';

test('a slow tick is shared, deltas keep whole Unicode characters, and terminal output drains once', async () => {
  let snapshots = 0;
  const calls: (string | undefined)[] = [];
  let status: BackgroundTaskInfo['status'] = 'running';
  const source: TaskOutputSource = {
    async snapshot() {
      snapshots++;
      return { content: '😸abc', contentBytes: 7, sizeBytes: 7, truncated: false, nextCursor: 'p1' };
    },
    async read(cursor) {
      calls.push(cursor);
      if (cursor === 'p1') return { content: '文', followable: true, nextCursor: 'p2' };
      return { content: 'done', followable: true, nextCursor: 'p3', replace: true };
    },
  };
  const manager = {
    getTask: () => ({ status } as BackgroundTaskInfo),
    outputSource: async () => source,
  };
  const reader = new TaskOutputWindow('code-1', 8);
  const first = reader.refresh(manager);
  assert.equal(first, reader.refresh(manager));
  assert.equal(await first, '😸abc');
  assert.equal(await reader.refresh(manager), 'abc文');
  status = 'completed';
  assert.equal(await reader.refresh(manager), 'done');
  assert.equal(await reader.refresh(manager), 'done');
  assert.equal(snapshots, 1);
  assert.deepEqual(calls, ['p1', 'p2']);
});

test('a large gap rebases at the latest tail and another session never receives that cursor', async () => {
  let snapshots = 0;
  const cursors: (string | undefined)[] = [];
  const source: TaskOutputSource = {
    async snapshot() {
      return { content: String(++snapshots), sizeBytes: 1, contentBytes: 1, truncated: false, nextCursor: 'r' + snapshots };
    },
    async read(cursor) {
      cursors.push(cursor);
      return { content: 'partial', followable: true, hasMore: true, nextCursor: 'more' };
    },
  };
  const manager = { getTask: () => undefined, outputSource: async () => source };
  const reader = new TaskOutputWindow('code-1', 8);
  assert.equal(await reader.refresh(manager), '1');
  assert.equal(await reader.refresh(manager), '2');
  assert.equal(await reader.refresh({ ...manager }), '3');
  assert.deepEqual(cursors, ['r1']);
});
