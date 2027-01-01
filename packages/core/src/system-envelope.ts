import { decodeXML } from 'entities';

export type SystemEnvelopeKind =
  | 'events'
  | 'alert'
  | 'handover'
  | 'context'
  | 'wakeup'
  | 'cron'
  | 'memory-updates'
  | 'generic';

export type SystemEnvelopeTone = 'neutral' | 'info' | 'positive' | 'warning' | 'danger';

export interface SystemEnvelopeEventItem {
  title: string;
  scopeTitle?: string;
  scopeId?: string;
  sessionId?: string;
  supervisorSessionId?: string;
  delegationId?: string;
  status?: string;
  rounds?: string;
  eventType?: string;
  goal?: string;
  doneWhen?: string;
  digest?: string;
  reason?: string;
  raisedBy?: string;
  escalationRevision?: string;
  failureKind?: string;
  code?: string;
  resetsAt?: string;
  escalation?: string;
  options?: string[];
  rawFields: Record<string, string>;
}

export interface SystemEnvelopeSection {
  id?: string;
  title: string;
  body: string;
  kind: 'report' | 'guidance' | 'pack' | 'memory-refs' | 'session-refs' | 'detail';
}

export interface SystemEnvelopeTraceMeta {
  tagName: string;
  requestId?: string;
  sessionIds: string[];
  delegationIds: string[];
  scopeIds: string[];
  attributes: Record<string, string>;
}

export interface ParsedSystemEnvelope {
  kind: SystemEnvelopeKind;
  tone: SystemEnvelopeTone;
  tagName: string;
  attributes: Record<string, string>;
  redirectNotice?: string;
  title: string;
  scopeTitle?: string;
  status?: string;
  summary: string;
  items: SystemEnvelopeEventItem[];
  role?: string;
  fromSessionIds?: string[];
  toSessionId?: string;
  note?: string;
  memoryKeys?: string[];
  sections: SystemEnvelopeSection[];
  trace: SystemEnvelopeTraceMeta;
  raw: string;
}

export interface ParsedSystemEnvelopesResult {
  envelopes: ParsedSystemEnvelope[];
  humanBody: string;
  hasSystemEnvelope: boolean;
  isStandalone: boolean;
}

const RESERVED = new Set(['peer-message', 'mentions']);
const REDIRECT_RE = /^\[自动转投：([^\r\n]+)\]\r?\n+/;
const MULTILINE_TAG_RE =
  /^<pier-([a-z0-9-]+)((?:\s+[^>\r\n]*)?)>\r?\n([\s\S]*?)(?:\r?\n)?<\/pier-\1>[ \t]*(?:\r?\n|$)/i;
const SINGLELINE_TAG_RE =
  /^<pier-([a-z0-9-]+)((?:\s+[^>\r\n]*)?)>([^\r\n]*)<\/pier-\1>[ \t]*(?:\r?\n|$)/i;
const ATTR_RE = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const CRON_PREFIX_RE =
  /^\[(?:定时唤醒|定时巡检|Cron Wakeup)\s*[·：:]\s*([^\r\n\]]+)\]\r?\n([\s\S]*)$/;
const REPORT_HEADER_RE = /^子会话终稿（([^）\r\n]+)）$/;
const GUIDANCE_RE =
  /^(?:no_progress 巡检告警：|人工中断：|doneWhen 清单：|waiting-approval |escalation \/ needs-human |成员异常：|失败改派（|限流提示（|上下文超限（|失败待核实（|验收：|单向升级告警（|\[hint\])/;
const SUFFIX_RULES: ReadonlyArray<readonly [string, SystemEnvelopeKind, boolean]> = [
  ['-events', 'events', true],
  ['-escalation-alert', 'alert', true],
  ['-alert', 'alert', true],
  ['-handover', 'handover', true],
  ['-context', 'context', true],
  ['-wakeup', 'wakeup', false],
  ['-cron', 'cron', false],
  ['-memory-updates', 'memory-updates', false],
];

const clip = (v: string, max: number) => {
  const s = v.replace(/\s+/g, ' ').trim();
  return s.length <= max
    ? s
    : s.slice(0, Math.max(1, max - 1)).replace(/[\uD800-\uDBFF]$/, '') + '…';
};
const pushUnique = (list: string[], ...vals: (string | undefined)[]) => {
  for (const v of vals) {
    const t = v?.trim();
    if (t && !list.includes(t)) list.push(t);
  }
};
const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};
const decodeField = (raw: string): string => {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    const p = parseJson(t);
    return decodeXML(typeof p === 'string' ? p : t.slice(1, -1));
  }
  return decodeXML(t);
};

function parsePipeMap(line: string) {
  const decoded: Record<string, string> = {};
  const raw: Record<string, string> = {};
  let start = 0;
  let quoted = false;
  let esc = false;
  for (let i = 0; i <= line.length; i++) {
    const c = line[i];
    if (esc) esc = false;
    else if (c === '\\' && quoted) esc = true;
    else if (c === '"') quoted = !quoted;
    else if (
      i === line.length ||
      (!quoted && c === '|' && line[i - 1] === ' ' && line[i + 1] === ' ')
    ) {
      const seg = line.slice(start, i === line.length ? i : i - 1);
      const eq = seg.indexOf('=');
      if (eq > 0) {
        const k = seg.slice(0, eq).trim();
        const v = seg.slice(eq + 1).trim();
        if (k) {
          raw[k] = v;
          decoded[k] = decodeField(v);
        }
      }
      start = i + 2;
    }
  }
  return { decoded, raw };
}

function classifySuffix(suffix: string): { kind: SystemEnvelopeKind; domain?: string } {
  const lower = suffix.toLowerCase();
  if (lower === 'cron' || lower.startsWith('cron-')) return { kind: 'cron' };
  for (const [ending, kind, hasDomain] of SUFFIX_RULES) {
    if (lower === ending.slice(1)) return { kind };
    if (lower.endsWith(ending)) {
      const domain = hasDomain ? lower.slice(0, -ending.length) : undefined;
      return domain ? { kind, domain } : { kind };
    }
  }
  return { kind: 'generic' };
}

interface LeadingBlock {
  suffix: string;
  tagName: string;
  attributes: Record<string, string>;
  redirectNotice?: string;
  innerBody: string;
  rawBlock: string;
  rest: string;
}

function matchLeadingTag(source: string): LeadingBlock | null {
  let cursor = 0;
  let redirectNotice: string | undefined;
  const rm = REDIRECT_RE.exec(source);
  if (rm && source.slice(rm[0].length).startsWith('<pier-')) {
    redirectNotice = rm[1]?.trim();
    cursor = rm[0].length;
  }
  const head = source.slice(cursor);
  if (!head.startsWith('<pier-') && !head.startsWith('<PIER-')) return null;
  const m = MULTILINE_TAG_RE.exec(head) ?? SINGLELINE_TAG_RE.exec(head);
  if (!m) return null;
  const suffix = m[1]!.toLowerCase();
  if (RESERVED.has(suffix)) return null;
  const attributes: Record<string, string> = {};
  for (const a of (m[2] ?? '').matchAll(ATTR_RE)) {
    if (a[1]) attributes[a[1]] = decodeXML(a[2] ?? a[3] ?? '');
  }
  return {
    suffix,
    tagName: `pier-${suffix}`,
    attributes,
    redirectNotice,
    innerBody: m[3] ?? '',
    rawBlock: source.slice(0, cursor + m[0].length).trimEnd(),
    rest: head.slice(m[0].length).replace(/^(?:\r?\n)+/, ''),
  };
}

function parseEventLine(rawLine: string, domain?: string): SystemEnvelopeEventItem | null {
  const line = rawLine.trim();
  if (!line) return null;
  const content = line.startsWith('- ') ? line.slice(2) : line;
  const { decoded: f, raw } = parsePipeMap(content);
  if (!Object.keys(f).length) {
    const b = /^\[([^\]]+)\]\s*(.+)$/.exec(content);
    return b
      ? { title: clip(b[2]!, 120), status: b[1]!.trim(), rawFields: {} }
      : { title: clip(content, 120), rawFields: {} };
  }
  const scopeTitle = (domain ? f[domain] : undefined) || f.group || f.scope;
  const scopeId = (domain ? f[`${domain}Id`] : undefined) || f.groupId || f.scopeId;
  const sessionId = f.sessionId || f.childSessionId;
  const eventStatus: Record<string, string> = {
    member_failed: 'failed',
    member_interrupted: 'interrupted',
  };
  const status = f.status || (f.event ? (eventStatus[f.event] ?? f.event) : undefined);
  const rawOpts = raw.options?.trim();
  const p = rawOpts?.startsWith('[') && rawOpts.endsWith(']') ? parseJson(rawOpts) : undefined;
  const opts = Array.isArray(p)
    ? p.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(decodeXML)
    : [];
  const title =
    f.child || f.title || f.goal || scopeTitle || sessionId || f.delegationId || clip(content, 120);
  const item: SystemEnvelopeEventItem = {
    ...f,
    title,
    scopeTitle,
    scopeId,
    sessionId,
    status,
    eventType: f.event,
    options: opts.length ? opts : undefined,
    rawFields: f,
  };
  return item;
}

function splitEventsTail(
  tail: string,
  items: readonly SystemEnvelopeEventItem[],
): SystemEnvelopeSection[] {
  const norm = tail.replace(/\r\n/g, '\n').trim();
  if (!norm) return [];
  const lines = norm.split('\n');
  let footerStart = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i]!.trim();
    if (!t) continue;
    if (GUIDANCE_RE.test(t)) footerStart = i;
    else break;
  }
  const sections: SystemEnvelopeSection[] = [];
  const before = lines.slice(0, footerStart).join('\n').trim();
  if (before) {
    let curId: string | undefined;
    let buf: string[] = [];
    const leading: string[] = [];
    const flush = () => {
      const body = curId ? buf.join('\n').trim() : '';
      if (curId && body) {
        const hit = items.find((i) => i.delegationId === curId);
        sections.push({
          id: curId,
          title: hit?.title ? `子会话终稿 · ${clip(hit.title, 48)}` : '子会话终稿',
          body,
          kind: 'report',
        });
      }
      buf = [];
    };
    for (const line of before.split('\n')) {
      const m = REPORT_HEADER_RE.exec(line.trim());
      if (m) {
        flush();
        curId = m[1]?.trim();
      } else (curId ? buf : leading).push(line);
    }
    flush();
    const extra = leading.join('\n').trim();
    if (extra) sections.push({ title: '附加内容', body: extra, kind: 'detail' });
  }
  const guidance = lines.slice(footerStart).join('\n').trim();
  if (guidance) sections.push({ title: '系统指引', body: guidance, kind: 'guidance' });
  return sections;
}

function collectTrace(
  block: LeadingBlock,
  items: readonly SystemEnvelopeEventItem[],
  domain?: string,
  extraSessions: readonly string[] = [],
  extraScopes: readonly string[] = [],
): SystemEnvelopeTraceMeta {
  const sessionIds: string[] = [];
  const delegationIds: string[] = [];
  const scopeIds: string[] = [];
  const a = block.attributes;
  pushUnique(sessionIds, a.fromSessionId, a.sessionId, ...extraSessions);
  pushUnique(delegationIds, a.delegationId);
  pushUnique(scopeIds, domain ? a[`${domain}Id`] : undefined, ...extraScopes);
  for (const i of items) {
    pushUnique(sessionIds, i.sessionId, i.supervisorSessionId);
    pushUnique(delegationIds, i.delegationId);
    pushUnique(scopeIds, i.scopeId);
  }
  return {
    tagName: block.tagName,
    requestId: a.requestId,
    sessionIds,
    delegationIds,
    scopeIds,
    attributes: a,
  };
}

function makeEnvelope(
  block: LeadingBlock,
  init: Pick<ParsedSystemEnvelope, 'kind' | 'tone' | 'title' | 'summary'> &
    Partial<
      Omit<
        ParsedSystemEnvelope,
        'kind' | 'tone' | 'title' | 'summary' | 'tagName' | 'attributes' | 'redirectNotice'
      >
    >,
): ParsedSystemEnvelope {
  return {
    tagName: block.tagName,
    attributes: block.attributes,
    redirectNotice: block.redirectNotice,
    items: [],
    sections: [],
    trace: init.trace ?? collectTrace(block, init.items ?? []),
    raw: block.rawBlock,
    ...init,
  };
}

function parseHandover(block: LeadingBlock, domain?: string): ParsedSystemEnvelope {
  const [header = '', ...restLines] = block.innerBody.replace(/\r\n/g, '\n').split('\n');
  const first = header ? parsePipeMap(header).decoded : {};
  const scopeTitle = (domain ? first[domain] : undefined) || first.group;
  const scopeId = first.id || (domain ? first[`${domain}Id`] : undefined);
  const fromIds = first.from
    ?.split(',')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('+'));
  const findVal = (prefix: string) => {
    const line = restLines.find((l) => l.trim().startsWith(prefix));
    return line ? decodeField(line.trim().slice(prefix.length)) : undefined;
  };
  const note = findVal('note=');
  const detail = restLines.join('\n').trim();
  const guidance = block.rest.trim();
  return makeEnvelope(block, {
    kind: 'handover',
    tone: 'info',
    title: scopeTitle || '主控交接',
    scopeTitle,
    summary: clip(note || findVal('summary=') || '已接管未完结托管单与上下文摘要', 140),
    fromSessionIds: fromIds?.length ? fromIds : undefined,
    toSessionId: first.to,
    note,
    sections: [
      ...(detail ? [{ title: '交接上下文', body: detail, kind: 'detail' as const }] : []),
      ...(guidance ? [{ title: '交接说明', body: guidance, kind: 'guidance' as const }] : []),
    ],
    trace: collectTrace(
      block,
      [],
      domain,
      [first.to ?? '', ...(fromIds ?? [])],
      scopeId ? [scopeId] : [],
    ),
    raw: guidance ? `${block.rawBlock}\n\n${guidance}` : block.rawBlock,
  });
}

function parseContext(block: LeadingBlock): ParsedSystemEnvelope {
  const norm = block.innerBody.replace(/\r\n/g, '\n').trim();
  let role: string | undefined;
  let scopeTitle: string | undefined;
  const memoryKeys: string[] = [];
  const items: SystemEnvelopeEventItem[] = [];
  const sections: SystemEnvelopeSection[] = [];
  let kind: SystemEnvelopeSection['kind'] = 'detail';
  let title = '上下文包';
  let buf: string[] = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    if (body) sections.push({ kind, title, body });
    buf = [];
  };
  for (const line of norm.split('\n')) {
    const t = line.trim();
    const pm = /^\[pack(?:\s+([^\]]+))?\]$/.exec(t);
    if (pm) {
      flush();
      kind = 'pack';
      role = /\brole=([^\s\]]+)/.exec(pm[1] ?? '')?.[1]?.trim() || role;
      scopeTitle = /\binherited=(.+)$/.exec(pm[1] ?? '')?.[1]?.trim() || scopeTitle;
      title = role ? `角色上下文 (${role})` : '角色上下文';
    } else if (t === '[memory_refs]' || t === '[session_refs]') {
      flush();
      kind = t === '[memory_refs]' ? 'memory-refs' : 'session-refs';
      title = t === '[memory_refs]' ? '引用记忆' : '参考会话';
    } else {
      if (kind === 'memory-refs' && t.startsWith('- '))
        pushUnique(memoryKeys, /^- ([a-z0-9._-]+)\b/i.exec(t)?.[1]);
      else if (kind === 'session-refs' && t.startsWith('- ')) {
        const item = parseEventLine(t);
        if (item) items.push(item);
      }
      buf.push(line);
    }
  }
  flush();
  const parts = [
    role && `role=${role}`,
    memoryKeys.length && `${memoryKeys.length} 项记忆`,
    items.length && `${items.length} 个参考会话`,
  ].filter(Boolean);
  return makeEnvelope(block, {
    kind: 'context',
    tone: 'neutral',
    title: scopeTitle || (role ? `上下文包 · ${role}` : '上下文包'),
    scopeTitle,
    role,
    memoryKeys: memoryKeys.length ? memoryKeys : undefined,
    summary: parts.join(' · ') || clip(norm, 120) || '派发上下文包',
    items,
    sections,
  });
}

const WARN_STATUS = new Set(['needs-human', 'waiting-approval']);
const WARN_EVENT = new Set(['no_progress', 'member_interrupted']);
const WAKEUP_TITLES: Record<string, string> = {
  coordinator: '已确认归组 · 主控',
  dismiss: '已忽略归组 · 独立继续',
};

function resolveTone(
  kind: 'events' | 'alert',
  items: readonly SystemEnvelopeEventItem[],
  raisedBy?: string,
): SystemEnvelopeTone {
  if (kind === 'alert') return raisedBy === 'system' ? 'danger' : 'warning';
  if (items.some((i) => i.failureKind || i.status === 'failed' || i.eventType === 'member_failed'))
    return 'danger';
  if (
    items.some(
      (i) =>
        (i.status && WARN_STATUS.has(i.status)) ||
        (i.eventType && WARN_EVENT.has(i.eventType)) ||
        i.escalation,
    )
  )
    return 'warning';
  return items.length > 0 && items.every((i) => i.status === 'completed') ? 'positive' : 'info';
}

function buildEnvelope(block: LeadingBlock) {
  const { kind, domain } = classifySuffix(block.suffix);
  const inner = block.innerBody.replace(/\r\n/g, '\n').trim();
  if (kind === 'handover') return { consumedRest: true, envelope: parseHandover(block, domain) };
  if (kind === 'context') return { consumedRest: false, envelope: parseContext(block) };

  if (kind === 'events' || kind === 'alert') {
    const items = inner
      .split('\n')
      .map((l) => parseEventLine(l, domain))
      .filter((x): x is SystemEnvelopeEventItem => x !== null);
    const tail = block.rest.trim();
    const sections =
      kind === 'events'
        ? splitEventsTail(tail, items)
        : tail
          ? [{ title: '告警指引', body: tail, kind: 'guidance' as const }]
          : [];
    const first = items[0];
    const raisedBy = first?.raisedBy || block.attributes.raisedBy;
    const isAlert = kind === 'alert';
    const report = sections.find((s) => s.kind === 'report')?.body;
    const summaryText = isAlert
      ? first?.reason || first?.digest || inner
      : items.length === 1 && first
        ? first.digest || first.reason || first.goal || report || ''
        : items.length > 1
          ? items
              .slice(0, 3)
              .map((i) => `${clip(i.title, 28)}${i.status ? ` (${i.status})` : ''}`)
              .join(' · ')
          : inner;
    const title = isAlert
      ? first?.goal || first?.title || first?.scopeTitle || '升级告警'
      : first?.title || '系统事件回执';
    const status = isAlert
      ? raisedBy
        ? `raisedBy:${raisedBy}`
        : 'needs-human'
      : items.length === 1
        ? first?.status
        : undefined;
    return {
      consumedRest: true,
      envelope: makeEnvelope(block, {
        kind,
        tone: resolveTone(kind, items, raisedBy),
        title: clip(title, 96),
        scopeTitle: first?.scopeTitle,
        status,
        summary: clip(summaryText, 140),
        items,
        sections,
        trace: collectTrace(block, items, domain),
        raw: tail ? `${block.rawBlock}\n\n${tail}` : block.rawBlock,
      }),
    };
  }

  const a = block.attributes;
  const attr = a.jobName || a.name || a.title || a.kind;
  const title =
    kind === 'wakeup'
      ? (WAKEUP_TITLES[a.kind ?? ''] ?? (attr || '系统唤醒'))
      : kind === 'cron'
        ? attr || '定时任务唤醒'
        : kind === 'memory-updates'
          ? '全局记忆同步'
          : attr || block.tagName;
  return {
    consumedRest: false,
    envelope: makeEnvelope(block, {
      kind,
      tone: kind === 'cron' || kind === 'wakeup' ? 'info' : 'neutral',
      title: clip(title, 96),
      summary: clip(inner || title, 140),
      sections: inner ? [{ title: '报文内容', body: inner, kind: 'detail' }] : [],
    }),
  };
}

/** Pure, idempotent parser for leading Pier `<pier-*>` system protocol envelopes. */
export function parseSystemEnvelopes(rawText: string): ParsedSystemEnvelopesResult {
  if (!rawText) {
    return { envelopes: [], humanBody: rawText, hasSystemEnvelope: false, isStandalone: false };
  }
  const envelopes: ParsedSystemEnvelope[] = [];
  let remaining = rawText;
  while (remaining) {
    const matched = matchLeadingTag(remaining);
    if (!matched) break;
    const { envelope, consumedRest } = buildEnvelope(matched);
    envelopes.push(envelope);
    remaining = consumedRest ? '' : matched.rest;
  }
  const cron = !envelopes.length ? CRON_PREFIX_RE.exec(remaining) : null;
  if (cron) {
    const name = clip(cron[1]!, 80);
    const body = cron[2]!.trim();
    const env = buildEnvelope({
      suffix: 'cron',
      tagName: 'pier-cron',
      attributes: { name },
      innerBody: '',
      rawBlock: rawText,
      rest: body,
    }).envelope;
    env.summary = clip(body || name, 140);
    envelopes.push(env);
    remaining = body;
  }
  const humanBody = envelopes.length > 0 ? remaining.trim() : rawText;
  return {
    envelopes,
    humanBody,
    hasSystemEnvelope: envelopes.length > 0,
    isStandalone: envelopes.length > 0 && !humanBody,
  };
}
