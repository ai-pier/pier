import { parsePeerMessageEnvelope } from './peer-message.ts';
import type { Agent, Detail } from './index.ts';
import { clipSummaryText, summaryExchange } from './exchange-summary.ts';
import {
  sessionMentionLimits,
  sessionMentionModes,
  type SessionMentionMode,
} from './mcp-contracts.ts';
export { sessionMentionLimits, sessionMentionModes, type SessionMentionMode };
import { sanitizeFailureDetail } from './turn-failure-parse.ts';

const GENERIC_FAILURE_SUMMARIES = new Set([
  '本轮执行失败',
  'turn failed',
  'execution failed',
  'failed',
]);

export interface SessionMention {
  sessionId: string;
  title?: string;
  agent?: Agent;
  deviceName?: string;
  cwd?: string;
  /**
   * 'auto' (default): pure reference when same-device or receiver has MCP;
   * attaches a concise digest when cross-device and receiver lacks MCP.
   */
  mode?: SessionMentionMode;
}

export interface ResolvedSessionMention {
  sessionId: string;
  title: string;
  agent?: Agent;
  deviceName?: string;
  cwd?: string;
  hasSummary: boolean;
  summary?: string;
}

export interface ParsedSessionMention {
  sessionId: string;
  title: string;
  agent?: Agent;
  deviceName?: string;
  cwd?: string;
  summary?: string;
}

const ENVELOPE_OPEN = '<pier-mentions>';
const ENVELOPE_CLOSE = '</pier-mentions>';
const ENVELOPE_REGEX = /^<pier-mentions>\n([\s\S]*?)\n<\/pier-mentions>\s*$/;
const CAPTAIN_ENVELOPE_OPEN_REGEX = /<pier-captain\b[^>]*>/i;
const CAPTAIN_ENVELOPE_REGEX = /<pier-captain\b[^>]*>[\s\S]*?<\/pier-captain>/gi;

/** Strip static `<pier-captain>` role-pointer envelopes cleanly from display text. */
export function stripCaptainEnvelope(raw: string): { text: string; stripped: boolean } {
  if (!CAPTAIN_ENVELOPE_OPEN_REGEX.test(raw)) return { text: raw, stripped: false };
  const replaced = raw.replace(CAPTAIN_ENVELOPE_REGEX, '');
  if (replaced === raw) return { text: raw, stripped: false };
  const text = replaced.replace(/\n{3,}/g, '\n\n').trim();
  return { text, stripped: true };
}

function sanitizeInlineField(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return clipSummaryText(cleaned, maxChars - 1) + '…';
}

/**
 * Shared smart rule: attach a concise digest automatically ONLY when the mentioned
 * session lives on a different device AND the receiving session has no Pier MCP.
 */
export function shouldAutoSummarizeMention(params: {
  receiverDeviceId?: string;
  receiverHasMcp: boolean;
  targetDeviceId?: string;
}): boolean {
  const crossDevice = (params.receiverDeviceId ?? '') !== (params.targetDeviceId ?? '');
  return crossDevice && !params.receiverHasMcp;
}

export function resolveMentionSummaryNeed(
  mode: SessionMentionMode | undefined,
  params: { receiverDeviceId?: string; receiverHasMcp: boolean; targetDeviceId?: string },
): boolean {
  if (mode === 'summary') return true;
  if (mode === 'reference') return false;
  return shouldAutoSummarizeMention(params);
}

/** Extract a concise, token-frugal digest from the target session's latest exchange. */
export function extractMentionDigest(detail: Detail): string {
  const { rows, terminalNotice } = summaryExchange(detail, detail.messages.length);
  const statusTag =
    detail.session.activity.state === 'running'
      ? '[执行中] '
      : detail.session.activity.state === 'failed'
        ? '[执行失败] '
        : detail.session.activity.state === 'waiting-approval'
          ? '[待审批] '
          : detail.session.activity.state === 'waiting-input'
            ? '[待输入] '
            : '';

  if (!rows.length) return statusTag ? statusTag.trim() : '暂无历史消息';
  const notice = terminalNotice?.presentation;
  if (notice?.kind === 'notice') {
    const rawFailureDetail =
      notice.status === 'failed'
        ? (detail.lastFailure?.detail ?? detail.session.lastFailure?.detail)
        : undefined;
    const failureDetail = rawFailureDetail ? sanitizeFailureDetail(rawFailureDetail) : '';
    const titleLower = notice.title.trim().toLowerCase();
    const detailLower = failureDetail.toLowerCase();
    const summary =
      !failureDetail ||
      GENERIC_FAILURE_SUMMARIES.has(detailLower) ||
      detailLower === titleLower ||
      titleLower.includes(detailLower)
        ? notice.title
        : !GENERIC_FAILURE_SUMMARIES.has(titleLower) && detailLower.includes(titleLower)
          ? failureDetail
          : `${notice.title}：${failureDetail}`;
    return sanitizeInlineField(statusTag + summary, sessionMentionLimits.summaryChars);
  }

  const cleanProse = (raw: string) =>
    parsePromptEnvelopes(raw)
      .text.replace(/```persona-view[\s\S]*?```/g, ' ')
      .replace(/```pier-html[\s\S]*?```/g, ' ')
      .replace(/```[\s\S]*?```/g, (block) => {
        const firstLine = block.split('\n')[1]?.trim() ?? '';
        return firstLine ? ` \`${clipSummaryText(firstLine, 60)}\` ` : ' ';
      })
      .replace(/\s+/g, ' ')
      .trim();

  const assistantTexts = rows
    .filter((m) => m.role === 'assistant' && !m.presentation)
    .map((m) => cleanProse(m.text))
    .filter(Boolean);

  if (assistantTexts.length > 0) {
    const conclusion = assistantTexts.at(-1)!;
    return sanitizeInlineField(statusTag + conclusion, sessionMentionLimits.summaryChars);
  }

  const promptText = rows
    .filter((m) => m.role === 'user' && !m.presentation)
    .map((m) => cleanProse(m.text))
    .filter(Boolean)
    .join(' ');
  if (promptText) {
    return sanitizeInlineField(
      `${statusTag}最新指令：${promptText}`,
      sessionMentionLimits.promptFallbackChars,
    );
  }
  return statusTag ? statusTag.trim() : '暂无文本回复';
}

/**
 * Append a compact, deterministically parseable <pier-mentions> block to a prompt
 * so the receiving agent receives exact sessionIds (and concise digests only when needed),
 * while renderers can strip the block and turn @titles into clickable session chips.
 */
export function formatMentionEnvelope(
  text: string,
  mentions: readonly ResolvedSessionMention[],
  options: { receiverHasMcp?: boolean } = {},
): string {
  const deduped: ResolvedSessionMention[] = [];
  const seen = new Set<string>();
  for (const mention of mentions) {
    if (!mention.sessionId || seen.has(mention.sessionId)) continue;
    seen.add(mention.sessionId);
    deduped.push(mention);
    if (deduped.length >= sessionMentionLimits.count) break;
  }
  if (!deduped.length) return text;

  const lines = deduped.map((item) => {
    const title = sanitizeInlineField(
      item.title || item.sessionId,
      sessionMentionLimits.titleChars,
    );
    const parts = [`- @${title}`, `id=${item.sessionId}`];
    if (item.agent) parts.push(`agent=${item.agent}`);
    if (item.deviceName) parts.push(`device=${sanitizeInlineField(item.deviceName, 64)}`);
    if (item.cwd) parts.push(`cwd=${sanitizeInlineField(item.cwd, 160)}`);
    if (item.hasSummary && item.summary) {
      parts.push(
        `summary=${JSON.stringify(sanitizeInlineField(item.summary, sessionMentionLimits.summaryChars))}`,
      );
    }
    return parts.join(' | ');
  });

  if (options.receiverHasMcp) {
    lines.push(
      '[hint] 以上为被提及会话的精确 ID，可用 session_read / session_send / session_wait 协同。',
    );
  }

  const block = `${ENVELOPE_OPEN}\n${lines.join('\n')}\n${ENVELOPE_CLOSE}`;
  return text ? `${text}\n\n${block}` : block;
}

/** Parse a trailing <pier-mentions> block out of a user message cleanly. */
export function parseMentionEnvelope(rawText: string): {
  text: string;
  mentions: ParsedSessionMention[];
} {
  // A path or device label can itself end with the opening tag.
  const start = rawText.lastIndexOf('\n' + ENVELOPE_OPEN + '\n') + 1;
  if (start === 0 && !rawText.startsWith(ENVELOPE_OPEN + '\n'))
    return { text: rawText, mentions: [] };
  const match = ENVELOPE_REGEX.exec(rawText.slice(start));
  if (!match) return { text: rawText, mentions: [] };

  const mentions: ParsedSessionMention[] = [];
  const seen = new Set<string>();
  for (const rawLine of match[1].split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('- @')) continue;
    const segments = line.slice(3).split(' | ');
    const title = segments[0]?.trim() ?? '';
    let sessionId = '';
    let agent: Agent | undefined;
    let deviceName: string | undefined;
    let cwd: string | undefined;
    let summary: string | undefined;

    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.startsWith('id=')) {
        sessionId = seg.slice(3).trim();
      } else if (seg.startsWith('agent=')) {
        agent = seg.slice(6).trim();
      } else if (seg.startsWith('device=')) {
        deviceName = seg.slice(7).trim();
      } else if (seg.startsWith('cwd=')) {
        cwd = seg.slice(4).trim();
      } else if (seg.startsWith('summary=')) {
        const rawVal = seg.slice(8).trim();
        try {
          const parsed = JSON.parse(rawVal);
          if (typeof parsed === 'string') summary = parsed;
        } catch {
          summary = rawVal.replace(/^"|"$/g, '');
        }
      }
    }

    if (sessionId && !seen.has(sessionId)) {
      seen.add(sessionId);
      mentions.push({
        sessionId,
        title: title || sessionId,
        ...(agent && { agent }),
        ...(deviceName && { deviceName }),
        ...(cwd && { cwd }),
        ...(summary && { summary }),
      });
    }
  }

  if (!mentions.length) return { text: rawText, mentions: [] };
  const cleanText = rawText.slice(0, start).replace(/\n\n$/, '');
  return { text: cleanText, mentions };
}

export function parsePromptEnvelopes(raw: string) {
  const { text: afterPeer, meta } = parsePeerMessageEnvelope(raw);
  const { text: afterCaptain, stripped: hasCaptain } = stripCaptainEnvelope(afterPeer);
  return {
    ...parseMentionEnvelope(afterCaptain),
    peer: meta,
    ...(hasCaptain ? { captainEnvelopeStripped: true as const } : {}),
  };
}
