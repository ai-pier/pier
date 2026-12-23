import type { BubblePresentation } from '@ai-pier/core/plugin';
import { parseMatterCallbackEnvelope, parseMatterEnvelope } from '../model.ts';
import { parseGlobalMemoryUpdatesEnvelope } from '../global-memory-model.ts';
import { parseIntakeEnvelope, parseIntakeWakeupEnvelope } from '../intake.ts';

/**
 * Strips plugin envelopes from rendered user bubbles and turns them into
 * compact structured pills.
 */
export function transformMatterBubble(text: string): BubblePresentation {
  const callback = parseMatterCallbackEnvelope(text);
  if (callback.isCallback) {
    return {
      text: '',
      pills: [
        { label: '事项自动回调 · ' + callback.items.length + ' 条下级进展' },
        ...callback.items.map((item) => ({
          label:
            (item.childTitle || item.childSessionId) +
            ' · ' +
            item.status +
            (item.rounds ? ' (' + item.rounds + ')' : ''),
          title: item.matterTitle,
          sessionId: item.childSessionId,
        })),
      ],
    };
  }
  const wakeup = parseIntakeWakeupEnvelope(text);
  if (wakeup.isWakeup && !wakeup.text) {
    const label =
      wakeup.kind === 'coordinator'
        ? '已确认归组 · 主控'
        : wakeup.kind === 'dismiss'
          ? '已忽略归组 · 独立继续'
          : '已确认继续';
    return { text: '', pills: [{ label }] };
  }
  const intakeStripped = parseIntakeEnvelope(wakeup.isWakeup ? wakeup.text : text);
  const globalStripped = parseGlobalMemoryUpdatesEnvelope(intakeStripped.text);
  const parsed = parseMatterEnvelope(globalStripped.text);
  const m = parsed.matter;
  const pills: BubblePresentation['pills'] = [];
  if (m) {
    pills.push({
      label: '事项 · ' + m.matterTitle + (m.role === 'coordinator' ? ' · 主控' : ''),
      title: m.path ?? m.matterTitle,
    });
  }
  if (globalStripped.updates) {
    const u = globalStripped.updates;
    pills.push({
      label: `全局记忆已同步 · ${u.count} 条`,
      title: u.keys.length ? `v${u.revision}: ${u.keys.join(', ')}` : `v${u.revision}`,
    });
  }
  return {
    text: parsed.text,
    pills,
  };
}
