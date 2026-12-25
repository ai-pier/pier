import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { WorldClient } from './client.ts';
import { worldSkins, type WorldSkin } from './model.ts';

function mapCliError(err: unknown): never {
  if (err instanceof PierPluginCliError) throw err;
  if (err instanceof PierClientError) {
    throw new PierPluginCliError(err.code || 'world_request_failed', err.message, {
      exitCode: err.status === 400 ? 2 : err.status === 403 ? 4 : 1,
      recoverable: err.status < 500,
      cause: err,
    });
  }
  throw err;
}

function makeClient(api: PierClient): WorldClient {
  return new WorldClient({
    request: <T>(path: string, init?: RequestInit) => api.requestJson<T>(path, init),
  });
}

export function registerCli(ctx: PierPluginCliContext): void {
  const root = (ctx.program as Command)
    .command('world')
    .description('Inspect or configure the gamified Pier World pixel simulation plugin');

  root
    .command('status')
    .description('Show current Pier World level, XP, skin, buildings and today stats')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const client = makeClient(ctx.client() as PierClient);
        const snap = await client.getSnapshot();
        if (opts.json) {
          console.log(JSON.stringify(snap, null, 2));
          return;
        }
        const rank = snap.level.titleZh[snap.profile.skin];
        const skinLabel =
          snap.profile.skin === 'cyber'
            ? '赛博工坊 (cyber)'
            : snap.profile.skin === 'farm'
              ? '田园咖啡馆 (farm)'
              : '海上方舟 · 滤水逆袭 (raft)';
        console.log(`Pier World · Lv.${snap.level.level} ${rank} [${skinLabel}]`);
        console.log(
          `XP: ${snap.profile.xp} (${snap.level.currentLevelXp}/${snap.level.nextLevelXp}) · Credits: ${snap.profile.credits} · Streak: ${snap.profile.streakDays}d`,
        );
        console.log(
          `World: ${snap.totals.totalBuildings} buildings · ${snap.totals.activeWorkers} working / ${snap.totals.totalSessions} sessions · ${snap.totals.attentionCount} attention · ${snap.totals.queuedMessages} queued · ${snap.totals.cooldownReactors} cooldown`,
        );
        console.log(
          `Today: ${snap.today.completedTurns} turns · ${snap.today.resolvedApprovals} approvals · +${snap.today.xpEarned} XP`,
        );
      } catch (err) {
        mapCliError(err);
      }
    });

  root
    .command('skin <skin>')
    .description('Switch Pier World visual skin (cyber | farm | raft)')
    .action(async (skinArg: string) => {
      try {
        if (!worldSkins.includes(skinArg as WorldSkin)) {
          throw new PierPluginCliError(
            'invalid_skin',
            `Invalid skin "${skinArg}". Expected one of: ${worldSkins.join(', ')}`,
            { exitCode: 2, recoverable: true },
          );
        }
        const client = makeClient(ctx.client() as PierClient);
        const profile = await client.updatePreferences({ skin: skinArg as WorldSkin });
        console.log(`Pier World skin updated to: ${profile.skin}`);
      } catch (err) {
        mapCliError(err);
      }
    });
}
