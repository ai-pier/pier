import type { WorldSkin } from './model.ts';

export const RUNTIME_ARCHETYPES = [
  'agy',
  'claude',
  'codex',
  'acp',
  'pi',
  'zcode',
  'custom',
] as const;
export type RuntimeArchetypeId = (typeof RUNTIME_ARCHETYPES)[number];

export const MODEL_FAMILIES = [
  'claude',
  'gpt',
  'gemini',
  'deepseek',
  'qwen',
  'llama',
  'custom',
  'default',
] as const;
export type ModelFamilyId = (typeof MODEL_FAMILIES)[number];

export const MODEL_TIERS = ['flagship', 'balanced', 'fast', 'standard'] as const;
export type ModelTierId = (typeof MODEL_TIERS)[number];

export type ModelEmblemShape = 'diamond' | 'hex' | 'star' | 'wave' | 'prism' | 'shield' | 'orb';

export interface RuntimeArchetypeDef {
  id: RuntimeArchetypeId;
  accentColor: string;
  cyberRoleZh: string;
  cyberRoleEn: string;
  farmRoleZh: string;
  farmRoleEn: string;
  raftRoleZh: string;
  raftRoleEn: string;
  cyberGearZh: string;
  cyberGearEn: string;
  farmGearZh: string;
  farmGearEn: string;
  raftGearZh: string;
  raftGearEn: string;
}

export interface ModelVisualProfile {
  family: ModelFamilyId;
  tier: ModelTierId;
  rawModel?: string;
  shortLabel: string;
  familyLabel: string;
  accentColor: string;
  glowColor: string;
  emblemShape: ModelEmblemShape;
  tierStars: 0 | 1 | 2 | 3;
  tierLabelZh: string;
  tierLabelEn: string;
  hashVariant: number;
}

export interface CharacterIdentity {
  runtimeId: RuntimeArchetypeId;
  runtimeHashVariant: number;
  runtimeColor: string;
  runtimeRoleTitle: string;
  runtimeGearSummary: string;
  model: ModelVisualProfile;
  /** Stable cache key for offscreen sprite compositing (bounded cardinality). */
  spriteCacheKey: string;
  /** Stable codex key grouping identical Runtime + Model family/label combinations. */
  codexKey: string;
}

const CUSTOM_PALETTE = ['#2dd4bf', '#60a5fa', '#f472b6', '#fbbf24', '#4ade80', '#fb7185'] as const;

const CUSTOM_MODEL_PALETTE = [
  '#38bdf8',
  '#f59e0b',
  '#34d399',
  '#e879f9',
  '#fb7185',
  '#818cf8',
] as const;

const CUSTOM_EMBLEMS: readonly ModelEmblemShape[] = [
  'diamond',
  'hex',
  'star',
  'prism',
  'shield',
  'orb',
];

export const RUNTIME_ARCHETYPE_CATALOG: Readonly<Record<RuntimeArchetypeId, RuntimeArchetypeDef>> =
  {
    agy: {
      id: 'agy',
      accentColor: '#a78bfa',
      cyberRoleZh: '星港领航员',
      cyberRoleEn: 'Starport Navigator',
      farmRoleZh: '庄园主理人',
      farmRoleEn: 'Estate Curator',
      raftRoleZh: '方舟船长',
      raftRoleEn: 'Ark Captain',
      cyberGearZh: '紫金宇航头盔 · 全息星盘',
      cyberGearEn: 'Violet Visor · Star Compass',
      farmGearZh: '向日葵草帽 · 园艺花篮',
      farmGearEn: 'Sunhat · Garden Basket',
      raftGearZh: '白色船长帽 · 黄铜望远镜',
      raftGearEn: 'Captain Cap · Brass Spyglass',
    },
    claude: {
      id: 'claude',
      accentColor: '#f97316',
      cyberRoleZh: '架构秘术师',
      cyberRoleEn: 'Systems Archivist',
      farmRoleZh: '手冲咖啡大师',
      farmRoleEn: 'Pour-Over Barista',
      raftRoleZh: '净水工程师',
      raftRoleEn: 'Purifier Engineer',
      cyberGearZh: '光导兜帽 · 逻辑魔方',
      cyberGearEn: 'Circuit Hood · Logic Cube',
      farmGearZh: '焦糖皮围裙 · 细口铜壶',
      farmGearEn: 'Caramel Apron · Copper Kettle',
      raftGearZh: '防溅护目镜 · 滤水阀门扳手',
      raftGearEn: 'Splash Goggles · Filter Flask',
    },
    codex: {
      id: 'codex',
      accentColor: '#38bdf8',
      cyberRoleZh: '机甲焊工',
      cyberRoleEn: 'Mech Fabricator',
      farmRoleZh: '柴火烘焙师',
      farmRoleEn: 'Artisan Baker',
      raftRoleZh: '甲板焊工',
      raftRoleEn: 'Hull Welder',
      cyberGearZh: '天蓝护目盔 · 等离子焊枪',
      cyberGearEn: 'Weld Helmet · Arc Welder',
      farmGearZh: '高筒厨师帽 · 羊角面包盘',
      farmGearEn: 'Chef Toque · Croissant Tray',
      raftGearZh: '铁皮焊工盔 · 铆钉焊枪',
      raftGearEn: 'Steel Mask · Rivet Torch',
    },
    acp: {
      id: 'acp',
      accentColor: '#2dd4bf',
      cyberRoleZh: '协议中继官',
      cyberRoleEn: 'Protocol Courier',
      farmRoleZh: '鲜花邮差',
      farmRoleEn: 'Blossom Postman',
      raftRoleZh: '信号通讯兵',
      raftRoleEn: 'Signal Mate',
      cyberGearZh: '双天线耳麦 · 光纤信标箱',
      cyberGearEn: 'Dual-Antenna Comms · Relay Case',
      farmGearZh: '邮差报童帽 · 雏菊帆布包',
      farmGearEn: 'Newsboy Cap · Daisy Satchel',
      raftGearZh: '明黄雨衣兜帽 · 航海信号旗',
      raftGearEn: 'Rain Hood · Signal Flag',
    },
    pi: {
      id: 'pi',
      accentColor: '#eab308',
      cyberRoleZh: '微核工匠',
      cyberRoleEn: 'Micro-Core Tinker',
      farmRoleZh: '森林采蜜员',
      farmRoleEn: 'Meadow Beekeeper',
      raftRoleZh: '抓钩拾荒手',
      raftRoleEn: 'Hook Scavenger',
      cyberGearZh: '头灯工装帽 · 精密扳手',
      cyberGearEn: 'Headlamp Cap · Core Wrench',
      farmGearZh: '背带遮阳帽 · 琥珀蜂蜜罐',
      farmGearEn: 'Overalls Hat · Honey Jar',
      raftGearZh: '草编渔夫帽 · 抛射打捞抓钩',
      raftGearEn: 'Angler Hat · Grappling Hook',
    },
    zcode: {
      id: 'zcode',
      accentColor: '#ec4899',
      cyberRoleZh: '量子黑客',
      cyberRoleEn: 'Quantum Hacker',
      farmRoleZh: '温室花艺师',
      farmRoleEn: 'Greenhouse Botanist',
      raftRoleZh: '深海潜水员',
      raftRoleEn: 'Deep-Sea Diver',
      cyberGearZh: '霓虹连帽衫 · 悬浮键盘',
      cyberGearEn: 'Neon Hoodie · Holo Keyboard',
      farmGearZh: '森绿花艺裙 · 复古铜喷壶',
      farmGearEn: 'Botanist Apron · Watering Can',
      raftGearZh: '复古黄铜潜盔 · 气泡氧气瓶',
      raftGearEn: 'Brass Dive Helm · Air Tank',
    },
    custom: {
      id: 'custom',
      accentColor: '#60a5fa',
      cyberRoleZh: '星际拓荒者',
      cyberRoleEn: 'Frontier Specialist',
      farmRoleZh: '小镇旅人帮手',
      farmRoleEn: 'Village Helper',
      raftRoleZh: '漂流探险家',
      raftRoleEn: 'Ocean Drifter',
      cyberGearZh: '定制脉冲徽章 · 专属模块',
      cyberGearEn: 'Custom Pulse Crest · Rig',
      farmGearZh: '手织彩色领巾 · 田园工具包',
      farmGearEn: 'Woven Scarf · Craft Satchel',
      raftGearZh: '海魂条纹衫 · 橙色救生圈',
      raftGearEn: 'Sailor Stripes · Life Buoy',
    },
  };

export function fnv1aHash(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function classifyRuntimeArchetype(agent: string): RuntimeArchetypeId {
  const lower = agent.trim().toLowerCase();
  if (lower === 'agy' || lower.startsWith('agy-') || lower.includes('antigravity')) return 'agy';
  if (lower === 'claude' || lower.startsWith('claude-') || lower.includes('claude')) {
    return 'claude';
  }
  if (lower === 'codex' || lower.startsWith('codex-') || lower.includes('openai')) return 'codex';
  if (lower === 'acp' || lower.startsWith('acp-') || lower.endsWith('-acp')) return 'acp';
  if (lower === 'pi' || lower === 'pi-agent' || lower.startsWith('pi-')) return 'pi';
  if (lower === 'zcode' || lower.startsWith('zcode-') || lower.includes('zcode')) return 'zcode';
  return 'custom';
}

export function formatShortModelLabel(rawModel?: string, explicitLabel?: string): string {
  const candidate = (explicitLabel?.trim() || rawModel?.trim() || '').replace(/^models\//i, '');
  if (!candidate) return '';
  const tail = candidate.includes('/') ? (candidate.split('/').pop() ?? candidate) : candidate;
  const cleaned = tail
    .replace(/-\d{8}$/, '')
    .replace(/@\d+$/, '')
    .trim();
  if (cleaned.length <= 24) return cleaned;
  return `${cleaned.slice(0, 22)}…`;
}

function detectModelFamily(rawLower: string): ModelFamilyId {
  if (!rawLower) return 'default';
  if (
    rawLower.includes('claude') ||
    rawLower.includes('opus') ||
    rawLower.includes('sonnet') ||
    rawLower.includes('haiku')
  ) {
    return 'claude';
  }
  if (
    rawLower.includes('gpt') ||
    rawLower.includes('codex') ||
    /(^|[^a-z0-9])o[134]($|[^a-z0-9])/.test(rawLower)
  ) {
    return 'gpt';
  }
  if (rawLower.includes('gemini') || rawLower.includes('gemma')) return 'gemini';
  if (rawLower.includes('deepseek')) return 'deepseek';
  if (rawLower.includes('qwen')) return 'qwen';
  if (rawLower.includes('llama') || rawLower.includes('mistral')) return 'llama';
  return 'custom';
}

function hasToken(rawLower: string, pattern: RegExp): boolean {
  return pattern.test(rawLower);
}

const FAST_MODEL_RE = /(^|[^a-z0-9])(haiku|flash|mini|lite|nano|turbo)($|[^a-z0-9])/;
const FLAGSHIP_MODEL_RE = /(^|[^a-z0-9])(opus|ultra|max|pro|reasoner|r1|o1|o3|gpt-5)($|[^a-z0-9])/;
const BALANCED_MODEL_RE = /(^|[^a-z0-9])(sonnet|4o|4\.1|v3|plus)($|[^a-z0-9])/;

function detectModelTier(rawLower: string, effortLower: string): ModelTierId {
  if (hasToken(rawLower, FAST_MODEL_RE) || effortLower === 'low') {
    return 'fast';
  }
  if (
    hasToken(rawLower, FLAGSHIP_MODEL_RE) ||
    rawLower.includes('gpt-5') ||
    effortLower === 'high' ||
    effortLower === 'xhigh'
  ) {
    return 'flagship';
  }
  if (hasToken(rawLower, BALANCED_MODEL_RE) || effortLower === 'medium') {
    return 'balanced';
  }
  return 'standard';
}

export function resolveModelVisualProfile(
  rawModel?: string,
  modelLabel?: string,
  effort?: string,
): ModelVisualProfile {
  const combined = `${rawModel ?? ''} ${modelLabel ?? ''}`.trim();
  const lower = combined.toLowerCase();
  const effortLower = (effort ?? '').trim().toLowerCase();
  const family = detectModelFamily(lower);
  const tier = combined ? detectModelTier(lower, effortLower) : 'standard';
  const shortLabel = formatShortModelLabel(rawModel, modelLabel);
  const hash = combined ? fnv1aHash(lower) : 0;
  const hashVariant = hash % 6;

  const tierMeta: Readonly<Record<ModelTierId, { stars: 0 | 1 | 2 | 3; zh: string; en: string }>> =
    {
      flagship: { stars: 3, zh: '旗舰档', en: 'Flagship' },
      balanced: { stars: 2, zh: '均衡档', en: 'Balanced' },
      fast: { stars: 1, zh: '疾速档', en: 'Fast' },
      standard: { stars: 0, zh: '标准档', en: 'Standard' },
    };

  const familyMeta: Readonly<
    Record<ModelFamilyId, { label: string; accent: string; glow: string; emblem: ModelEmblemShape }>
  > = {
    claude: {
      label: 'Claude',
      accent: '#f97316',
      glow: '#fdba74',
      emblem: 'star',
    },
    gpt: {
      label: 'GPT',
      accent: '#38bdf8',
      glow: '#7dd3fc',
      emblem: 'hex',
    },
    gemini: {
      label: 'Gemini',
      accent: '#a78bfa',
      glow: '#ddd6fe',
      emblem: 'diamond',
    },
    deepseek: {
      label: 'DeepSeek',
      accent: '#06b6d4',
      glow: '#67e8f9',
      emblem: 'wave',
    },
    qwen: {
      label: 'Qwen',
      accent: '#6366f1',
      glow: '#a5b4fc',
      emblem: 'prism',
    },
    llama: {
      label: 'Llama',
      accent: '#10b981',
      glow: '#6ee7b7',
      emblem: 'shield',
    },
    custom: {
      label: 'Custom',
      accent: CUSTOM_MODEL_PALETTE[hashVariant]!,
      glow: '#e2e8f0',
      emblem: CUSTOM_EMBLEMS[hashVariant]!,
    },
    default: {
      label: 'Default',
      accent: '#94a3b8',
      glow: '#cbd5e1',
      emblem: 'orb',
    },
  };

  const fm = familyMeta[family];
  const tm = tierMeta[tier];
  return {
    family,
    tier,
    ...(rawModel?.trim() && { rawModel: rawModel.trim() }),
    shortLabel,
    familyLabel: fm.label,
    accentColor: fm.accent,
    glowColor: fm.glow,
    emblemShape: fm.emblem,
    tierStars: tm.stars,
    tierLabelZh: tm.zh,
    tierLabelEn: tm.en,
    hashVariant,
  };
}

export function resolveCharacterIdentity(input: {
  agent: string;
  role: 'lead' | 'child' | 'member';
  model?: string;
  modelLabel?: string;
  effort?: string;
  skin: WorldSkin;
  isEn: boolean;
}): CharacterIdentity {
  const runtimeId = classifyRuntimeArchetype(input.agent);
  const def = RUNTIME_ARCHETYPE_CATALOG[runtimeId];
  const runtimeHashVariant = fnv1aHash(input.agent.trim().toLowerCase() || 'custom') % 6;
  const runtimeColor =
    runtimeId === 'custom' ? CUSTOM_PALETTE[runtimeHashVariant]! : def.accentColor;

  const runtimeRoleTitle =
    input.skin === 'cyber'
      ? input.isEn
        ? def.cyberRoleEn
        : def.cyberRoleZh
      : input.skin === 'farm'
        ? input.isEn
          ? def.farmRoleEn
          : def.farmRoleZh
        : input.isEn
          ? def.raftRoleEn
          : def.raftRoleZh;

  const runtimeGearSummary =
    input.skin === 'cyber'
      ? input.isEn
        ? def.cyberGearEn
        : def.cyberGearZh
      : input.skin === 'farm'
        ? input.isEn
          ? def.farmGearEn
          : def.farmGearZh
        : input.isEn
          ? def.raftGearEn
          : def.raftGearZh;

  const model = resolveModelVisualProfile(input.model, input.modelLabel, input.effort);
  const isLeadFlag = input.role === 'lead' ? 'L' : 'W';
  const customVariant = runtimeId === 'custom' ? `v${runtimeHashVariant}` : 'v0';
  const modelVariant = model.family === 'custom' ? `m${model.hashVariant}` : model.family;
  const spriteCacheKey = `${input.skin}:${runtimeId}:${isLeadFlag}:${customVariant}:${modelVariant}:${model.tier}`;
  const codexKey = `${input.agent.trim().toLowerCase()}::${model.shortLabel.toLowerCase() || model.family}`;

  return {
    runtimeId,
    runtimeHashVariant,
    runtimeColor,
    runtimeRoleTitle,
    runtimeGearSummary,
    model,
    spriteCacheKey,
    codexKey,
  };
}
