import type { Message } from './index.ts';
import { isStepsPlan } from './plan-steps.ts';

export type WorkAction = {
  kind: 'command' | 'read' | 'edit' | 'tool';
  name: string;
  count: number;
};
export type WorkEntry =
  | { kind: 'step'; message: Message }
  | { kind: 'actions'; messages: Message[]; actions: WorkAction[] };
/** Narration and document plans delimit runs. Structured steps checklists are omitted from
 * work traces (rendered in PlanDock) so adjacent tool runs merge cleanly. Thoughts, notices and
 * tools keep their original positions inside the run; the header counts tool calls only. */
export function groupWorkSteps(
  steps: readonly Message[],
  outside: ReadonlySet<string> = new Set(),
): WorkEntry[] {
  const visibleSteps = steps.filter((m) => !isStepsPlan(m));
  const result: WorkEntry[] = [];
  const narration = (m: Message) => m.role === 'assistant' && !m.presentation && !!m.text.trim();
  const narrated = visibleSteps.some(
    (m, i) => narration(m) && (!outside.has(m.id) || i < visibleSteps.length - 1),
  );
  let run: Message[] = [];
  function flush() {
    const byKind = new Map<string, WorkAction>();
    const readPaths = new Set<string>(),
      editedPaths = new Set<string>();
    let toolCount = 0;
    for (const { presentation: p } of run) {
      if (p?.kind !== 'tool') continue;
      toolCount++;
      const kind = p.actionKind ?? (p.changes?.length ? 'edit' : 'tool');
      const key = kind === 'tool' ? 'tool:' + p.name : kind;
      let count = 1;
      if (kind === 'read' && p.readPath) {
        count = readPaths.has(p.readPath) ? 0 : 1;
        readPaths.add(p.readPath);
      } else if (kind === 'edit') {
        const before = editedPaths.size;
        for (const change of p.changes ?? []) editedPaths.add(change.path);
        count = editedPaths.size - before;
      }
      const entry = byKind.get(key);
      if (entry) entry.count += count;
      else byKind.set(key, { kind, name: kind === 'tool' ? p.name : '', count });
    }
    if (toolCount > 1 || (narrated && toolCount > 0)) {
      result.push({ kind: 'actions', messages: run, actions: [...byKind.values()] });
    } else for (const message of run) result.push({ kind: 'step', message });
    run = [];
  }
  for (const m of visibleSteps) {
    if (narration(m) || m.role === 'user' || m.presentation?.kind === 'plan') {
      flush();
      if (!outside.has(m.id)) result.push({ kind: 'step', message: m });
    } else if (!outside.has(m.id)) run.push(m);
  }
  flush();
  return result;
}
