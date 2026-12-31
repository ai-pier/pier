import type { Agent, PierMcpAccess, ReplySettings } from '@ai-pier/core';
import type {
  BootstrapMatterInput,
  BootstrapMatterResult,
  Matter,
  MatterMemoryEntry,
  MatterExperimentalSettings,
  WorktreePolicy,
} from '../model.ts';
import { buildCoordinatorColdStartPrompt } from '../cold-start.ts';
import { prepareBootstrapWorktree } from '../bootstrap-worktree.ts';
import { localizeText, type MatterStarterTemplate } from '../starter-templates.ts';
import type { WorktreeInfo } from '../worktree.ts';
import type { MatterRouteContext } from './context.ts';

export interface BootstrapLaunchTarget {
  agent: Agent;
  cwd: string;
  deviceId?: string;
  pierMcp?: PierMcpAccess;
  settings?: ReplySettings;
  experimental: MatterExperimentalSettings;
}

export async function launchBootstrapCoordinator(opts: {
  ctx: Pick<MatterRouteContext, 'host' | 'store' | 'dispatchPrompts'> & { worktreeBase?: string };
  req: object;
  matter: Matter;
  requestId: string;
  title: string;
  effectiveSummary?: string;
  trimmedPrompt?: string;
  template?: MatterStarterTemplate;
  locale: BootstrapMatterInput['locale'];
  hintAddon?: string;
  launchTarget: BootstrapLaunchTarget;
  requestedWorktree?: WorktreePolicy;
  requestedBranch?: string;
  requestedBaseBranch?: string;
  memoryFields: { memory?: MatterMemoryEntry; memories?: MatterMemoryEntry[] };
}): Promise<BootstrapMatterResult> {
  const {
    ctx: { host, store, worktreeBase, dispatchPrompts },
    req,
    matter,
    requestId,
    title,
    effectiveSummary,
    trimmedPrompt,
    template,
    locale,
    hintAddon,
    launchTarget,
    requestedWorktree,
    requestedBranch,
    requestedBaseBranch,
    memoryFields,
  } = opts;

  let effectiveCwd = launchTarget.cwd;
  let worktreeInfo: WorktreeInfo | undefined;
  let worktreeManaged: boolean | undefined;
  if (requestedWorktree !== undefined) {
    const prepared = await prepareBootstrapWorktree({
      host,
      requestId,
      cwd: launchTarget.cwd,
      title,
      deviceId: launchTarget.deviceId,
      permissionMode: launchTarget.settings?.permissionMode,
      worktree: requestedWorktree,
      branch: requestedBranch,
      baseBranch: requestedBaseBranch,
      worktreeBase,
    });
    effectiveCwd = prepared.cwd;
    worktreeInfo = prepared.worktree;
    worktreeManaged = prepared.worktreeManaged;
    await store.upsertBootstrapOperation?.({
      requestId,
      matterId: matter.id,
      worktree: worktreeInfo,
    });
  }
  const effectivePrompt = trimmedPrompt
    ? trimmedPrompt
    : template
      ? localizeText(template.starterPrompt, locale)
      : buildCoordinatorColdStartPrompt({
          title,
          summary: effectiveSummary,
          cwd: effectiveCwd,
          locale,
        });
  const pluginData = {
    matters: {
      matterId: matter.id,
      role: 'coordinator',
      contextMode: 'collaborate',
      ...(hintAddon && { coordinatorHintAddon: hintAddon }),
    },
  };
  dispatchPrompts.set(pluginData, { experimental: launchTarget.experimental });
  const receipt = await host.createSession({
    agent: launchTarget.agent,
    cwd: effectiveCwd,
    ...(launchTarget.deviceId && { deviceId: launchTarget.deviceId }),
    text: effectivePrompt,
    requestId,
    request: req,
    ...(launchTarget.pierMcp && { pierMcp: launchTarget.pierMcp }),
    ...(launchTarget.settings && { settings: launchTarget.settings }),
    pluginData,
  });
  const createdSessionId = receipt.sessionId;
  const binding = createdSessionId
    ? ((await store.getBinding(createdSessionId)) ??
      (await store.assignSession(matter.id, {
        sessionId: createdSessionId,
        role: 'coordinator',
        contextMode: 'collaborate',
      })))
    : undefined;
  await store.upsertBootstrapOperation?.({
    requestId,
    matterId: matter.id,
    ...(createdSessionId && { coordinatorSessionId: createdSessionId }),
    ...(worktreeInfo && { worktree: worktreeInfo }),
  });
  host.notifyWorkspaceChange();
  return {
    matter: await store.requireMatter(matter.id),
    ...(template && { templateId: template.id }),
    ...(createdSessionId && { coordinatorSessionId: createdSessionId }),
    ...(binding && { binding }),
    ...memoryFields,
    receipt,
    ...(worktreeInfo && { worktree: worktreeInfo }),
    ...(worktreeManaged !== undefined && { worktreeManaged }),
    ...(hintAddon && { coordinatorHint: hintAddon }),
  };
}
