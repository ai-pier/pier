import type { BubblePresentation } from '@ai-pier/core/plugin';
import { parseMatterCallbackEnvelope, parseMatterEnvelope } from '../model.ts';
import { parseGlobalMemoryUpdatesEnvelope } from '../global-memory-model.ts';
import { parseIntakeEnvelope, parseIntakeWakeupEnvelope } from '../intake.ts';

function normalizeTrailingAttributedTag(text: string, tagName: string): string {
  const re = new RegExp(
    `(<${tagName})\\s+[^>\\r\\n]+>(\\r?\\n[\\s\\S]*?\\r?\\n<\\/${tagName}>\\s*)$`,
  );
  return text.replace(re, '$1>$2');
}

function normalizeLeadingEventsTag(text: string): string {
  return text.replace(/^<pier-matter-events(?:\s+[^>\r\n]+)?>(\r?\n)/, (full, nl: string) => {
    const reqMatch = /\brequestId="([^"\r\n<>]+)"/.exec(full);
    return reqMatch
      ? `<pier-matter-events requestId="${reqMatch[1]}">${nl}`
      : `<pier-matter-events>${nl}`;
  });
}

/**
 * Strips plugin envelopes from rendered user bubbles and turns them into
 * compact structured pills.
 */
export function transformMatterBubble(text: string): BubblePresentation {
  const callback = parseMatterCallbackEnvelope(normalizeLeadingEventsTag(text));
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
  const globalStripped = parseGlobalMemoryUpdatesEnvelope(
    normalizeTrailingAttributedTag(intakeStripped.text, 'pier-global-memory-updates'),
  );
  const parsed = parseMatterEnvelope(
    normalizeTrailingAttributedTag(globalStripped.text, 'pier-matter'),
  );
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
