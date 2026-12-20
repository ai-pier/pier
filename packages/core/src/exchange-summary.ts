import type { Detail } from './index.ts';
import { exchangeStartAt } from './timeline.ts';

/** A native status spans steers, but only the closing exchange can own its terminal notice. */
export function summaryExchange(detail: Detail, end: number) {
  const { messages, turns } = detail;
  const start = exchangeStartAt(messages, end - 1);
  const rows = messages.slice(start, end);
  const turnId = rows[0]?.turnId;
  const turn = turnId ? turns?.findLast((entry) => entry.id === turnId) : undefined;
  const status = turn?.status;
  const terminalNotice =
    (status === 'failed' || status === 'interrupted') && messages[end]?.turnId !== turnId
      ? rows.findLast((m) => {
          const p = m.presentation;
          return p?.kind === 'notice' && p.status === status && !!p.title.trim();
        })
      : undefined;
  return { start, rows, turn, terminalNotice };
}

/** Budgets count UTF-16 units. Leave a pair intact if the cut lands between its halves. */
export function clipSummaryText(text: string, max: number) {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
