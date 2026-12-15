// Adapted from Persona, with the set of components this reader can display. See packages/react/licenses/NOTICE.txt.
import { isObject, openTarget } from './action.ts';
const CARD_MOST = 64 << 10,
  PAGES_MOST = 8,
  TEXT_MOST = 2000;
const displayedItems = new Set([
  'text',
  'header',
  'metric',
  'progress',
  'row',
  'link',
  'divider',
  'chart',
  'stat_grid',
  'table',
  'code',
  'empty',
  'breadcrumb',
  'button',
  'field',
  'segmented',
  'html',
]);
/** A card's plain-text fallback, when there is one under the exact field name (never HTML or raw JSON). */
export function cardFallback(raw: unknown): string {
  if (!isObject(raw) || typeof raw.fallback !== 'string') return '';
  return raw.fallback.trim().slice(0, TEXT_MOST);
}

/** The JSON a card is, read and held to the hub's rules, or why it is not one (it then shows its fallback). */
export function checkCard(
  code: string,
): { raw: Record<string, unknown> } | { problem: string; fallback: string } {
  if (new TextEncoder().encode(code).length > CARD_MOST)
    return { problem: 'too_large', fallback: '' };
  let raw: unknown;
  try {
    raw = JSON.parse(code);
  } catch {
    return { problem: 'json', fallback: '' };
  }
  const fallback = cardFallback(raw);
  if (!isObject(raw)) return { problem: 'object', fallback };
  if (!fallback) return { problem: 'fallback', fallback };
  if (typeof raw.type === 'string') {
    const { fallback: fb, ...item } = raw;
    raw = { fallback: fb, sections: [{ items: [item] }] };
  }
  const view = raw as Record<string, unknown>;
  if (!Array.isArray(view.sections)) return { problem: 'sections', fallback };
  const pages = isObject(view.pages) ? view.pages : {};
  if (Object.keys(pages).length > PAGES_MOST) return { problem: 'pages', fallback };
  const ids = new Set<string>();
  const check = (page: unknown, root: boolean): string => {
    if (!isObject(page)) return 'page';
    if (!root && page.pages !== undefined) return 'nested_pages';
    for (const s of Array.isArray(page.sections) ? page.sections : []) {
      for (const it of isObject(s) && Array.isArray(s.items) ? s.items : []) {
        if (!isObject(it)) continue;
        if (
          it.type === 'html' &&
          (typeof it.key !== 'string' ||
            !it.key.trim() ||
            typeof it.html !== 'string' ||
            !it.html.trim())
        )
          return 'html';
        if (it.type === 'html' && typeof it.key === 'string') {
          if (ids.has(it.key)) return 'action_id';
          ids.add(it.key);
        }
        if (it.type === 'field' && it.kind === 'secret') return 'secret';
        for (const a of [it.action, isObject(it.button) ? it.button.action : undefined]) {
          if (!isObject(a)) continue;
          if (typeof a.id !== 'string' || !a.id || ids.has(a.id)) return 'action_id';
          ids.add(a.id);
          const p = actionProblem(a, pages);
          if (p) return p;
        }
      }
    }
    return '';
  };
  const problem =
    check(view, true) ||
    Object.values(pages)
      .map((p) => check(p, false))
      .find(Boolean) ||
    (cardKnown(view) ? '' : 'component');
  return problem ? { problem, fallback } : { raw: view };
}

/** A component this web draws in a card; any other, the whole card shows its fallback, like the hub refuses it. */
const cardItem = (it: Record<string, unknown>) =>
  typeof it.type === 'string' && displayedItems.has(it.type);

/** Whether every component of a card (its pages too) is one this web draws: a live card from a newer hub may not be. */
export function cardKnown(raw: Record<string, unknown>): boolean {
  const pages = isObject(raw.pages) ? Object.values(raw.pages) : [];
  return [raw, ...pages].every((page) => {
    if (!isObject(page)) return true;
    if (typeof page.type === 'string') return cardItem(page);
    const sections = Array.isArray(page.sections) ? page.sections : [];
    return sections.every(
      (s) =>
        !isObject(s) ||
        !Array.isArray(s.items) ||
        s.items.every((it) => !isObject(it) || cardItem(it)),
    );
  });
}

/** checkAssistantAction: exactly one of reply, open, push (a root page) or pop; submit only with reply. */
function actionProblem(a: Record<string, unknown>, pages: Record<string, unknown>): string {
  const push = isObject(a.push) ? a.push : undefined;
  const kinds = [
    typeof a.reply === 'string' && a.reply !== '',
    typeof a.open === 'string' && a.open !== '',
    !!push,
    a.pop === true,
  ].filter(Boolean).length;
  if (kinds !== 1) return 'action_kind';
  if (a.submit === true && !a.reply) return 'action_submit';
  if (typeof a.reply === 'string' && a.reply && !a.reply.trim()) return 'action_reply';
  if (typeof a.open === 'string' && a.open && openProblem(a.open)) return 'action_open';
  if (
    push &&
    (typeof push.page !== 'string' ||
      !push.page ||
      push.ui ||
      push.state ||
      !Object.hasOwn(pages, push.page))
  )
    return 'action_push';
  return '';
}

/** Why `target` may not be opened ("" it may). */
export function openProblem(target: string): string {
  return openTarget(target) ? '' : 'open';
}
