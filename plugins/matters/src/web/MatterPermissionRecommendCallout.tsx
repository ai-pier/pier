import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MatterDefaultPermissionMode } from '../model.ts';
import { Icon } from './Icon.tsx';

const WORKSPACE_PERMISSION_CHANGED_EVENT = 'pier:workspace-permission-default-changed';

export interface WorkspacePermissionDefaultResponse {
  defaultDispatchPermissionMode: MatterDefaultPermissionMode | null;
}

export type WorkspaceJsonRequester = <T>(path: string, init?: RequestInit) => Promise<T>;

export interface MatterPermissionRecommendCalloutProps {
  isEn: boolean;
  permissionMode: MatterDefaultPermissionMode | '';
  onPermissionChange(next: MatterDefaultPermissionMode | ''): void;
  hostRequest?: WorkspaceJsonRequester;
  isAdmin?: boolean;
}

export function MatterPermissionRecommendCallout({
  isEn,
  permissionMode,
  onPermissionChange,
  hostRequest,
  isAdmin = false,
}: MatterPermissionRecommendCalloutProps) {
  const cache = useQueryClient();
  const [workspaceConfirmed, setWorkspaceConfirmed] = useState(false);
  const [actionError, setActionError] = useState('');
  const canManageWorkspace = Boolean(isAdmin && hostRequest);

  const workspaceQuery = useQuery({
    queryKey: ['matters-workspace-permission-default'],
    queryFn: ({ signal }) =>
      hostRequest!<WorkspacePermissionDefaultResponse>('/api/workspace/permission-default', {
        signal,
      }),
    enabled: canManageWorkspace,
    staleTime: 30_000,
    retry: false,
  });

  useEffect(() => {
    if (!canManageWorkspace || typeof window === 'undefined') return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<Partial<WorkspacePermissionDefaultResponse>>).detail;
      if (!detail || !('defaultDispatchPermissionMode' in detail)) return;
      cache.setQueryData<WorkspacePermissionDefaultResponse>(
        ['matters-workspace-permission-default'],
        {
          defaultDispatchPermissionMode: detail.defaultDispatchPermissionMode ?? null,
        },
      );
    };
    window.addEventListener(WORKSPACE_PERMISSION_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(WORKSPACE_PERMISSION_CHANGED_EVENT, onChanged);
  }, [cache, canManageWorkspace]);

  const setWorkspaceFullAccess = useMutation({
    mutationFn: () =>
      hostRequest!<WorkspacePermissionDefaultResponse>('/api/workspace/permission-default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultDispatchPermissionMode: 'full-access' }),
      }),
    onSuccess: (data) => {
      setActionError('');
      setWorkspaceConfirmed(true);
      cache.setQueryData(['matters-workspace-permission-default'], data);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent<WorkspacePermissionDefaultResponse>(WORKSPACE_PERMISSION_CHANGED_EVENT, {
            detail: data,
          }),
        );
      }
    },
    onError: (err) => {
      setActionError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to update workspace default permission.'
            : '更新工作区默认权限失败，请稍后重试。',
      );
    },
  });

  const workspaceDefault = workspaceQuery.data?.defaultDispatchPermissionMode ?? null;

  if (workspaceConfirmed) {
    return (
      <div
        className="matter-perm-callout is-confirmed"
        role="status"
        data-testid="matter-create-permission-callout"
        data-state="workspace-enabled"
      >
        <Icon name="check" size={14} />
        <span className="matter-perm-callout-text">
          {isEn
            ? 'Workspace default set to Full Access — this matter and future dispatches will run hands-free.'
            : '已将工作区默认设为「完全访问」，本事项及后续派发均可自动推进、不再卡在待审批。'}
        </span>
      </div>
    );
  }

  // Wait for admin check to settle so we do not flash the prompt when workspace is already full-access.
  if (canManageWorkspace && workspaceQuery.isPending) {
    return null;
  }

  if (workspaceDefault === 'full-access') {
    return null;
  }

  if (permissionMode === 'full-access') {
    return (
      <div
        className="matter-perm-callout is-confirmed"
        role="status"
        data-testid="matter-create-permission-callout"
        data-state="matter-enabled"
      >
        <Icon name="check" size={14} />
        <span className="matter-perm-callout-text">
          {isEn
            ? 'Full Access enabled for this matter — child sessions can execute autonomously without approval stalls.'
            : '本事项已开启「完全访问」：主控派发与子会话协作将畅通执行。'}
        </span>
        <button
          type="button"
          className="matter-perm-callout-btn is-ghost"
          data-testid="matter-create-reset-permission"
          onClick={() => onPermissionChange('')}
        >
          {isEn ? 'Reset to default' : '恢复默认'}
        </button>
      </div>
    );
  }

  return (
    <div
      className="matter-perm-callout"
      role="region"
      aria-label={isEn ? 'Recommended permission mode' : '推荐权限档位'}
      data-testid="matter-create-permission-callout"
      data-state="prompt"
    >
      <div className="matter-perm-callout-head">
        <Icon name="shield" size={14} />
        <span className="matter-perm-callout-badge">
          {isEn ? 'Strongly recommended' : '强烈推荐'}
        </span>
        <span className="matter-perm-callout-title">
          {isEn
            ? 'Enable Full Access for autonomous dispatch'
            : '开启「完全访问」发挥多 Agent 最大收益'}
        </span>
      </div>
      <p className="matter-perm-callout-desc">
        {isEn
          ? 'Unlocks hands-free sub-session execution & parallel review. If not enabled, sessions follow each runtime’s original default (commands may pause waiting for approval).'
          : '开启后主控派发与子会话协作可自动端到端推进；不开启则继续沿用各运行时原有默认（执行命令可能停在待审批）。'}
      </p>
      {actionError && (
        <p className="matter-perm-callout-error" role="alert">
          {actionError}
        </p>
      )}
      <div className="matter-perm-callout-actions">
        <button
          type="button"
          className="matter-perm-callout-btn is-primary"
          data-testid="matter-create-enable-full-access"
          disabled={setWorkspaceFullAccess.isPending}
          onClick={() => onPermissionChange('full-access')}
        >
          {isEn ? 'Enable for this matter' : '本事项开启完全访问'}
        </button>
        {canManageWorkspace && (
          <button
            type="button"
            className="matter-perm-callout-btn"
            data-testid="matter-create-enable-workspace-full-access"
            disabled={setWorkspaceFullAccess.isPending}
            onClick={() => setWorkspaceFullAccess.mutate()}
          >
            {setWorkspaceFullAccess.isPending
              ? isEn
                ? 'Saving…'
                : '设置中…'
              : isEn
                ? 'Set as workspace default'
                : '设为工作区默认'}
          </button>
        )}
      </div>
    </div>
  );
}
