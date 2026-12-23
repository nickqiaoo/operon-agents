import type { BackgroundManager } from 'operon-agents/advanced';
import type { ToolCallBlockData } from '../types.ts';

/**
 * The tool calls Ctrl+B may move to the background: the engine announced each one as
 * detachable (`tool.detachable`) and it has not produced its result yet. Most recent first.
 */
export function pickDetachableToolCalls(active: Iterable<ToolCallBlockData>): ToolCallBlockData[] {
  const out: ToolCallBlockData[] = [];
  for (const call of active) {
    if (call.executionId && call.result === undefined) out.push(call);
  }
  return out.sort((a, b) => (b.streamingStartedAtMs ?? 0) - (a.streamingStartedAtMs ?? 0));
}

/** Wait for admission before marking a call as moved. A later offer on the same
 * row belongs to a different execution and must keep its button. */
export async function moveToolCallsToBackground(
  calls: readonly ToolCallBlockData[],
  manager: Pick<BackgroundManager, 'requestDetach'> | undefined,
): Promise<string> {
  if (!manager) return 'Background tasks are unavailable in this session.';
  const results = await Promise.all(calls.map(async call => {
    const { id, executionId } = call;
    if (!executionId) return { moved: false, reason: 'unavailable' } as const;
    const result = await manager.requestDetach(id, executionId);
    if (result.moved && call.executionId === executionId) delete call.executionId;
    return result;
  }));
  const moved = results.filter(result => result.moved).length;
  const reasons = new Set(results.flatMap(result => result.moved ? [] : [result.reason]));
  const hints: string[] = [];
  if (moved) hints.push(`Moved ${moved === 1 ? '1 call' : `${String(moved)} calls`} to the background. /tasks to view.`);
  if (reasons.has('capacity')) hints.push('Background tasks are full. Retry with Ctrl+B.');
  if (reasons.has('input')) hints.push('Answer the pending request first.');
  if (reasons.has('failed') || reasons.has('output')) hints.push('Could not prepare the background task. Check its output and retry.');
  return hints.join(' ') || 'That call is no longer detachable.';
}
