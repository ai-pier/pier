export interface CardReply {
  text: string;
  actionId: string;
  page: string;
  viewId: string;
  values: Readonly<Record<string, string>>;
  /** The original session's complete user message, including the Persona action envelope. */
  protocolText: string;
}
const attr = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&#34;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
/** Mirrors Persona server/internal/assistant/view_actions.go: visible field labels and a machine-readable trailing tag. */
export function composeCardReply(
  request: Omit<CardReply, 'protocolText'>,
  labels: Readonly<Record<string, string>> = {},
  html = false,
): CardReply {
  const values = Object.fromEntries(
    Object.entries(request.values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const body = JSON.stringify(html ? { html: true, values } : { values }).replace(
    /[<>&\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  const lines = [
    request.text,
    ...Object.entries(values).map(
      ([k, v]) => ((Object.hasOwn(labels, k) && labels[k]) || k) + '：' + v,
    ),
  ];
  lines.push(
    `<persona-action view="${attr(request.viewId)}" action="${attr(request.actionId)}">${body}</persona-action>`,
  );
  return { ...request, values, protocolText: lines.join('\n') };
}
