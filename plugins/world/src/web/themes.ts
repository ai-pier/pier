import type { WorldSkin } from '../model.ts';

export interface WorldPalette {
  skyTop: string;
  skyBottom: string;
  starColor: string;
  islandSideLeft: string;
  islandSideRight: string;
  islandLip: string;
  tileA: string;
  tileB: string;
  tileStroke: string;
  roadFill: string;
  roadStripe: string;
  plazaFill: string;
  plazaGlow: string;
  wallLeft: string;
  wallRight: string;
  roofTop: string;
  roofTrim: string;
  roofAccent: string;
  windowLit: string;
  windowDim: string;
  shadow: string;
  activeGlow: string;
  attentionGlow: string;
  cooldownGlow: string;
  idleGlow: string;
  badgeBg: string;
  badgeText: string;
  badgeBorder: string;
  propPrimary: string;
  propSecondary: string;
  propAccent: string;
  waterFill: string;
  waterHighlight: string;
  sparkColors: readonly string[];
  floaterXp: string;
  floaterCredit: string;
}

export interface SkinCopy {
  skinName: string;
  skinTagline: string;
  currencyName: string;
  buildingNoun: string;
  leadTitle: string;
  workerTitle: string;
  queueLabel: string;
  cooldownLabel: string;
  attentionLabel: string;
  reportTitle: string;
  reportSubtitle: string;
  emptyHint: string;
  statusWorking: string;
  statusApproval: string;
  statusCooldown: string;
  statusFailed: string;
  statusIdle: string;
}

const PALETTES: Record<WorldSkin, Record<'light' | 'dark', WorldPalette>> = {
  cyber: {
    light: {
      skyTop: '#dbeafe',
      skyBottom: '#eef2ff',
      starColor: 'rgba(37, 99, 235, 0.25)',
      islandSideLeft: '#64748b',
      islandSideRight: '#475569',
      islandLip: '#94a3b8',
      tileA: '#e2e8f0',
      tileB: '#d8e2ee',
      tileStroke: 'rgba(100, 116, 139, 0.26)',
      roadFill: '#cbd5e1',
      roadStripe: '#0284c7',
      plazaFill: '#bfdbfe',
      plazaGlow: 'rgba(14, 165, 233, 0.32)',
      wallLeft: '#475569',
      wallRight: '#334155',
      roofTop: '#64748b',
      roofTrim: '#0ea5e9',
      roofAccent: '#38bdf8',
      windowLit: '#38bdf8',
      windowDim: '#1e293b',
      shadow: 'rgba(15, 23, 42, 0.2)',
      activeGlow: '#10b981',
      attentionGlow: '#f59e0b',
      cooldownGlow: '#a855f7',
      idleGlow: '#64748b',
      badgeBg: 'rgba(15, 23, 42, 0.88)',
      badgeText: '#f8fafc',
      badgeBorder: 'rgba(56, 189, 248, 0.55)',
      propPrimary: '#334155',
      propSecondary: '#0ea5e9',
      propAccent: '#22d3ee',
      waterFill: '#0284c7',
      waterHighlight: '#7dd3fc',
      sparkColors: ['#22d3ee', '#34d399', '#fbbf24', '#60a5fa'],
      floaterXp: '#0284c7',
      floaterCredit: '#059669',
    },
    dark: {
      skyTop: '#070b16',
      skyBottom: '#111a2e',
      starColor: 'rgba(125, 211, 252, 0.55)',
      islandSideLeft: '#1e293b',
      islandSideRight: '#0f172a',
      islandLip: '#38bdf8',
      tileA: '#162033',
      tileB: '#1b2740',
      tileStroke: 'rgba(56, 189, 248, 0.16)',
      roadFill: '#0f172a',
      roadStripe: '#22d3ee',
      plazaFill: '#172554',
      plazaGlow: 'rgba(34, 211, 238, 0.38)',
      wallLeft: '#24324a',
      wallRight: '#172236',
      roofTop: '#334666',
      roofTrim: '#22d3ee',
      roofAccent: '#a78bfa',
      windowLit: '#22d3ee',
      windowDim: '#0f172a',
      shadow: 'rgba(2, 6, 23, 0.52)',
      activeGlow: '#34d399',
      attentionGlow: '#fbbf24',
      cooldownGlow: '#c084fc',
      idleGlow: '#475569',
      badgeBg: 'rgba(9, 13, 24, 0.92)',
      badgeText: '#e2e8f0',
      badgeBorder: 'rgba(34, 211, 238, 0.5)',
      propPrimary: '#1e293b',
      propSecondary: '#38bdf8',
      propAccent: '#c084fc',
      waterFill: '#0c4a6e',
      waterHighlight: '#22d3ee',
      sparkColors: ['#22d3ee', '#34d399', '#fbbf24', '#c084fc'],
      floaterXp: '#38bdf8',
      floaterCredit: '#34d399',
    },
  },
  farm: {
    light: {
      skyTop: '#bae6fd',
      skyBottom: '#fef3c7',
      starColor: 'rgba(251, 191, 36, 0.4)',
      islandSideLeft: '#a16207',
      islandSideRight: '#78350f',
      islandLip: '#65a30d',
      tileA: '#a3d977',
      tileB: '#95cf69',
      tileStroke: 'rgba(63, 98, 18, 0.16)',
      roadFill: '#e7d3ad',
      roadStripe: '#d4b483',
      plazaFill: '#f3e5c3',
      plazaGlow: 'rgba(245, 158, 11, 0.25)',
      wallLeft: '#f5e6cc',
      wallRight: '#e3cca4',
      roofTop: '#c2593f',
      roofTrim: '#8c3b28',
      roofAccent: '#f59e0b',
      windowLit: '#fde68a',
      windowDim: '#7c5c3b',
      shadow: 'rgba(69, 43, 18, 0.2)',
      activeGlow: '#16a34a',
      attentionGlow: '#ea580c',
      cooldownGlow: '#9333ea',
      idleGlow: '#78716c',
      badgeBg: 'rgba(67, 36, 17, 0.9)',
      badgeText: '#fef3c7',
      badgeBorder: 'rgba(251, 191, 36, 0.65)',
      propPrimary: '#4d7c0f',
      propSecondary: '#65a30d',
      propAccent: '#eab308',
      waterFill: '#38bdf8',
      waterHighlight: '#bae6fd',
      sparkColors: ['#fbbf24', '#fef08a', '#fb923c', '#ffffff'],
      floaterXp: '#d97706',
      floaterCredit: '#ca8a04',
    },
    dark: {
      skyTop: '#131829',
      skyBottom: '#232946',
      starColor: 'rgba(253, 224, 71, 0.6)',
      islandSideLeft: '#5c3d28',
      islandSideRight: '#3e2718',
      islandLip: '#4d7c0f',
      tileA: '#2a4733',
      tileB: '#243e2d',
      tileStroke: 'rgba(134, 239, 172, 0.12)',
      roadFill: '#6b5740',
      roadStripe: '#8f7556',
      plazaFill: '#7c6244',
      plazaGlow: 'rgba(251, 191, 36, 0.34)',
      wallLeft: '#785a40',
      wallRight: '#5c4430',
      roofTop: '#9a412d',
      roofTrim: '#6c291b',
      roofAccent: '#fbbf24',
      windowLit: '#fcd34d',
      windowDim: '#2b1e14',
      shadow: 'rgba(8, 12, 18, 0.5)',
      activeGlow: '#4ade80',
      attentionGlow: '#fb923c',
      cooldownGlow: '#c084fc',
      idleGlow: '#64748b',
      badgeBg: 'rgba(42, 24, 14, 0.92)',
      badgeText: '#fef3c7',
      badgeBorder: 'rgba(251, 191, 36, 0.58)',
      propPrimary: '#166534',
      propSecondary: '#22c55e',
      propAccent: '#facc15',
      waterFill: '#1e3a5f',
      waterHighlight: '#7dd3fc',
      sparkColors: ['#fde047', '#fbbf24', '#86efac', '#fed7aa'],
      floaterXp: '#fcd34d',
      floaterCredit: '#fbbf24',
    },
  },
  raft: {
    light: {
      skyTop: '#38bdf8',
      skyBottom: '#0284c7',
      starColor: 'rgba(255, 255, 255, 0.45)',
      islandSideLeft: '#9a5b32',
      islandSideRight: '#783f1d',
      islandLip: '#eab308',
      tileA: '#0ea5e9',
      tileB: '#0284c7',
      tileStroke: 'rgba(224, 242, 254, 0.28)',
      roadFill: '#b47b47',
      roadStripe: '#fde68a',
      plazaFill: '#d97706',
      plazaGlow: 'rgba(56, 189, 248, 0.36)',
      wallLeft: '#c27c44',
      wallRight: '#9a5b32',
      roofTop: '#06b6d4',
      roofTrim: '#0284c7',
      roofAccent: '#38bdf8',
      windowLit: '#7dd3fc',
      windowDim: '#1e3a5f',
      shadow: 'rgba(7, 50, 86, 0.28)',
      activeGlow: '#22d3ee',
      attentionGlow: '#f97316',
      cooldownGlow: '#c084fc',
      idleGlow: '#64748b',
      badgeBg: 'rgba(12, 42, 68, 0.9)',
      badgeText: '#f0f9ff',
      badgeBorder: 'rgba(56, 189, 248, 0.65)',
      propPrimary: '#b45309',
      propSecondary: '#0ea5e9',
      propAccent: '#facc15',
      waterFill: '#0284c7',
      waterHighlight: '#bae6fd',
      sparkColors: ['#38bdf8', '#7dd3fc', '#fde047', '#ffffff'],
      floaterXp: '#0284c7',
      floaterCredit: '#06b6d4',
    },
    dark: {
      skyTop: '#061224',
      skyBottom: '#0b2239',
      starColor: 'rgba(186, 230, 253, 0.58)',
      islandSideLeft: '#5c3a21',
      islandSideRight: '#3b2314',
      islandLip: '#38bdf8',
      tileA: '#0b2540',
      tileB: '#081d33',
      tileStroke: 'rgba(56, 189, 248, 0.16)',
      roadFill: '#6b4628',
      roadStripe: '#fbbf24',
      plazaFill: '#164e63',
      plazaGlow: 'rgba(34, 211, 238, 0.38)',
      wallLeft: '#6b4628',
      wallRight: '#4a2e18',
      roofTop: '#0891b2',
      roofTrim: '#22d3ee',
      roofAccent: '#fbbf24',
      windowLit: '#fde68a',
      windowDim: '#0f172a',
      shadow: 'rgba(2, 10, 22, 0.55)',
      activeGlow: '#22d3ee',
      attentionGlow: '#fb923c',
      cooldownGlow: '#c084fc',
      idleGlow: '#475569',
      badgeBg: 'rgba(7, 22, 38, 0.92)',
      badgeText: '#e0f2fe',
      badgeBorder: 'rgba(34, 211, 238, 0.55)',
      propPrimary: '#78350f',
      propSecondary: '#22d3ee',
      propAccent: '#fbbf24',
      waterFill: '#082036',
      waterHighlight: '#38bdf8',
      sparkColors: ['#22d3ee', '#7dd3fc', '#fde047', '#fb923c'],
      floaterXp: '#38bdf8',
      floaterCredit: '#22d3ee',
    },
  },
};

export function getWorldPalette(skin: WorldSkin, theme: 'light' | 'dark'): WorldPalette {
  return PALETTES[skin][theme];
}

export function getSkinCopy(skin: WorldSkin, isEn: boolean): SkinCopy {
  if (skin === 'cyber') {
    return isEn
      ? {
          skinName: 'Cyber Foundry',
          skinTagline: '2.5D Pixel Tech Citadel',
          currencyName: 'Energy',
          buildingNoun: 'Workshop',
          leadTitle: 'Commander',
          workerTitle: 'Engineer',
          queueLabel: 'Queued Couriers',
          cooldownLabel: 'Reactor Cooldown',
          attentionLabel: 'Command Alert',
          reportTitle: 'CYBER FOUNDRY DAILY LOG',
          reportSubtitle: 'AI Pier Command Sector Telemetry',
          emptyHint:
            'No active workshops yet. Start any AI Pier session to light up your pixel base.',
          statusWorking: 'Coding & Welding',
          statusApproval: 'Needs Command !',
          statusCooldown: 'Reactor CD',
          statusFailed: 'Fault Detected',
          statusIdle: 'Standby',
        }
      : {
          skinName: '赛博工坊',
          skinTagline: '2.5D 像素科技基地',
          currencyName: '能源点',
          buildingNoun: '科技工坊',
          leadTitle: '城主主控',
          workerTitle: '像素工程师',
          queueLabel: '排队传令兵',
          cooldownLabel: '反应堆冷却',
          attentionLabel: '待拍板指令',
          reportTitle: '赛博工坊 · 今日战报',
          reportSubtitle: 'AI Pier 像素基地实时战绩',
          emptyHint: '基地暂无活跃建筑，新建任意 AI Pier 会话即可实时点亮你的像素工坊！',
          statusWorking: '敲代码 / 焊火花',
          statusApproval: '等待拍板 !',
          statusCooldown: '反应堆 CD 冷却',
          statusFailed: '异常告警',
          statusIdle: '待命巡检',
        };
  }
  if (skin === 'raft') {
    return isEn
      ? {
          skinName: 'Ocean Ark · Purifier',
          skinTagline: 'Seawater Filter & Modular Raft Survival',
          currencyName: 'Fresh Water',
          buildingNoun: 'Raft Module',
          leadTitle: 'Captain',
          workerTitle: 'Deckhand',
          queueLabel: 'Drifting Crates',
          cooldownLabel: 'Filter Cooling',
          attentionLabel: 'Shark Alert',
          reportTitle: 'OCEAN ARK · PURIFIER LOG',
          reportSubtitle: 'AI Pier Seawater Filter & Salvage Telemetry',
          emptyHint:
            'The sea is calm. Start any AI Pier session to expand your raft and fire up the seawater filter!',
          statusWorking: 'Filtering & Salvaging',
          statusApproval: 'Shark Alert !',
          statusCooldown: 'Filter Overheat CD',
          statusFailed: 'Hull Alert',
          statusIdle: 'Fishing Break',
        }
      : {
          skinName: '海上方舟 · 滤水逆袭',
          skinTagline: '海水过滤器扩建 & 漂流木筏生存',
          currencyName: '淡水',
          buildingNoun: '海上浮台',
          leadTitle: '船长主控',
          workerTitle: '甲板船员',
          queueLabel: '漂流物资箱',
          cooldownLabel: '滤芯冷却中',
          attentionLabel: '鲨鱼警报',
          reportTitle: '海上方舟 · 滤水战报',
          reportSubtitle: 'AI Pier 海水过滤器逆袭日志',
          emptyHint: '海面风平浪静，新建任意 AI Pier 会话即可扩建木筏、点亮海水过滤器！',
          statusWorking: '滤水冒泡 / 抛钩打捞',
          statusApproval: '鲨鱼警报 !',
          statusCooldown: '滤芯过热 CD',
          statusFailed: '船体进水告警',
          statusIdle: '垂钓休整',
        };
  }
  return isEn
    ? {
        skinName: 'Sunny Cafe & Farm',
        skinTagline: 'Cozy Pixel Cafe & Harvest Estate',
        currencyName: 'Coins',
        buildingNoun: 'Cafe House',
        leadTitle: 'Cafe Owner',
        workerTitle: 'Barista',
        queueLabel: 'Waiting Guests',
        cooldownLabel: 'Machine Cooling',
        attentionLabel: 'VIP Menu',
        reportTitle: 'SUNNY CAFE DAILY JOURNAL',
        reportSubtitle: 'AI Pier Harvest & Brew Ledger',
        emptyHint: 'The meadow is quiet. Start any AI Pier session to open your cafe!',
        statusWorking: 'Brewing & Harvesting',
        statusApproval: 'VIP Order !',
        statusCooldown: 'Preheating CD',
        statusFailed: 'Spill Alert',
        statusIdle: 'Tea Break',
      }
    : {
        skinName: '田园咖啡馆',
        skinTagline: '像素田园咖啡工坊 & 阳光农场',
        currencyName: '金币',
        buildingNoun: '咖啡工坊',
        leadTitle: '咖啡馆主理人',
        workerTitle: '像素店员',
        queueLabel: '门口等位顾客',
        cooldownLabel: '咖啡机冷却',
        attentionLabel: 'VIP 菜单待确认',
        reportTitle: '田园咖啡馆 · 今日营业日报',
        reportSubtitle: 'AI Pier 阳光工坊收获战报',
        emptyHint: '阳光草坪正等待开业，新建任意 AI Pier 会话即可点亮你的田园咖啡馆！',
        statusWorking: '端咖啡 / 收麦子',
        statusApproval: 'VIP 菜单 !',
        statusCooldown: '咖啡机冷却 CD',
        statusFailed: '小状况待处理',
        statusIdle: '悠闲茶歇',
      };
}

export function getAgentColor(agent: string): string {
  const lower = agent.toLowerCase();
  if (lower.includes('claude')) return '#f97316';
  if (lower.includes('codex') || lower.includes('openai')) return '#38bdf8';
  if (lower.includes('agy') || lower.includes('gemini') || lower.includes('antigravity')) {
    return '#a78bfa';
  }
  let hash = 0;
  for (let i = 0; i < lower.length; i += 1) {
    hash = (hash * 31 + lower.charCodeAt(i)) >>> 0;
  }
  const palette = ['#2dd4bf', '#60a5fa', '#f472b6', '#facc15', '#4ade80'];
  return palette[hash % palette.length]!;
}
