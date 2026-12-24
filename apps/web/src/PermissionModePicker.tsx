import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Agent, PermissionMode } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { PierSelect } from '@ai-pier/react';
import { Icon } from './Icon.tsx';
import { elevatedPermissionConfirmOptions, useConfirm } from './ConfirmDialog.tsx';
import { useLocale } from './i18n.tsx';
import { DiagnosticCopyButton } from './DiagnosticCopyButton.tsx';
import { problem } from './environment.ts';
import { usePierKeys } from './pier-cache.ts';
import { clearDraftPermissionMode } from './useLivePermissionSwitch.ts';

export const knownPermissionLabelsEn: Record<string, string> = {
  dontAsk: 'Auto Deny',
  acceptEdits: 'Auto-Accept Edits',
  'accept-edits': 'Auto-Accept Edits',
  auto: 'Auto Mode',
  default: 'Default',
  plan: 'Plan Mode',
  bypassPermissions: 'Full Access',
  'full-access': 'Full Access',
  'read-only': 'Read Only',
  'ask-user': 'Ask Approval',
  'auto-review': 'Auto Review',
};

export const knownPermissionLabels: Record<string, string> = {
  dontAsk: '自动拒绝',
  acceptEdits: '自动接受编辑',
  'accept-edits': '自动接受编辑',
  auto: '自动模式',
  default: '默认（请求批准）',
  plan: '计划模式',
  bypassPermissions: '完全访问',
  'full-access': '完全访问',
  'read-only': '只读',
  'ask-user': '请求批准',
  'auto-review': '帮我批准',
};

export function permissionDisplayName(
  id: string | undefined,
  modes: readonly PermissionMode[] | undefined,
  isEn: boolean,
  agent?: Agent,
): string | undefined {
  const map = isEn ? knownPermissionLabelsEn : knownPermissionLabels;
  if (id) return modes?.find((m) => m.id === id)?.label ?? map[id] ?? id;
  const fallback = modes?.find((m) => m.isDefault)?.label;
  if (fallback) return fallback;
  if (agent === 'codex') return isEn ? 'Follow session' : '沿用会话设置';
  return isEn ? 'Default' : '默认权限';
}

export function isElevatedPermissionId(
  id: string | undefined,
  modes: readonly PermissionMode[] | undefined,
): boolean {
  if (id === 'bypassPermissions' || id === 'full-access') return true;
  if (id) return false;
  const defaultMode = modes?.find((m) => m.isDefault);
  return defaultMode?.id === 'bypassPermissions' || defaultMode?.id === 'full-access';
}

export function usePermissionModesQuery({
  client,
  deviceId,
  sessionId,
  agent,
  enabled = true,
}: {
  client: PierClient;
  deviceId?: string;
  sessionId?: string;
  agent: Agent;
  enabled?: boolean;
}) {
  return useQuery({
    queryKey: ['permission-modes', deviceId ?? '', agent, sessionId],
    queryFn: ({ signal }) =>
      sessionId
        ? client.sessionPermissionModes(sessionId, { signal })
        : client.permissionModes(agent, { deviceId, signal }),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

interface PermissionModeMenuProps {
  modes: readonly PermissionMode[] | undefined;
  isPending: boolean;
  error: unknown;
  agent: Agent;
  /** Draft override; undefined means the source default. */
  permissionMode?: string;
  /** The resolved mode used to mark the active row. */
  effectivePermissionId?: string;
  onSelect?(mode?: string): void;
}

/** The selectable permission list rendered inside the ExecutionPanel popover. */
export function PermissionModeMenu({
  modes,
  isPending,
  error,
  agent,
  permissionMode,
  effectivePermissionId,
  onSelect,
}: PermissionModeMenuProps) {
  const { isEn } = useLocale();
  const confirm = useConfirm();
  const confirmingRef = useRef(false);

  if (!isPending && !error && modes && modes.length === 0) {
    return (
      <div className="exec-perm-readonly" role="note" data-testid="permission-native-readonly">
        <span className="exec-perm-readonly-icon" aria-hidden="true">
          <Icon name="info" size={15} />
        </span>
        <div className="exec-perm-readonly-copy">
          <strong>{isEn ? 'Managed by native client' : '由原生客户端管理权限'}</strong>
          <p>
            {isEn
              ? 'This runtime does not support changing permissions from the web. Native client settings will be used.'
              : '当前运行时暂不支持通过网页切换权限，将沿用原生客户端设置。'}
          </p>
        </div>
      </div>
    );
  }

  const defaultPermission = modes?.find((m) => m.isDefault);
  return (
    <div
      className="exec-col-scroll"
      role="menu"
      aria-label={isEn ? 'Permission modes' : '权限模式选项'}
    >
      <button
        role="menuitemradio"
        type="button"
        aria-checked={!permissionMode}
        className={'exec-item' + (!permissionMode ? ' is-active' : '')}
        onClick={() => onSelect?.(undefined)}
      >
        <span className="exec-item-copy">
          <strong>
            {agent === 'codex'
              ? isEn
                ? 'Follow session'
                : '沿用会话设置'
              : isEn
                ? 'Use default'
                : '沿用默认'}
          </strong>
          <small>
            {defaultPermission?.description ??
              (isEn
                ? 'Keep the runtime current permission setting.'
                : '沿用运行时当前的权限设置。')}
          </small>
        </span>
        {!permissionMode && <Icon name="check" size={14} />}
      </button>
      {modes?.map((item) => {
        const active =
          permissionMode === item.id || (!permissionMode && effectivePermissionId === item.id);
        return (
          <button
            key={item.id}
            role="menuitemradio"
            type="button"
            aria-checked={active}
            className={'exec-item' + (active ? ' is-active' : '')}
            onClick={async () => {
              if (item.requiresConfirmation && effectivePermissionId !== item.id) {
                if (confirmingRef.current) return;
                confirmingRef.current = true;
                try {
                  const accepted = await confirm(elevatedPermissionConfirmOptions(item, isEn));
                  if (!accepted) return;
                } finally {
                  confirmingRef.current = false;
                }
              }
              onSelect?.(item.id);
            }}
          >
            <span className="exec-item-copy">
              <span className="exec-item-row">
                <strong>{item.label}</strong>
                {item.requiresConfirmation && (
                  <span
                    className="exec-warn-dot"
                    title={isEn ? 'High-permission mode' : '高权限模式'}
                  />
                )}
              </span>
              <small>{item.description}</small>
            </span>
            {active && <Icon name="check" size={14} />}
          </button>
        );
      })}
      {isPending && (
        <p className="exec-state" role="status">
          {isEn ? 'Loading permission modes…' : '正在读取权限模式…'}
        </p>
      )}
      {error ? (
        <p className="exec-state is-error" role="alert">
          {problem(error)}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Compact live tier switch shown in the read-only approval wait state. It applies
 * the source's real session mode protocol immediately; sources without a session
 * mode protocol (Agy App) receive accurate in-app guidance instead of fake options.
 */
export function LivePermissionModeBar({
  client,
  sessionId,
  agent,
  deviceId,
  currentMode,
  disabled = false,
  showNativeGuidance = true,
}: {
  client: PierClient;
  sessionId: string;
  agent: Agent;
  deviceId?: string;
  currentMode?: string;
  disabled?: boolean;
  showNativeGuidance?: boolean;
}) {
  const { isEn } = useLocale();
  const confirm = useConfirm();
  const cache = useQueryClient();
  const keys = usePierKeys();
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const modesQuery = usePermissionModesQuery({ client, sessionId, agent, deviceId });
  const mutation = useMutation({
    mutationFn: (mode: string) => client.setSessionPermissionMode(sessionId, mode),
    onSuccess: () => {
      setError('');
      clearDraftPermissionMode(sessionId);
      void cache.invalidateQueries({ queryKey: keys.session(sessionId) });
      void cache.invalidateQueries({ queryKey: keys.catalog });
    },
    onError: (cause) => setError(problem(cause)),
  });

  if (modesQuery.isPending) {
    return (
      <p className="exec-state" role="status" data-testid="live-permission-mode">
        {isEn ? 'Loading permission modes…' : '正在读取权限模式…'}
      </p>
    );
  }
  if (modesQuery.isError) {
    const loadError = problem(modesQuery.error);
    return (
      <div
        className="exec-state is-error problem-with-diagnostic"
        role="alert"
        data-testid="live-permission-mode"
      >
        <span>{loadError}</span>
        <DiagnosticCopyButton
          client={client}
          sessionId={sessionId}
          errorMessage={loadError}
          variant="inline"
          showDownload={false}
          testId="permission-diagnostic-copy"
        />
      </div>
    );
  }
  const modes = modesQuery.data ?? [];
  if (modes.length === 0) {
    if (!showNativeGuidance) return null;
    return (
      <div className="readonly-permission-guidance" data-testid="app-permission-guidance">
        <strong>
          {isEn ? 'Permission is managed in the native app' : '权限由原生客户端统一管理'}
        </strong>
        <span>
          {agent === 'agy-app'
            ? isEn
              ? 'Agy App has no per-session permission protocol. Open Agy App Settings → Permissions / Auto-execution to change the global auto-execution policy and permission preset; it applies to this session on the next turn.'
              : 'Agy App 不提供会话级权限切换接口。请打开 Agy App「设置 → 权限 / 自动执行」，调整全局自动执行策略与权限预设；该设置对本会话的后续请求生效。'
            : isEn
              ? 'This source manages permissions natively and has no live session-mode switch.'
              : '此来源由原生客户端管理权限，不支持会话进行中切换模式。'}
        </span>
      </div>
    );
  }

  const value = currentMode && modes.some((m) => m.id === currentMode) ? currentMode : '';
  return (
    <div className="readonly-recovery" data-testid="live-permission-mode">
      <label className="readonly-recovery-action">
        <span>{isEn ? 'Permission tier' : '权限模式'}</span>
        <PierSelect
          ariaLabel={isEn ? 'Switch permission tier' : '切换权限模式'}
          title={isEn ? 'Switch permission tier' : '切换权限模式'}
          testId="live-permission-select"
          variant="compact"
          locale={isEn ? 'en' : 'zh'}
          value={value}
          placeholder={isEn ? 'Choose tier' : '选择权限模式'}
          disabled={disabled || mutation.isPending || confirming}
          options={modes.map((item) => ({
            value: item.id,
            label: item.label,
            description: item.description,
            badge: item.requiresConfirmation ? (isEn ? 'Elevated' : '高权限') : undefined,
          }))}
          onChange={async (mode) => {
            if (!mode || mode === currentMode || confirming) return;
            const target = modes.find((m) => m.id === mode);
            if (target?.requiresConfirmation) {
              setConfirming(true);
              try {
                const accepted = await confirm(elevatedPermissionConfirmOptions(target, isEn));
                if (!accepted) return;
              } finally {
                setConfirming(false);
              }
            }
            mutation.mutate(mode);
          }}
        />
      </label>
      {mutation.isPending && (
        <span className="exec-state" role="status">
          {isEn ? 'Switching…' : '正在切换…'}
        </span>
      )}
      {error && (
        <div
          className="exec-state is-error problem-with-diagnostic"
          role="alert"
          data-testid="live-permission-error"
        >
          <span>{error}</span>
          <DiagnosticCopyButton
            client={client}
            sessionId={sessionId}
            errorMessage={error}
            variant="inline"
            showDownload={false}
            testId="permission-switch-diagnostic-copy"
          />
        </div>
      )}
    </div>
  );
}
