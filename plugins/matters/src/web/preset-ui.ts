import type { PresetList, PresetPreview } from '../dispatch-presets.ts';
import type { ProfileRole } from '../model.ts';
import { roles } from './dispatch-roles.ts';

export type Profile = NonNullable<PresetList['current']['work']>;
export type Channel = PresetList['channels'][number];
export const coreRoles = ['coordinator', 'work', 'plan', 'review'] as const;
export const allRoles: ProfileRole[] = [
  ...coreRoles,
  'architecture',
  'debug',
  'triage',
  'fast',
  'visual',
  'general',
];

export function sameProfile(a: Profile = {}, b: Profile = {}) {
  return (
    a.agent === b.agent && a.provider === b.provider && a.model === b.model && a.effort === b.effort
  );
}

export function roleName(key: ProfileRole, isEn: boolean, grouped = false) {
  if (key === 'plan')
    return grouped ? (isEn ? 'Planning & architecture' : '规划与架构') : isEn ? 'Planning' : '规划';
  if (key === 'review') return isEn ? 'Review' : '审查';
  const r = roles.find((row) => row.key === key)!;
  return isEn ? r.en : r.zh;
}

const english = {
  flagship: ['High performance', 'Deep reasoning for complex architecture and high-risk work.'],
  balanced: ['Balanced', 'Deeper reviews, balanced coding and lightweight triage.'],
  value: ['Cost efficient', 'Balanced planning and a fast model for frequent tasks.'],
  single: ['Single runtime', 'Use Codex for every role with task-specific models and effort.'],
};
export function presetName(p: PresetPreview, isEn: boolean) {
  return isEn && p.tier ? english[p.tier][0] : p.name;
}
export function presetDescription(p: PresetPreview, isEn: boolean) {
  return isEn && p.tier ? english[p.tier][1] : p.description;
}

export function shortModel(id: string) {
  const name = id.split('/').pop() || id;
  const clean = name.replace(/[-_](?:\d{4}[-_])?(?:\d{6,8}|\d{4}-\d{2}-\d{2})$/, '') || name;
  return clean
    .replace(/^([a-z]{2,4})-(?=\d)/i, (_, s: string) => s.toUpperCase() + '-')
    .replace(/(\d+)-(\d+)(?=-|$)/, '$1.$2')
    .replace(/[-_](?=[a-z])/gi, ' ')
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

export function effortName(effort: string | undefined, isEn: boolean) {
  if (!effort) return isEn ? 'Auto' : '自动';
  const levels: Record<string, string> = {
    xhigh: '超高强度',
    high: '高强度',
    medium: '中强度',
    low: '低强度',
    minimal: '极低强度',
    auto: '自动',
  };
  return isEn ? effort : (levels[effort] ?? effort);
}
export function providerName(c: Channel, isEn: boolean) {
  if (c.mode === 'native') return isEn ? 'Native account' : '原生账号';
  // A runtime is already displayed beside its provider.
  const suffix = ' (' + c.agent + ')';
  return c.providerLabel.toLowerCase().endsWith(suffix.toLowerCase())
    ? c.providerLabel.slice(0, -suffix.length)
    : c.providerLabel;
}
export function providerOptions(channels: Channel[], isEn: boolean) {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const labels = channels.map((c) => providerName(c, isEn));
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return channels.map((c, index) => {
    const label = labels[index]!;
    const duplicate = counts.get(label)! > 1;
    return {
      value: c.providerId,
      label,
      description: duplicate
        ? c.providerId
        : c.hasModelTiers
          ? t('支持按能力档位匹配模型', 'Supports model tiers')
          : c.mode === 'native'
            ? t('沿用运行时登录账号', 'Use your runtime account')
            : c.defaultModel
              ? t('默认模型 · ', 'Default model · ') + shortModel(c.defaultModel)
              : t('使用通道模型目录', 'Use the provider catalog'),
      badge: c.isDefaultGateway ? t('设备默认', 'Default') : undefined,
    };
  });
}
export function profileChannel(p: Profile, channels: Channel[], isEn: boolean) {
  const c = channels.find((c) => c.agent === p.agent && c.providerId === p.provider);
  if (c) return c.agentLabel + ' · ' + providerName(c, isEn);
  return (
    [p.agent, p.provider].filter(Boolean).join(' · ') || (isEn ? 'Automatic routing' : '自动路由')
  );
}
