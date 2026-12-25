import { z } from 'zod';
import type { WorldCapabilities } from './capabilities.ts';
import type { WorldWorkPhase } from './work-phase.ts';

export const WORLD_PLUGIN_ID = 'world';
export const WORLD_GRID_SIZE = 24;
export const WORLD_MAX_BUILDINGS = 24;
export const WORLD_MAX_WORKERS_PER_BUILDING = 8;
export const WORLD_MAX_TOTAL_WORKERS = 48;
export const WORLD_MAX_FEED_EVENTS = 40;
export const WORLD_MAX_TRACKED_QUEUES = 500;

export const worldSkins = ['cyber', 'farm', 'raft'] as const;
export type WorldSkin = (typeof worldSkins)[number];

export const worldWorkerStates = ['working', 'approval', 'cooldown', 'failed', 'idle'] as const;
export type WorldWorkerState = (typeof worldWorkerStates)[number];

export const worldEventKinds = [
  'turn_completed',
  'approval_resolved',
  'session_created',
  'quota_cooldown',
  'message_queued',
  'achievement_unlocked',
  'level_up',
] as const;
export type WorldEventKind = (typeof worldEventKinds)[number];

export interface WorldPluginOptions {
  /** Cache TTL in milliseconds for read-only snapshot aggregation (default 1200ms). */
  snapshotCacheMs?: number;
}

export interface WorldPreferences {
  skin: WorldSkin;
  powerSave: boolean;
  showFloatingText: boolean;
  soundEnabled: boolean;
}

export interface WorldLevelInfo {
  level: number;
  titleZh: Record<WorldSkin, string>;
  titleEn: Record<WorldSkin, string>;
  totalXp: number;
  currentLevelXp: number;
  nextLevelXp: number;
  progress: number;
}

export interface WorldProfile {
  ownerId: string;
  skin: WorldSkin;
  powerSave: boolean;
  showFloatingText: boolean;
  soundEnabled: boolean;
  xp: number;
  credits: number;
  completedTurns: number;
  resolvedApprovals: number;
  sessionsCreated: number;
  streakDays: number;
  lastActiveDate: string | null;
  updatedAt: string;
}

export interface WorldDailyStats {
  dayKey: string;
  completedTurns: number;
  resolvedApprovals: number;
  sessionsCreated: number;
  xpEarned: number;
  creditsEarned: number;
  peakWorkers: number;
}

export interface WorldAchievementDef {
  id: string;
  icon: string;
  cyberTitleZh: string;
  cyberTitleEn: string;
  farmTitleZh: string;
  farmTitleEn: string;
  raftTitleZh: string;
  raftTitleEn: string;
  descZh: string;
  descEn: string;
  xpReward: number;
}

export interface WorldAchievementState extends WorldAchievementDef {
  unlocked: boolean;
  unlockedAt?: string;
}

export interface WorldBuildingLayout {
  groupKey: string;
  gridX: number;
  gridY: number;
  updatedAt: string;
}

export interface WorldWorker {
  sessionId: string;
  title: string;
  agent: string;
  agentLabel: string;
  model?: string;
  modelLabel?: string;
  effort?: string;
  provider?: string;
  role: 'lead' | 'child' | 'member';
  state: WorldWorkerState;
  workPhase?: WorldWorkPhase;
  activeTool?: string;
  unread?: boolean;
  lastCompletedAt?: string;
  focusText?: string;
  deviceName?: string;
  queuedCount: number;
  hasAttention: boolean;
  attentionSummary?: string;
  cooldownResetsAt?: string;
  cooldownReason?: string;
  topologyAccentColor?: string;
  topologyBadge?: string;
  updatedAt: string;
}

export interface WorldSessionReadRecord {
  sessionId: string;
  lastCompletedAt: string | null;
  lastReadAt: string | null;
  updatedAt: string;
}

export interface WorldBuildingGrowthRecord {
  groupKey: string;
  firstSeenAt: string;
  growthXp: number;
  completedTurns: number;
  resolvedApprovals: number;
  maxLevel: 1 | 2 | 3 | 4;
  updatedAt: string;
}

export interface WorldBuildingTierDef {
  level: 1 | 2 | 3 | 4;
  minXp: number;
  cyberZh: string;
  cyberEn: string;
  farmZh: string;
  farmEn: string;
  raftZh: string;
  raftEn: string;
}

export const WORLD_BUILDING_TIERS: readonly WorldBuildingTierDef[] = [
  {
    level: 1,
    minXp: 0,
    cyberZh: '前哨极客舱',
    cyberEn: 'Outpost Pod',
    farmZh: '森林小木屋',
    farmEn: 'Timber Cabin',
    raftZh: '破木浮板',
    raftEn: 'Driftwood Plank',
  },
  {
    level: 2,
    minXp: 120,
    cyberZh: '脉冲研发楼',
    cyberEn: 'Pulse Tech Lab',
    farmZh: '红砖街角咖啡屋',
    farmEn: 'Corner Brick Cafe',
    raftZh: '铁皮拾荒坞',
    raftEn: 'Salvage Dock',
  },
  {
    level: 3,
    minXp: 360,
    cyberZh: '赛博霓虹工坊',
    cyberEn: 'Cyber Neon Foundry',
    farmZh: '二层露台烘焙坊',
    farmEn: 'Terrace Bakery',
    raftZh: '海上净水工坊',
    raftEn: 'Purifier Deck',
  },
  {
    level: 4,
    minXp: 800,
    cyberZh: '量子天穹要塞',
    cyberEn: 'Quantum Citadel',
    farmZh: '阳光风车庄园',
    farmEn: 'Windmill Manor',
    raftZh: '钢铁海景方舟',
    raftEn: 'Steel Sea Ark',
  },
] as const;

export function getBuildingTierDef(level: 1 | 2 | 3 | 4): WorldBuildingTierDef {
  return WORLD_BUILDING_TIERS[Math.max(0, Math.min(3, level - 1))]!;
}

export function getBuildingTierName(
  tier: WorldBuildingTierDef,
  skin: WorldSkin,
  isEn: boolean,
): string {
  if (skin === 'cyber') return isEn ? tier.cyberEn : tier.cyberZh;
  if (skin === 'farm') return isEn ? tier.farmEn : tier.farmZh;
  return isEn ? tier.raftEn : tier.raftZh;
}

export function getAchievementTitle(
  item: WorldAchievementDef,
  skin: WorldSkin,
  isEn: boolean,
): string {
  if (skin === 'cyber') return isEn ? item.cyberTitleEn : item.cyberTitleZh;
  if (skin === 'farm') return isEn ? item.farmTitleEn : item.farmTitleZh;
  return isEn ? item.raftTitleEn : item.raftTitleZh;
}

export function formatFeedEventLabel(ev: WorldFeedEvent, skin: WorldSkin, isEn: boolean): string {
  if (skin === 'cyber') return isEn ? ev.labelCyberEn : ev.labelCyberZh;
  if (skin === 'farm') return isEn ? ev.labelFarmEn : ev.labelFarmZh;
  if (ev.kind === 'turn_completed') {
    return isEn
      ? `+${ev.creditsDelta || 15} Water · Fresh Purifier Batch`
      : `+${ev.creditsDelta || 15} 淡水 · 滤出纯净水`;
  }
  if (ev.kind === 'approval_resolved') {
    return isEn
      ? `+${ev.creditsDelta || 30} Water · Captain Cleared Gate`
      : `+${ev.creditsDelta || 30} 淡水 · 船长开闸放行`;
  }
  if (ev.kind === 'session_created') {
    return isEn ? '+35 XP · New Deckhand Aboard' : '+35 XP · 新船员登筏';
  }
  if (ev.kind === 'quota_cooldown') {
    return isEn ? 'Purifier Filter Overheated' : '海水滤芯过热冷却中';
  }
  if (ev.kind === 'message_queued') {
    return isEn ? 'Drifting Crate Queued' : '漂流物资箱入队待捞';
  }
  if (ev.kind === 'level_up') {
    return isEn ? 'Ocean Ark Upgraded!' : '海上方舟扩建升级！';
  }
  return isEn ? ev.labelFarmEn : ev.labelFarmZh;
}

export interface WorldBuilding {
  id: string;
  groupKey: string;
  title: string;
  kind: 'matter' | 'workspace' | 'overflow';
  level: 1 | 2 | 3 | 4;
  growthXp: number;
  nextLevelXp: number | null;
  growthProgress: number;
  ageDays: number;
  completedTurns: number;
  gridX: number;
  gridY: number;
  customPlaced: boolean;
  leadWorker?: WorldWorker;
  workers: WorldWorker[];
  totalSessions: number;
  activeCount: number;
  attentionCount: number;
  queuedCount: number;
  cooldownCount: number;
  earliestCooldownResetAt?: string;
  status: 'active' | 'attention' | 'cooldown' | 'idle';
  updatedAt: string;
}

export interface WorldAttentionPin {
  id: string;
  sessionId?: string;
  buildingId?: string;
  title: string;
  summary: string;
  severity: 'info' | 'warning' | 'urgent' | 'danger';
  at?: string;
}

export interface WorldDeviceBeacon {
  id: string;
  name: string;
  online: boolean;
}

export interface WorldFeedEvent {
  id: string;
  kind: WorldEventKind;
  sessionId?: string;
  buildingKey?: string;
  xpDelta: number;
  creditsDelta: number;
  labelCyberZh: string;
  labelCyberEn: string;
  labelFarmZh: string;
  labelFarmEn: string;
  at: string;
}

export interface WorldDeliveryDigestItem {
  id: string;
  buildingKey: string;
  buildingTitle: string;
  sessionId?: string;
  workerTitle: string;
  kind: 'turn_completed' | 'approval_resolved';
  summary: string;
  at: string;
}

export interface WorldSnapshot {
  generatedAt: string;
  revision: number;
  profile: WorldProfile;
  level: WorldLevelInfo;
  today: WorldDailyStats;
  buildings: WorldBuilding[];
  attentionPins: WorldAttentionPin[];
  devices: WorldDeviceBeacon[];
  achievements: WorldAchievementState[];
  recentEvents: WorldFeedEvent[];
  recentDeliveries: WorldDeliveryDigestItem[];
  capabilities?: WorldCapabilities;
  totals: {
    totalSessions: number;
    renderedWorkers: number;
    totalBuildings: number;
    renderedBuildings: number;
    activeWorkers: number;
    attentionCount: number;
    queuedMessages: number;
    cooldownReactors: number;
    onlineDevices: number;
    leadCount: number;
    workingLeads: number;
    unreadLeads: number;
  };
}

export const worldPreferencesPatchSchema = z.object({
  skin: z.enum(worldSkins).optional(),
  powerSave: z.boolean().optional(),
  showFloatingText: z.boolean().optional(),
  soundEnabled: z.boolean().optional(),
});

export type WorldPreferencesPatch = z.infer<typeof worldPreferencesPatchSchema>;

export const worldLayoutPutSchema = z.object({
  groupKey: z.string().trim().min(1).max(160),
  gridX: z
    .number()
    .int()
    .min(0)
    .max(WORLD_GRID_SIZE - 1),
  gridY: z
    .number()
    .int()
    .min(0)
    .max(WORLD_GRID_SIZE - 1),
});

export type WorldLayoutPut = z.infer<typeof worldLayoutPutSchema>;

export const worldMarkReadSchema = z.object({
  sessionIds: z.array(z.string().trim().min(1).max(200)).min(1).max(64),
});

export type WorldMarkReadInput = z.infer<typeof worldMarkReadSchema>;

export const WORLD_ACHIEVEMENTS: readonly WorldAchievementDef[] = [
  {
    id: 'first-spark',
    icon: 'spark',
    cyberTitleZh: '初次点火',
    cyberTitleEn: 'First Ignition',
    farmTitleZh: '第一杯手冲',
    farmTitleEn: 'First Pour-Over',
    raftTitleZh: '第一桶淡水',
    raftTitleEn: 'First Fresh Water',
    descZh: '完成第 1 次 Agent 回合产出',
    descEn: 'Complete your first agent turn',
    xpReward: 50,
  },
  {
    id: 'multi-crew',
    icon: 'crew',
    cyberTitleZh: '并发矩阵',
    cyberTitleEn: 'Parallel Matrix',
    farmTitleZh: '满座咖啡馆',
    farmTitleEn: 'Full House Cafe',
    raftTitleZh: '全员捞物资',
    raftTitleEn: 'All Hands Salvaging',
    descZh: '同时有 3 位及以上角色在工坊中协作运行',
    descEn: 'Have 3 or more active workers running simultaneously',
    xpReward: 100,
  },
  {
    id: 'approval-hero',
    icon: 'badge',
    cyberTitleZh: '果断拍板官',
    cyberTitleEn: 'Command Decider',
    farmTitleZh: '五星主理人',
    farmTitleEn: 'Five-Star Host',
    raftTitleZh: '船长果断开闸',
    raftTitleEn: 'Captain Decider',
    descZh: '累计响应并处理 3 次审批或待介入指令',
    descEn: 'Resolve 3 approval or human-attention prompts',
    xpReward: 120,
  },
  {
    id: 'builder-5',
    icon: 'tower',
    cyberTitleZh: '星港蓝图师',
    cyberTitleEn: 'Base Architect',
    farmTitleZh: '小镇规划师',
    farmTitleEn: 'Town Planner',
    raftTitleZh: '木筏扩建大师',
    raftTitleEn: 'Raft Shipwright',
    descZh: '累计新启 5 个任务会话或自定义一次建筑布局',
    descEn: 'Create 5 sessions or customize your world layout',
    xpReward: 90,
  },
  {
    id: 'ten-deliveries',
    icon: 'trophy',
    cyberTitleZh: '十连交付',
    cyberTitleEn: 'Ten Shipments',
    farmTitleZh: '金牌烘焙日',
    farmTitleEn: 'Golden Roast Day',
    raftTitleZh: '十桶纯净水',
    raftTitleEn: 'Ten Pure Barrels',
    descZh: '累计完成 10 次有效产出回合',
    descEn: 'Complete 10 productive turns',
    xpReward: 160,
  },
  {
    id: 'reactor-calm',
    icon: 'battery',
    cyberTitleZh: '冷静充能',
    cyberTitleEn: 'Coolant Master',
    farmTitleZh: '慢火烘焙',
    farmTitleEn: 'Slow Roast',
    raftTitleZh: '滤芯冷静',
    raftTitleEn: 'Filter Cooldown Pro',
    descZh: '稳健渡过一次额度冷却倒计时',
    descEn: 'Weather a quota cooldown timer gracefully',
    xpReward: 80,
  },
  {
    id: 'dual-theme',
    icon: 'palette',
    cyberTitleZh: '双界旅人',
    cyberTitleEn: 'Dual-World Traveler',
    farmTitleZh: '跨界店长',
    farmTitleEn: 'World Hopper',
    raftTitleZh: '跨海领航者',
    raftTitleEn: 'Realm Navigator',
    descZh: '体验多主题世界一键切换',
    descEn: 'Switch between multiple world skins',
    xpReward: 60,
  },
  {
    id: 'level-5',
    icon: 'crown',
    cyberTitleZh: '领航城主',
    cyberTitleEn: 'Citadel Commander',
    farmTitleZh: '田园大庄园主',
    farmTitleEn: 'Grand Estate Owner',
    raftTitleZh: '海上方舟之王',
    raftTitleEn: 'Ocean Ark Sovereign',
    descZh: '将世界繁荣等级提升至 Lv.5',
    descEn: 'Reach World Level 5',
    xpReward: 250,
  },
] as const;

const LEVEL_RANKS: ReadonlyArray<{
  minLevel: number;
  cyberZh: string;
  cyberEn: string;
  farmZh: string;
  farmEn: string;
  raftZh: string;
  raftEn: string;
}> = [
  {
    minLevel: 1,
    cyberZh: '微型前哨',
    cyberEn: 'Micro Outpost',
    farmZh: '街角咖啡摊',
    farmEn: 'Corner Stand',
    raftZh: '求生破木筏',
    raftEn: 'Driftwood Raft',
  },
  {
    minLevel: 3,
    cyberZh: '脉冲工坊',
    cyberEn: 'Pulse Workshop',
    farmZh: '阳光咖啡屋',
    farmEn: 'Sunny Cafe',
    raftZh: '拾荒滤水台',
    raftEn: 'Salvage Purifier',
  },
  {
    minLevel: 5,
    cyberZh: '星港基地',
    cyberEn: 'Starport Base',
    farmZh: '风车烘焙庄园',
    farmEn: 'Windmill Manor',
    raftZh: '海上净水堡垒',
    raftEn: 'Ocean Purifier Fort',
  },
  {
    minLevel: 8,
    cyberZh: '量子要塞',
    cyberEn: 'Quantum Citadel',
    farmZh: '丰收田园小镇',
    farmEn: 'Harvest Village',
    raftZh: '钢铁海景方舟',
    raftEn: 'Steel Ocean Ark',
  },
  {
    minLevel: 12,
    cyberZh: '天穹母舰',
    cyberEn: 'Orbital Nexus',
    farmZh: '传奇牧场王国',
    farmEn: 'Dreamland Estate',
    raftZh: '深海浮城母舰',
    raftEn: 'Pelagic Megacity',
  },
];

export function xpRequiredForLevel(level: number): number {
  const safe = Math.max(1, Math.floor(level));
  return Math.round(120 * Math.pow(safe, 1.35));
}

export function computeLevelInfo(totalXp: number): WorldLevelInfo {
  const xp = Math.max(0, Math.floor(totalXp));
  let level = 1;
  let remaining = xp;
  while (level < 99) {
    const need = xpRequiredForLevel(level);
    if (remaining < need) {
      const rank = findRank(level);
      return {
        level,
        titleZh: { cyber: rank.cyberZh, farm: rank.farmZh, raft: rank.raftZh },
        titleEn: { cyber: rank.cyberEn, farm: rank.farmEn, raft: rank.raftEn },
        totalXp: xp,
        currentLevelXp: remaining,
        nextLevelXp: need,
        progress: need > 0 ? Math.min(1, remaining / need) : 1,
      };
    }
    remaining -= need;
    level += 1;
  }
  const top = findRank(level);
  return {
    level,
    titleZh: { cyber: top.cyberZh, farm: top.farmZh, raft: top.raftZh },
    titleEn: { cyber: top.cyberEn, farm: top.farmEn, raft: top.raftEn },
    totalXp: xp,
    currentLevelXp: remaining,
    nextLevelXp: xpRequiredForLevel(level),
    progress: 1,
  };
}

function findRank(level: number) {
  let chosen = LEVEL_RANKS[0]!;
  for (const rank of LEVEL_RANKS) {
    if (level >= rank.minLevel) chosen = rank;
  }
  return chosen;
}

export function formatLocalDayKey(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
