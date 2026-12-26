import { isMeaningfulDeliverySummary } from './building-sessions.ts';
import { WORLD_ACHIEVEMENTS, computeLevelInfo } from './model.ts';
import type { WorldStore } from './store-sqlite.ts';

export interface WorldSessionMetaEntry {
  groupKey: string;
  buildingTitle: string;
  workerTitle: string;
  focusText?: string;
  latestTs?: string;
}

export function recordDeliveryIfMeaningful(
  store: WorldStore,
  sessionMeta: ReadonlyMap<string, WorldSessionMetaEntry>,
  ownerId: string,
  sessionId: string,
  kind: 'turn_completed' | 'approval_resolved',
  at: string,
): void {
  const meta = sessionMeta.get(sessionId);
  if (!meta || !isMeaningfulDeliverySummary(meta.focusText)) return;
  store.appendDelivery({
    ownerId,
    buildingKey: meta.groupKey,
    buildingTitle: meta.buildingTitle,
    sessionId,
    workerTitle: meta.workerTitle,
    kind,
    summary: meta.focusText!.trim(),
    at,
  });
}

export function unlockWorldAchievement(
  store: WorldStore,
  ownerId: string,
  achievementId: string,
): void {
  const unlocked = store.unlockAchievement(ownerId, achievementId);
  if (!unlocked) return;
  const def = WORLD_ACHIEVEMENTS.find((a) => a.id === achievementId);
  if (!def) return;
  store.recordProgress({
    ownerId,
    xpDelta: def.xpReward,
    creditsDelta: Math.round(def.xpReward / 2),
  });
  store.appendFeed({
    ownerId,
    kind: 'achievement_unlocked',
    xpDelta: def.xpReward,
    creditsDelta: Math.round(def.xpReward / 2),
    labelCyberZh: `解锁成就 · ${def.cyberTitleZh}`,
    labelCyberEn: `Achievement · ${def.cyberTitleEn}`,
    labelFarmZh: `解锁徽章 · ${def.farmTitleZh}`,
    labelFarmEn: `Badge · ${def.farmTitleEn}`,
  });
}

export function evaluateWorldMilestoneAchievements(
  store: WorldStore,
  ownerId: string,
  activeWorkers = 0,
): void {
  const profile = store.getProfile(ownerId);
  if (profile.completedTurns >= 1) unlockWorldAchievement(store, ownerId, 'first-spark');
  if (profile.completedTurns >= 10) unlockWorldAchievement(store, ownerId, 'ten-deliveries');
  if (profile.resolvedApprovals >= 3) unlockWorldAchievement(store, ownerId, 'approval-hero');
  if (profile.sessionsCreated >= 5) unlockWorldAchievement(store, ownerId, 'builder-5');
  if (activeWorkers >= 3) unlockWorldAchievement(store, ownerId, 'multi-crew');
  const level = computeLevelInfo(store.getProfile(ownerId).xp);
  if (level.level >= 5) unlockWorldAchievement(store, ownerId, 'level-5');
}

export function checkAndRecordLevelUp(
  store: WorldStore,
  ownerId: string,
  beforeLevel: number,
): void {
  const afterLevel = computeLevelInfo(store.getProfile(ownerId).xp).level;
  if (afterLevel <= beforeLevel) return;
  store.appendFeed({
    ownerId,
    kind: 'level_up',
    xpDelta: 0,
    creditsDelta: 50,
    labelCyberZh: `基地晋升 Lv.${afterLevel}!`,
    labelCyberEn: `Base Upgraded Lv.${afterLevel}!`,
    labelFarmZh: `庄园升级 Lv.${afterLevel}!`,
    labelFarmEn: `Estate Upgraded Lv.${afterLevel}!`,
  });
  store.recordProgress({ ownerId, creditsDelta: 50 });
  evaluateWorldMilestoneAchievements(store, ownerId);
}
