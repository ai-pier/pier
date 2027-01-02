import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginSkillBundle,
} from '@ai-pier/core/plugin';
import { registerCaptainCli } from './cli.ts';
import { CAPTAIN_PLUGIN_ID } from './model.ts';
import { registerCaptainRoutes } from './routes/index.ts';
import { CaptainService, type CaptainServiceOptions } from './service.ts';
import type { CaptainStore } from './store/contract.ts';
import { PostgresCaptainStore } from './store/postgres.ts';
import { SqliteCaptainStore } from './store/sqlite.ts';
import { registerCaptainSuccessionAdapter } from './succession-adapter.ts';
import { createCaptainTools } from './tools.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const skillPath = new URL('../SKILL.md', import.meta.url);

function stripFrontmatter(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/.exec(markdown);
  return match ? markdown.slice(match[0].length) : markdown;
}

function readSkillBody(): string {
  return stripFrontmatter(readFileSync(skillPath, 'utf8')).trim();
}

export const captainSkillSummary = [
  '## Captain Mode (`@ai-pier/plugin-captain`)',
  '',
  'Single-entry conversational dispatcher & global governance operator backed by Matters isolation (`pier captain status|list|start|handover|send|inbox|reply|matters|overview|memories|memory|delegation|session-tail|diagnose|ops|policy|routes|projection`, 18 official `captain_*` MCP tools).',
].join('\n');

export const captainSkillBundles: readonly PierPluginSkillBundle[] = [
  {
    name: 'pier-captain',
    description:
      'Operate AI Pier Captain Mode (status, start/list captains, send instructions, inbox governance, global overview, on-demand read-only memory/delegation/session-tail inspection, diagnostics, matter ops, and triage policies) via `pier captain` CLI and `captain_*` MCP tools.',
    body: readSkillBody,
  },
];

export type CaptainPluginOptions = CaptainServiceOptions;

export function createCaptainPlugin(options?: CaptainPluginOptions): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: CAPTAIN_PLUGIN_ID,
    name: 'Captain',
    description:
      'Single-entry Captain conversation with static first-turn role pointer, atomic Matter routing, externalized lead-only decision inbox, and open projection/SSE contract.',
    version: manifest.version,
    scope: 'hub-only',
    cli: registerCaptainCli,
    skill: readSkillBody,
    skillSummary: captainSkillSummary,
    skills: captainSkillBundles,
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    async server(host) {
      if (typeof host.readOperation !== 'function') {
        throw new Error('Captain requires host.readOperation');
      }

      let store: CaptainStore;
      if (host.database) {
        const pg = new PostgresCaptainStore(host.database);
        await pg.init();
        store = pg;
      } else {
        store = new SqliteCaptainStore(host.stateDir);
      }

      const service = new CaptainService(host, store, options);

      // Register generic session automation protection so Captain sessions are never grouped into
      // Matters and never automatically captured by other plugins (e.g. Briefing).
      const unregisterProtection = host.registerSessionProtectionProvider?.((sessionId) =>
        service.readSessionProtection(sessionId),
      );

      for (const tool of createCaptainTools(service)) {
        host.registerAgentTool(tool);
      }

      registerCaptainSuccessionAdapter(host, store, service.events);

      host.registerRoutes(
        (rawApi) => {
          registerCaptainRoutes(rawApi as FastifyInstance, service);
        },
        {
          allowUserPrincipals: true,
        },
      );

      await service.start();

      return {
        async close() {
          unregisterProtection?.();
          service.close();
          await store.close();
        },
      };
    },
  };
}

export * from './model.ts';
export * from './schemas.ts';
export * from './schemas-context.ts';
export * from './schemas-self-handover.ts';
export * from './role-pointer.ts';
export * from './scope.ts';
export * from './redaction.ts';
export * from './markdown-text.ts';
export * from './triage-analyzer.ts';
export * from './inbox-rules.ts';
export * from './inbox-reconciliation.ts';
export * from './escalation-card.ts';
export * from './triage-pipeline.ts';
export * from './watch-callback-format.ts';
export * from './watch-callback-coordinator.ts';
export * from './client.ts';
export {
  CaptainUpstreamCollector,
  type AttentionEscalationReconcileSummary,
  type CollectorRetryPolicy,
} from './collector.ts';
export { CaptainService, type CaptainServiceOptions } from './service.ts';
export { SqliteCaptainStore } from './store/sqlite.ts';
export { PostgresCaptainStore } from './store/postgres.ts';
export type {
  CaptainStore,
  FindRecentParentDecisionInput,
  LegacyInboxBackfillOptions,
  LegacyInboxBackfillResult,
  ResolveInboxExternallyPatch,
  SupersedeOpenL1InboxInput,
  UpdateInboxStatePatch,
} from './store/contract.ts';

export const captainPlugin = createCaptainPlugin();
export default captainPlugin;
