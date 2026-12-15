export type CardItem = Record<string, unknown> & { type: string };
export interface Section {
  title?: string;
  footer?: string;
  items: CardItem[];
}
export interface View {
  title?: string;
  sections: Section[];
  fallback?: string;
}
export interface Series {
  name?: string;
  tone?: string;
  color?: string;
  points: { label: string; value: number; display?: string }[];
}

export function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
export function string(v: unknown) {
  return typeof v === 'string' ? v : '';
}
export function rows(v: unknown) {
  return Array.isArray(v) ? v.filter(record) : [];
}
export function print(v: unknown) {
  return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
}
export function webLink(v: unknown) {
  if (typeof v !== 'string') return undefined;
  try {
    const url = new URL(v);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
  } catch {
    /* An invalid recorded link has no navigation target. */
  }
  return undefined;
}

export function readView(v: unknown): View | undefined {
  if (!record(v)) return;
  const view = record(v.view) ? v.view : v;
  const sections = typeof view.type === 'string' ? [{ items: [view] }] : view.sections;
  if (!Array.isArray(sections)) return;
  return {
    title: string(view.title),
    fallback: string(view.fallback),
    sections: rows(sections).map((s) => ({
      title: string(s.title),
      footer: string(s.footer),
      items: rows(s.items).filter((it): it is CardItem => typeof it.type === 'string'),
    })),
  };
}
