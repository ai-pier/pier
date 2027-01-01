import { cleanMarkdownText } from './markdown-text.ts';
import type { CaptainDecisionOption } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';

export interface TurnSpeechAct {
  hasUserChoicePrompt: boolean;
  hasUserConfirmPrompt: boolean;
  hasHighRiskDirective: boolean;
  hasUnresolvedUserBlocker: boolean;
  isAcknowledgmentOrReceipt: boolean;
  isUnilateralParentHandoff: boolean;
}

export interface TurnDiscourseAnalysis {
  rawCoreText: string;
  normalizedText: string;
  options: CaptainDecisionOption[];
  distinctOptionKeys: string[];
  hasExplicitMultiChoicePrompt: boolean;
  speechAct: TurnSpeechAct;
  extractedQuestion?: string;
  questionFingerprint?: string;
}

interface ParsedLine {
  cleaned: string;
  isOptionDefinition: boolean;
}

const POLITE_CLOSING_PATTERNS: readonly RegExp[] = [
  /(?:如果|若)?还有(?:什么|任何|其他)?(?:需要(?:我)?(?:帮忙|协助|处理|做|继续|调整|补充|查看)的?|问题|需求)(?:吗|么)?[？?。!！\s]*$/iu,
  /需要我(?:再|继续)?(?:帮忙|协助|做|处理)(?:什么|别的|其他(?:事情|任务)?)?(?:吗|么)?[？?。!！\s]*$/iu,
  /如(?:果)?有(?:任何|其他)?(?:问题|需要|建议).*?(?:随时)?(?:告诉我|联系我|回复我)[。!！\s]*$/iu,
  /(?:请|可以)?(?:随时)?告诉我(?:下一步|需要做什么)?[。!！\s]*$/iu,
  /(?:is there )?anything else (?:i can|you(?:'d| would) like me to) (?:help(?: you)? with|do)\??\s*$/i,
  /let me know if (?:you need|there(?:'s| is)) anything else[.!?]?\s*$/i,
  /would you like me to help with anything else\??\s*$/i,
  /shall i help with anything else\??\s*$/i,
];

const OPTION_DEFINITION_RE =
  /^(?:[-*•]\s*|\d+[.)、]\s*|[（(]\d+[）)]\s*)?(?:(方案|选项|路径)\s*([A-Z1-9一二三四])|(Option|Plan)\s*([A-Z1-9]))(?:\s*[（(]([^）)]{1,48})[）)])?(?:\s*[:：\-—–]\s*(.*)|\s*)$/i;

const INLINE_ZH_OPTION_RE = /(?:方案|选项|路径)\s*([A-Z1-9一二三四])(?![A-Za-z0-9])/giu;
const INLINE_EN_OPTION_RE = /\b(?:option|plan)\s*([A-Z1-9])\b/gi;
const RECOMMENDED_MARKER_RE = /推荐|建议采用|优选|\brecommended\b|\bpreferred\b/iu;

const EXPLICIT_MULTI_CHOICE_PATTERNS: readonly RegExp[] = [
  /二选一|三选一|多选一|如何取舍|需要取舍|怎么选|选哪(?:个|一个|条路?|种|项)|走哪(?:条路?|个方案)/u,
  /(?:选|采用|走|用)\s*(?:方案|选项|路径)\s*[A-Z1-9一二三四].{0,48}(?:还是|或(?:者)?)\s*(?:方案|选项|路径)?\s*[A-Z1-9一二三四]/iu,
  /(?:方案|选项|路径)\s*[A-Z1-9一二三四].{0,32}还是\s*(?:方案|选项|路径)\s*[A-Z1-9一二三四]/iu,
  /\b(?:which\s+(?:option|plan|approach|path)|choose\s+between|pick\s+between|go\s+with\s+(?:option|plan)\s*[A-Z1-9]\s+or\s+(?:option|plan)?\s*[A-Z1-9]|should\s+(?:i|we)\s+(?:use|choose|pick|go\s+with)\s+.{1,48}\s+or\s+)/i,
];

const USER_CHOICE_IMPERATIVE_RE =
  /(?:请(?:你|您)?(?:选择|拍板|决定|裁决|定夺|选定|敲定)|需要(?:你|您)(?:的|来)?(?:选择|拍板|决定|裁决|定夺|选定|敲定)|等待(?:你|您)(?:的)?(?:选择|拍板|决定|裁决|定夺)|\b(?:please\s+(?:choose|pick|select|decide)|awaiting\s+your\s+(?:choice|decision)|needs?\s+your\s+(?:choice|decision))\b)/iu;

const DIRECT_CONFIRM_IMPERATIVE_RE =
  /(?:请(?:你|您)?(?:确认|审批|授权|批复|同意|放行)|需要(?:你|您)(?:的|来)?(?:确认|拍板|决定|授权|审批|同意|放行)|等待(?:你|您)(?:的)?(?:确认|拍板|决定|授权|审批|批复)|\b(?:please\s+(?:confirm|approve|sign\s*off|authorize)|needs?\s+(?:your\s+)?(?:approval|decision|confirmation|sign-?off)|awaiting\s+(?:your\s+)?(?:confirmation|approval|decision|sign-?off)|ready\s+for\s+your\s+(?:approval|confirmation|sign-?off)|confirm\s+before\s+(?:i|we)?\s*(?:deploy|release|merge|delete|drop|push|proceed|execute))\b)/iu;

const DIRECT_DECISION_IMPERATIVE_RE = new RegExp(
  `${USER_CHOICE_IMPERATIVE_RE.source}|${DIRECT_CONFIRM_IMPERATIVE_RE.source}`,
  'iu',
);

const PAST_OR_NEGATED_PREFIX_RE =
  /(?:已|已经|此前|之前|刚才|曾|无需|不用|不必|不需要|不再|未)\s*(?:请|由|按)?(?:你|您|用户)?\s*$/u;

const ZH_QUESTION_CONFIRM_CUE_RE =
  /(?:是否|能否|可否|要不要|需不需要|可以.{0,20}[吗么]|按.{0,12}来[吗么]|同意[吗么]|继续[吗么]|执行[吗么]|批准[吗么]|确认[吗么]|合并[吗么]|合入[吗么]|发布[吗么]|上线[吗么]|开启[吗么]|启用[吗么]|关闭[吗么]|切换[吗么]|删除[吗么]|覆盖[吗么]|回滚[吗么]|签署[吗么]|行不行|好不好)/u;

const EN_QUESTION_CONFIRM_CUE_RE =
  /\b(?:should\s+(?:i|we)\s+(?:proceed|continue|deploy|release|merge|delete|rollback|apply|run|switch|enable|disable|push|execute)|can\s+(?:i|we)\s+(?:proceed|continue|deploy|release|merge|go\s+ahead|push|execute)|do\s+you\s+(?:want\s+(?:me|us)\s+to|approve|confirm)|would\s+you\s+like\s+(?:me|us)\s+to\s+(?:proceed|deploy|release|merge|delete|apply|switch)|please\s+(?:confirm|approve|choose|decide))\b/i;

const ZH_SHIFOU_ACTION_RE =
  /是否(?:继续|执行|提交|发布|上线|合并|合入|推送|删除|清空|覆盖|回滚|签署|切换|强制|采用|启用|开启|保留|关闭|修改)/u;

const INDIRECT_SHIFOU_PREFIX_RE =
  /(?:核查|检查|校验|验证|排查|判断|观察|评估|查看|看下|看一下|确认(?:一下|过)?|检测|测试|追踪|跟踪|统计|分析|监控|了解|明确|查明|区分|识别|决定过|取决于|无论|不管|若|如果|如)\s*(?:一下|下|过|其|它|该|当前|本次|线上)?\s*$/u;

const DECLARATIVE_RESULT_SUFFIX_RE =
  /(?:已确认|已命中|未命中|已通过|已生效|已合并|已完成|已核查|正常|无异常|结论|结果)/u;

const HIGH_RISK_CONCEPT_ZH_RE =
  /(?:签署|合同|发布|上线|合并|合入|删除|清空|覆盖|回滚|强制(?:推送|覆盖|切)?|生产(?:环境|库|索引|配置|流量)?|不可逆|破坏性|迁移|扣款|支付|高风险|对外(?:发送|同步|通知|公告|广播)|外发|发群|群公告|发送.{0,12}(?:消息|邮件|通知|请审))/u;

const HIGH_RISK_CONCEPT_EN_RE =
  /\b(?:breaking\s+change|force\s+push|drop\s+table|delete\s+production|irreversible|destructive|production\s+(?:release|deploy(?:ment)?|db|database|migration|cutover)|deploy(?:ing)?\s+to\s+prod(?:uction)?|sign\s+contract|external\s+(?:message|notification|broadcast|email|announcement))\b/i;

const COMPLETED_BROADCAST_RE =
  /(?:(?:生产|Prod)\s*(?:发布|上线|部署|迁移|切换)\s*(?:已|已经)?(?:完成|结束|成功)|已(?:完成|结束)\s*(?:生产|Prod)?\s*(?:发布|上线|部署|合并|迁移)|\b(?:completed|finished|succeeded|deployed|released|merged)\s+(?:the\s+)?(?:production\s+)?(?:release|deployment|migration|cutover)|\b(?:production\s+)?(?:release|deployment|migration)\s+(?:completed|finished|succeeded|is\s+live|went\s+live)\b)/iu;

const BLOCKER_CONCEPT_RE =
  /(?:无法自行决定|存在歧义|信息不足无法继续|缺少(?:关键)?(?:凭证|权限|配置|参数|密钥|token)|被阻塞|卡住无法继续|\b(?:blocked\s+on|cannot\s+proceed\s+without|unable\s+to\s+proceed\s+without|missing\s+(?:credentials|permission|config|secret|api\s+key)|ambiguous\s+requirement)\b)/iu;

const BLOCKER_RESOLVED_OR_HANDOFF_RE =
  /(?:已解决|已解除|不再阻塞|已止步并(?:单向)?汇报|待.{0,24}自动(?:执行|接续|跑完)|已挂载.{0,24}自动|\b(?:unblocked|resolved|no\s+longer\s+blocked)\b)/iu;

const RECEIPT_OPENING_RE =
  /^(?:收到(?:确认|指令|批准|授权|放行|回复)?|好的[，,。！!]?\s*(?:已|马上|立刻|继续)|明白[，,。！!]?\s*(?:已|马上|继续)|已(?:立即|即刻|按(?:确认|建议|要求|当前方案))?(?:落实|落位|执行|安排|挂载|挂好|启动|开始|接续|推进|转交|放行|完成)|定时待命|记忆与上报)/u;

const RECEIPT_FRAMING_RE =
  /(?:收到确认|已立即落实|已全部落位|继续按当前方案推进|定时已挂好|无需(?:回复|额外操作|人工介入|进一步操作)|不用回复|不需回复|\b(?:got\s+it|acknowledged|confirmed|understood)[,.\s!]+(?:continuing|proceeding|scheduled|applied|running|i(?:'ll| will|'ve| have))|\bno\s+(?:reply|action)\s+(?:needed|required)\b)/iu;

const UNILATERAL_PARENT_HANDOFF_RE =
  /(?:(?:单向)?(?:汇报|上报|同步|转交|回传|提交)(?:给|至)?(?:父|上级|总)主控|(?:已|并)(?:向|给)(?:父|上级|总)主控(?:单向)?(?:汇报|上报|同步|转交|简报)|单向(?:汇报|简报|同步|通知).{0,16}(?:无需回复|不用回复|不需回复|父主控)|\b(?:unilateral(?:ly)?\s+(?:report(?:ed|ing)?|hand(?:ed|ing)?\s+off|sync(?:ed|ing)?)\s+to\s+(?:the\s+)?parent|reported\s+upward\s+to\s+(?:the\s+)?parent\s+(?:coordinator|lead))\b)/iu;

const PURE_RECEIPT_LINE_PREFIX_RE =
  /^(?:收到(?:确认|指令|回复)?|已立即落实|已全部落位|继续按当前方案推进|定时待命|记忆与上报|进展同步|进度更新|状态同步|当前状态)/u;

const BARE_IMPERATIVE_STRIP_RE =
  /(?:请(?:你|您)?(?:确认|拍板|选择|决定|裁决|定夺|审批|授权)|需要(?:你|您)(?:的|来)?(?:确认|拍板|选择|决定|裁决|定夺|审批|授权)|等待(?:你|您)(?:的)?(?:确认|拍板|选择|决定|审批|授权)|\b(?:please\s+(?:confirm|choose|pick|select|approve|decide)|awaiting\s+your\s+(?:decision|approval|confirmation))\b|[\s:：,，。!！\-—–])/giu;

const TRAILING_NOTE_PAREN_RE = /^\s*(?:（[^）\n]{1,24}）|\([^)\n]{1,24}\))/;
const ZH_NUMERAL_TO_KEY: Record<string, string> = { 一: '1', 二: '2', 三: '3', 四: '4' };

function canonicalOptionKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  return ZH_NUMERAL_TO_KEY[trimmed] ?? trimmed.toUpperCase();
}

function stripFencedCodeBlocks(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const fences: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^[ \t]*```/.test(lines[i]!)) fences.push(i);
  }
  if (fences.length < 2) return raw;
  const out: string[] = [];
  let f = 0;
  for (let i = 0; i < lines.length; i += 1) {
    while (f + 1 < fences.length && i > fences[f + 1]!) f += 2;
    if (f + 1 < fences.length && i >= fences[f]! && i <= fences[f + 1]!) continue;
    out.push(lines[i]!);
  }
  return out.join('\n');
}

export function stripPoliteClosingQuestions(text: string): string {
  let cleaned = text.trim();
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const pattern of POLITE_CLOSING_PATTERNS) {
      const next = cleaned.replace(pattern, '').trim();
      if (next !== cleaned) {
        cleaned = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return cleaned;
}

export function normalizeQuestionFingerprint(question: string): string {
  return cleanMarkdownText(question)
    .replace(/[（(][^）)]{0,24}(?:推荐|建议|recommended)[^）)]{0,24}[）)]/giu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .slice(0, 160);
}

/**
 * O(n) sentence splitter preserving parenthesized questions (`PASS（请确认是否推送？）`),
 * trailing recommendation hints (`是否开启？（推荐开启）`), and dotted identifiers (`svc.core.infra`).
 */
function splitLineIntoSentences(line: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  let depth = 0;
  const pushSlice = (end: number) => {
    const seg = line.slice(start, end).trim();
    if (seg) sentences.push(seg);
    start = end;
  };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') {
      depth += 1;
    } else if (ch === ')' || ch === '）' || ch === ']' || ch === '】') {
      if (depth > 0) depth -= 1;
      if (depth === 0 && i > start && (line[i - 1] === '？' || line[i - 1] === '?')) {
        pushSlice(i + 1);
      }
    } else if (depth === 0) {
      if (ch === '？' || ch === '?') {
        const next = i + 1 < line.length ? line[i + 1]! : '';
        if (ch === '?' && /[A-Za-z0-9_=&/%]/.test(next)) continue;
        const note = TRAILING_NOTE_PAREN_RE.exec(line.slice(i + 1));
        const end = i + 1 + (note ? note[0].length : 0);
        pushSlice(end);
        i = end - 1;
      } else if (ch === '。' || ch === '！') {
        pushSlice(i + 1);
      } else if (ch === '!') {
        const prev = i > 0 ? line[i - 1]! : '';
        const next = i + 1 < line.length ? line[i + 1]! : '';
        if (i > start && !/\s/.test(prev) && (next === '' || !/[A-Za-z0-9_=]/.test(next))) {
          pushSlice(i + 1);
        }
      } else if (ch === '.') {
        const prev = i > 0 ? line[i - 1]! : '';
        const next = i + 1 < line.length ? line[i + 1]! : '';
        if (!(/\d/.test(prev) && i - start <= 3) && (next === '' || /\s/.test(next))) {
          pushSlice(i + 1);
        }
      }
    }
  }
  pushSlice(line.length);
  return sentences;
}

function hasLiveDirectImperative(sentence: string, pattern: RegExp): boolean {
  const match = pattern.exec(sentence);
  if (!match) return false;
  if (PAST_OR_NEGATED_PREFIX_RE.test(sentence.slice(0, match.index))) return false;
  const after = sentence.slice(match.index + match[0].length);
  return !/^已(?:完成|通过|命中|确认|生效|合并|部署|上线)/.test(after);
}

function isSentenceQuestion(sentence: string): boolean {
  return (
    /[？?]\s*(?:（[^）]{1,24}）|\([^)]{1,24}\))?\s*$/.test(sentence) || /[？?][）)]$/.test(sentence)
  );
}

function hasDirectConfirmSpeechAct(sentence: string): boolean {
  if (hasLiveDirectImperative(sentence, DIRECT_CONFIRM_IMPERATIVE_RE)) return true;
  const isQuestion = isSentenceQuestion(sentence);
  if (
    isQuestion &&
    (ZH_QUESTION_CONFIRM_CUE_RE.test(sentence) || EN_QUESTION_CONFIRM_CUE_RE.test(sentence))
  ) {
    return true;
  }
  const shifou = ZH_SHIFOU_ACTION_RE.exec(sentence);
  if (!shifou) return false;
  const before = sentence.slice(Math.max(0, shifou.index - 16), shifou.index);
  const after = sentence.slice(shifou.index + shifou[0].length);
  if (INDIRECT_SHIFOU_PREFIX_RE.test(before)) return false;
  if (!isQuestion && (DECLARATIVE_RESULT_SUFFIX_RE.test(after) || /[：:]\s*$/.test(sentence))) {
    return false;
  }
  return true;
}

function hasDirectChoiceSpeechAct(sentence: string): boolean {
  return (
    hasLiveDirectImperative(sentence, USER_CHOICE_IMPERATIVE_RE) ||
    EXPLICIT_MULTI_CHOICE_PATTERNS.some((p) => p.test(sentence))
  );
}

function hasHighRiskDirectiveInSentence(sentence: string): boolean {
  if (COMPLETED_BROADCAST_RE.test(sentence)) return false;
  if (!HIGH_RISK_CONCEPT_ZH_RE.test(sentence) && !HIGH_RISK_CONCEPT_EN_RE.test(sentence)) {
    return false;
  }
  return hasDirectConfirmSpeechAct(sentence) || hasDirectChoiceSpeechAct(sentence);
}

function hasUnresolvedBlockerInSentence(sentence: string): boolean {
  return BLOCKER_CONCEPT_RE.test(sentence) && !BLOCKER_RESOLVED_OR_HANDOFF_RE.test(sentence);
}

function isSubstantiveImperativeQuestion(rawSentence: string, optionCount: number): boolean {
  if (optionCount >= 2) return true;
  const body = rawSentence
    .replace(/^\d+[.)、]\s*/, '')
    .replace(/[：:]\s*$/, '')
    .replace(BARE_IMPERATIVE_STRIP_RE, '');
  return body.length >= 2;
}

function buildOptionFromMatch(match: RegExpExecArray): {
  key: string;
  option: CaptainDecisionOption;
  explicitlyRecommended: boolean;
} {
  const zhKind = match[1];
  const rawKey = (match[2] ?? match[4] ?? '').trim();
  const key = canonicalOptionKey(rawKey);
  const enWord = match[3] ? match[3][0]!.toUpperCase() + match[3].slice(1).toLowerCase() : 'Option';
  const prefix = zhKind ? `${zhKind} ${rawKey.toUpperCase()}` : `${enWord} ${rawKey.toUpperCase()}`;
  const parenNote = (match[5] ?? '').trim();
  const desc = (match[6] ?? '').trim();
  const explicitlyRecommended =
    RECOMMENDED_MARKER_RE.test(parenNote) || RECOMMENDED_MARKER_RE.test(desc.slice(0, 32));
  const cleanParen = parenNote ? sanitizeProjectionText(parenNote, 36, '') : '';
  const cleanDesc = desc ? sanitizeProjectionText(desc, 120, '') : '';
  const label = cleanParen
    ? `${prefix}（${cleanParen}）`
    : cleanDesc
      ? `${prefix}：${sanitizeProjectionText(desc, 64, '')}`
      : prefix;
  const effect = cleanParen && cleanDesc ? cleanDesc : undefined;
  return {
    key,
    explicitlyRecommended,
    option: {
      id: `option-${key.toLowerCase()}`,
      label,
      ...(effect && { effect }),
      ...(explicitlyRecommended && { recommended: true }),
    },
  };
}

function collectDistinctOptionKeys(lines: readonly ParsedLine[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const scan = (re: RegExp, text: string) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const canonical = m[1] ? canonicalOptionKey(m[1]) : '';
      if (canonical && !seen.has(canonical)) {
        seen.add(canonical);
        keys.push(canonical);
      }
    }
  };
  for (const { cleaned } of lines) {
    scan(INLINE_ZH_OPTION_RE, cleaned);
    scan(INLINE_EN_OPTION_RE, cleaned);
  }
  return keys;
}

function parseLinesAndOptions(coreText: string): {
  parsedLines: ParsedLine[];
  options: CaptainDecisionOption[];
  distinctOptionKeys: string[];
} {
  const parsedLines: ParsedLine[] = [];
  const extracted: Array<{
    key: string;
    option: CaptainDecisionOption;
    explicitlyRecommended: boolean;
  }> = [];
  const seenOptionKeys = new Set<string>();

  for (const rawLine of stripFencedCodeBlocks(coreText).split(/\r?\n/)) {
    const cleaned = cleanMarkdownText(rawLine);
    if (!cleaned) continue;
    const match = OPTION_DEFINITION_RE.exec(cleaned);
    if (match) {
      const built = buildOptionFromMatch(match);
      parsedLines.push({ cleaned, isOptionDefinition: true });
      if (!seenOptionKeys.has(built.key) && extracted.length < 4) {
        seenOptionKeys.add(built.key);
        extracted.push(built);
      }
      continue;
    }
    parsedLines.push({ cleaned, isOptionDefinition: false });
  }

  let options: CaptainDecisionOption[] = [];
  if (extracted.length >= 2) {
    const hasExplicitRec = extracted.some((e) => e.explicitlyRecommended);
    options = extracted.map((e, idx) => ({
      ...e.option,
      ...(!hasExplicitRec && idx === 0 ? { recommended: true } : {}),
    }));
  }
  return { parsedLines, options, distinctOptionKeys: collectDistinctOptionKeys(parsedLines) };
}

function formatRank2Question(sentence: string, options: readonly CaptainDecisionOption[]): string {
  const hadColon = /[：:]\s*$/.test(sentence);
  const cleaned = sentence
    .replace(/^\d+[.)、]\s*/, '')
    .replace(/[：:]\s*$/, '')
    .trim();
  if (hadColon && options.length >= 2) {
    const labels = options
      .slice(0, 3)
      .map((opt) => opt.label.split(/[：:（(]/)[0]!.trim())
      .filter(Boolean);
    if (labels.length >= 2 && !labels.some((lbl) => cleaned.includes(lbl))) {
      return `${cleaned}（${labels.join(' / ')}）`;
    }
  }
  return cleaned;
}

/**
 * Single source of truth for L1 discourse analysis: strips fenced code & polite closings,
 * cleans Markdown BEFORE parsing options/speech acts, rejects colon lead-ins/receipts/parent
 * handoffs, and extracts at most one substantive decision question via 3-tier ranking.
 */
export function analyzeTurnDiscourse(rawText: string): TurnDiscourseAnalysis {
  const rawCoreText = stripPoliteClosingQuestions(rawText);
  if (!rawCoreText) {
    return {
      rawCoreText: '',
      normalizedText: '',
      options: [],
      distinctOptionKeys: [],
      hasExplicitMultiChoicePrompt: false,
      speechAct: {
        hasUserChoicePrompt: false,
        hasUserConfirmPrompt: false,
        hasHighRiskDirective: false,
        hasUnresolvedUserBlocker: false,
        isAcknowledgmentOrReceipt: false,
        isUnilateralParentHandoff: false,
      },
    };
  }

  const { parsedLines, options, distinctOptionKeys } = parseLinesAndOptions(rawCoreText);
  const normalizedText = parsedLines.map((l) => l.cleaned).join('\n');
  const openingWindow = parsedLines
    .slice(0, 2)
    .map((l) => l.cleaned)
    .join('\n');

  const speechAct: TurnSpeechAct = {
    hasUserChoicePrompt: false,
    hasUserConfirmPrompt: false,
    hasHighRiskDirective: false,
    hasUnresolvedUserBlocker: false,
    isAcknowledgmentOrReceipt:
      RECEIPT_OPENING_RE.test(openingWindow) || RECEIPT_FRAMING_RE.test(normalizedText),
    isUnilateralParentHandoff: UNILATERAL_PARENT_HANDOFF_RE.test(normalizedText),
  };

  let hasExplicitMultiChoicePrompt = false;
  let rank1Decision: string | undefined;
  let rank1Generic: string | undefined;
  let rank2Imperative: string | undefined;
  let rank3Blocker: string | undefined;

  for (const { cleaned, isOptionDefinition } of parsedLines) {
    if (isOptionDefinition) continue;
    const lineNoNum = cleaned.replace(/^\d+[.)、]\s*/, '').trim();
    if (
      /[：:]\s*$/.test(lineNoNum) &&
      !hasLiveDirectImperative(lineNoNum, DIRECT_DECISION_IMPERATIVE_RE)
    ) {
      continue;
    }

    for (const rawSentence of splitLineIntoSentences(cleaned)) {
      const sentence = rawSentence.replace(/^\d+[.)、]\s*/, '').trim();
      if (!sentence) continue;
      if (
        /[：:]\s*$/.test(sentence) &&
        !hasLiveDirectImperative(sentence, DIRECT_DECISION_IMPERATIVE_RE)
      ) {
        continue;
      }

      const isMultiChoice = EXPLICIT_MULTI_CHOICE_PATTERNS.some((p) => p.test(sentence));
      const isChoice = isMultiChoice || hasDirectChoiceSpeechAct(sentence);
      const isConfirm = hasDirectConfirmSpeechAct(sentence);
      const isHighRisk = hasHighRiskDirectiveInSentence(sentence);
      const isBlocker = hasUnresolvedBlockerInSentence(sentence);

      if (isMultiChoice) hasExplicitMultiChoicePrompt = true;
      if (isChoice) speechAct.hasUserChoicePrompt = true;
      if (isConfirm) speechAct.hasUserConfirmPrompt = true;
      if (isHighRisk) speechAct.hasHighRiskDirective = true;
      if (isBlocker) speechAct.hasUnresolvedUserBlocker = true;

      if (isSentenceQuestion(sentence)) {
        if (!rank1Decision && (isChoice || isConfirm || isHighRisk || isBlocker)) {
          rank1Decision = sentence;
        } else if (!rank1Generic && !PURE_RECEIPT_LINE_PREFIX_RE.test(sentence)) {
          rank1Generic = sentence;
        }
      } else if (
        !rank2Imperative &&
        (isChoice || hasLiveDirectImperative(sentence, DIRECT_DECISION_IMPERATIVE_RE)) &&
        isSubstantiveImperativeQuestion(sentence, options.length)
      ) {
        rank2Imperative = formatRank2Question(sentence, options);
      } else if (
        !rank3Blocker &&
        isBlocker &&
        !PURE_RECEIPT_LINE_PREFIX_RE.test(sentence) &&
        !UNILATERAL_PARENT_HANDOFF_RE.test(sentence)
      ) {
        rank3Blocker = sentence.replace(/[：:]\s*$/, '').trim();
      }
    }
  }

  const hasDecisionSignal =
    speechAct.hasHighRiskDirective ||
    speechAct.hasUserChoicePrompt ||
    speechAct.hasUserConfirmPrompt ||
    speechAct.hasUnresolvedUserBlocker;

  const candidate =
    rank1Decision ??
    rank2Imperative ??
    (speechAct.hasUnresolvedUserBlocker ? rank3Blocker : undefined) ??
    (hasDecisionSignal ? rank1Generic : undefined);

  const extractedQuestion = candidate
    ? sanitizeProjectionText(candidate, 180, '') || undefined
    : undefined;
  return {
    rawCoreText,
    normalizedText,
    options,
    distinctOptionKeys,
    hasExplicitMultiChoicePrompt,
    speechAct,
    ...(extractedQuestion && {
      extractedQuestion,
      questionFingerprint: normalizeQuestionFingerprint(extractedQuestion),
    }),
  };
}
