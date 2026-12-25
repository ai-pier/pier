import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import type { WorldSnapshot } from './model.ts';

export const worldTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'world_status',
    title: 'Pier World Status',
    description:
      'Read-only summary of the gamified Pier World level, XP, selected skin (cyber/farm/raft), active buildings, worker counts, and today stats.',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    annotations: {
      title: 'Pier World Status',
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handler(_args, ctx) {
      const res = (await ctx.request({
        method: 'GET',
        url: '/api/plugins/world/snapshot',
      })) as { snapshot: WorldSnapshot };
      const snap = res.snapshot;
      return {
        skin: snap.profile.skin,
        level: snap.level.level,
        rank: snap.level.titleZh[snap.profile.skin],
        xp: snap.profile.xp,
        credits: snap.profile.credits,
        streakDays: snap.profile.streakDays,
        today: snap.today,
        totals: snap.totals,
        unlockedAchievements: snap.achievements.filter((a) => a.unlocked).map((a) => a.id),
      };
    },
  },
];
