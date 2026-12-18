import type { Message } from './index.ts';
import { groupWorkSteps, type WorkEntry } from './work-steps.ts';

export type ExchangeContent =
  | { kind: 'answer'; message: Message }
  | { kind: 'work'; id: string; steps: Message[]; entries: WorkEntry[] };

/** Public replies delimit disclosures, rather than being moved below a whole turn's work. */
export function exchangeContent(
  history: readonly Message[],
  answer: readonly Message[],
  id: string,
  showWork: boolean,
): ExchangeContent[] {
  const outside = new Set(answer.map((m) => m.id));
  const content: ExchangeContent[] = [];
  let work: Message[] = [];
  const flush = () => {
    if (!work.length) return;
    content.push({ kind: 'work', id: work[0].id, steps: work, entries: groupWorkSteps(work) });
    work = [];
  };
  for (const message of history) {
    if (outside.has(message.id)) {
      flush();
      content.push({ kind: 'answer', message });
    } else work.push(message);
  }
  flush();
  // A turn without persisted work still needs its native activity/status indicator.
  if (showWork && !content.some((entry) => entry.kind === 'work'))
    content.unshift({ kind: 'work', id, steps: [], entries: [] });
  return content;
}
