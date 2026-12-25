import { fnv1aHash } from './character-identity.ts';

export type LeadDutyDomain = 'core' | 'creative' | 'promo' | 'comms' | 'qa' | 'ops' | 'general';

export interface LeadDutyProfile {
  domain: LeadDutyDomain;
  icon: string;
  labelZh: string;
  labelEn: string;
  accentColor: string;
  tintBg: string;
  shortName: string;
}

interface DutyRule {
  domain: LeadDutyDomain;
  pattern: RegExp;
  icon: string;
  labelZh: string;
  labelEn: string;
  accentColor: string;
  tintBg: string;
}

const DUTY_RULES: readonly DutyRule[] = [
  {
    domain: 'creative',
    pattern:
      /(game|world|pixel|ui|ux|design|art|theme|skin|web|canvas|游戏|趣味|视觉|画风|皮肤|前端|界面)/i,
    icon: '✦',
    labelZh: '游·创意',
    labelEn: 'UI',
    accentColor: '#a855f7',
    tintBg: 'rgba(168, 85, 247, 0.16)',
  },
  {
    domain: 'promo',
    pattern: /(promo|growth|marketing|docs|launch|content|guide|宣传|推广|增长|文档|内容|运营)/i,
    icon: '▲',
    labelZh: '宣·推广',
    labelEn: 'PROMO',
    accentColor: '#f59e0b',
    tintBg: 'rgba(245, 158, 11, 0.16)',
  },
  {
    domain: 'qa',
    pattern: /(test|qa|eval|audit|review|verify|fix|bug|check|评测|验收|巡检|复审|测试|修复)/i,
    icon: '◎',
    labelZh: '测·验收',
    labelEn: 'QA',
    accentColor: '#ec4899',
    tintBg: 'rgba(236, 72, 153, 0.16)',
  },
  {
    domain: 'comms',
    pattern: /(chat|im|bot|msg|message|mail|notify|sync|webhook|channel|群|消息|通信|通知|会话)/i,
    icon: '◉',
    labelZh: '讯·协同',
    labelEn: 'IM',
    accentColor: '#14b8a6',
    tintBg: 'rgba(20, 184, 166, 0.16)',
  },
  {
    domain: 'ops',
    pattern:
      /(ops|deploy|infra|cron|server|daemon|quota|monitor|setup|build|运维|部署|定时|额度|监控|安装)/i,
    icon: '❖',
    labelZh: '运·保障',
    labelEn: 'OPS',
    accentColor: '#10b981',
    tintBg: 'rgba(16, 185, 129, 0.16)',
  },
  {
    domain: 'core',
    pattern:
      /(core|arch|platform|engine|kernel|sdk|api|runtime|matter|核心|主控|总控|架构|底座|平台|引擎)/i,
    icon: '◈',
    labelZh: '核·架构',
    labelEn: 'CORE',
    accentColor: '#0ea5e9',
    tintBg: 'rgba(14, 165, 233, 0.16)',
  },
];

const GENERAL_VARIANTS: ReadonlyArray<{ icon: string; color: string; tint: string }> = [
  { icon: '★', color: '#38bdf8', tint: 'rgba(56, 189, 248, 0.16)' },
  { icon: '◆', color: '#fbbf24', tint: 'rgba(251, 191, 36, 0.16)' },
  { icon: '●', color: '#6366f1', tint: 'rgba(99, 102, 241, 0.16)' },
  { icon: '▲', color: '#f97316', tint: 'rgba(249, 115, 22, 0.16)' },
  { icon: '❖', color: '#2dd4bf', tint: 'rgba(45, 212, 191, 0.16)' },
  { icon: '✦', color: '#fb7185', tint: 'rgba(251, 113, 133, 0.16)' },
];

export function formatLeadShortName(buildingTitle: string, workerTitle: string): string {
  const cleanBuilding = buildingTitle
    .replace(/^AI\s*Pier\s*[/·\-–]\s*/i, '')
    .replace(/^(feat|fix|chore|refactor)[-/]/i, '')
    .trim();
  const cleanWorker = workerTitle
    .replace(/[·\-–]\s*(独立)?主控$/i, '')
    .replace(/^(独立)?主控[·\-–:\s]*/i, '')
    .trim();

  const chosen =
    cleanWorker.length >= 2 && cleanWorker.length <= 16
      ? cleanWorker
      : cleanBuilding.length >= 2
        ? cleanBuilding
        : workerTitle.trim() || buildingTitle.trim();

  if (chosen.length <= 12) return chosen;
  return `${chosen.slice(0, 11)}…`;
}

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

function resolveOverrideColor(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (HEX_COLOR_RE.test(trimmed)) return trimmed;
  switch (trimmed.toLowerCase()) {
    case 'blue':
    case 'sky':
    case 'cyan':
      return '#0ea5e9';
    case 'purple':
    case 'violet':
      return '#a855f7';
    case 'amber':
    case 'orange':
    case 'yellow':
      return '#f59e0b';
    case 'pink':
    case 'rose':
      return '#ec4899';
    case 'teal':
      return '#14b8a6';
    case 'green':
    case 'emerald':
      return '#10b981';
    default:
      return undefined;
  }
}

/**
 * Resolves a distinct duty domain, emblem, accent color, and crisp short name for a Lead Coordinator
 * so users can tell different Leads' responsibilities apart at a single glance on the map and dock.
 */
export function resolveLeadDutyProfile(input: {
  buildingTitle: string;
  workerTitle: string;
  isEn: boolean;
  topologyAccentColor?: string;
  topologyBadge?: string;
}): LeadDutyProfile {
  const combined = `${input.buildingTitle} ${input.workerTitle}`.trim();
  const shortName = formatLeadShortName(input.buildingTitle, input.workerTitle);
  const overrideColor = resolveOverrideColor(input.topologyAccentColor);
  const overrideBadge = input.topologyBadge?.trim().slice(0, 14) || undefined;

  for (const rule of DUTY_RULES) {
    if (rule.pattern.test(combined)) {
      return {
        domain: rule.domain,
        icon: rule.icon,
        labelZh: overrideBadge ?? rule.labelZh,
        labelEn: overrideBadge ?? rule.labelEn,
        accentColor: overrideColor ?? rule.accentColor,
        tintBg: rule.tintBg,
        shortName,
      };
    }
  }

  const hash = fnv1aHash(combined.toLowerCase() || 'lead');
  const variant = GENERAL_VARIANTS[hash % GENERAL_VARIANTS.length]!;
  return {
    domain: 'general',
    icon: variant.icon,
    labelZh: overrideBadge ?? '专项主控',
    labelEn: overrideBadge ?? 'Lead',
    accentColor: overrideColor ?? variant.color,
    tintBg: variant.tint,
    shortName,
  };
}
