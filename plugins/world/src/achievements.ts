import type { WorldAchievementDef, WorldLevelInfo, WorldSkin } from './model.ts';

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

function findRank(level: number) {
  let chosen = LEVEL_RANKS[0]!;
  for (const rank of LEVEL_RANKS) {
    if (level >= rank.minLevel) chosen = rank;
  }
  return chosen;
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

export function getAchievementTitle(
  item: WorldAchievementDef,
  skin: WorldSkin,
  isEn: boolean,
): string {
  if (skin === 'cyber') return isEn ? item.cyberTitleEn : item.cyberTitleZh;
  if (skin === 'farm') return isEn ? item.farmTitleEn : item.farmTitleZh;
  return isEn ? item.raftTitleEn : item.raftTitleZh;
}
