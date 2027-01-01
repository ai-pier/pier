import { PierError, type Agent, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import type { CaptainScope, MattersDependency } from './model.ts';

export interface MattersRoutingCandidate {
  matterId: string;
  title: string;
  summary: string;
  activeCoordinatorSessionId: string | null;
  coordinatorCount: number;
  status: 'idle' | 'running' | 'waiting' | 'unavailable' | 'ambiguous';
  duplicateInProgress: boolean;
  activeSessionStates: Array<{
    sessionId: string;
    state: 'running' | 'waiting-approval' | 'waiting-input';
  }>;
  activeChildCount?: number;
  coordinatorWaitingCount?: number;
}

export interface MattersRoutingEvidenceResponse {
  candidates: MattersRoutingCandidate[];
}

export interface MattersBootstrapResult {
  matter: {
    id: string;
    title: string;
    summary?: string;
    status: string;
  };
  coordinatorSessionId?: string;
  receipt?: Receipt;
  worktree?: {
    managed?: boolean;
    repoRoot?: string;
    branch?: string;
    baseBranch?: string;
    warning?: string;
  };
  worktreeManaged?: boolean;
}

export interface MattersDependencyStatus {
  status: MattersDependency;
  message?: string;
}

export class CaptainMattersClient {
  private readonly host: PierPluginServerHost;

  constructor(host: PierPluginServerHost) {
    this.host = host;
  }

  async checkDependency(subject: PluginSubject): Promise<MattersDependencyStatus> {
    const groupingId = this.host.workspace().sessionGroupingPluginId;
    if (!groupingId) {
      return {
        status: 'not_installed',
        message: '未检测到事项底座（matters），请先安装并启用 matters 插件。',
      };
    }
    if (groupingId !== 'matters') {
      return {
        status: 'incompatible',
        message: `当前会话分组插件为 ${groupingId}，船长模式需要 matters 事项底座。`,
      };
    }
    try {
      await this.host.requestAs<MattersRoutingEvidenceResponse>(subject, {
        origin: 'automation',
        method: 'GET',
        url: '/api/matters/routing-evidence?limit=1',
      });
      return { status: 'ready' };
    } catch (error) {
      if (error instanceof PierError) {
        if (error.status === 404) {
          return {
            status: 'incompatible',
            message: 'matters 插件版本过旧，缺少 /api/matters/routing-evidence 能力。',
          };
        }
        if (error.status === 403 && error.code === 'forbidden') {
          return {
            status: 'incompatible',
            message: 'matters 插件未开放所需内部路由契约，请升级 matters 插件。',
          };
        }
      }
      return {
        status: 'unavailable',
        message:
          error instanceof Error ? `事项底座暂不可用：${error.message}` : '事项底座暂不可用。',
      };
    }
  }

  async queryRoutingEvidence(params: {
    subject: PluginSubject;
    scope: CaptainScope;
    query?: string;
    cwd?: string;
    matterIds?: readonly string[];
    limit?: number;
  }): Promise<MattersRoutingEvidenceResponse> {
    const search = new URLSearchParams();
    if (params.query?.trim()) search.set('query', params.query.trim().slice(0, 256));
    if (params.cwd?.trim()) search.set('cwd', params.cwd.trim());
    if (params.matterIds?.length) {
      const cleanedIds = params.matterIds.map((id) => id.trim()).filter(Boolean);
      if (cleanedIds.length) search.set('matterIds', cleanedIds.join(','));
    }
    search.set('scopeKind', params.scope.kind);
    if (params.scope.kind === 'groups' && params.scope.groupIds?.length) {
      search.set('scopeGroupIds', params.scope.groupIds.join(','));
    }
    search.set('includeDescendants', params.scope.includeDescendants ? '1' : '0');
    if (params.scope.isolatedGroupIds.length) {
      search.set('isolatedGroupIds', params.scope.isolatedGroupIds.join(','));
    }
    search.set('limit', String(Math.max(1, Math.min(20, params.limit ?? 8))));
    return this.host.requestAs<MattersRoutingEvidenceResponse>(params.subject, {
      origin: 'automation',
      method: 'GET',
      url: `/api/matters/routing-evidence?${search.toString()}`,
    });
  }

  async bootstrapMatter(params: {
    subject: PluginSubject;
    title: string;
    prompt: string;
    agent: Agent;
    cwd: string;
    requestId: string;
    provider?: string;
    model?: string;
    worktree?: 'none' | 'auto' | 'create';
  }): Promise<MattersBootstrapResult> {
    return this.host.requestAs<MattersBootstrapResult>(params.subject, {
      origin: 'automation',
      method: 'POST',
      url: '/api/matters/bootstrap',
      payload: {
        title: params.title,
        prompt: params.prompt,
        agent: params.agent,
        cwd: params.cwd,
        requestId: params.requestId,
        ...(params.provider && { provider: params.provider }),
        ...(params.model && { model: params.model }),
        worktree: params.worktree ?? 'auto',
      },
    });
  }
}
