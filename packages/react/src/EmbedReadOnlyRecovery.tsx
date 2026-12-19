import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  nativeProviderId,
  type Detail,
  type ProviderProfile,
  type RuntimeSource,
} from '@ai-pier/core';
import {
  ReadOnlyRecoveryActions,
  type ReadOnlyRecoveryRuntimeRequest,
} from './ReadOnlyRecoveryActions.tsx';
import { PierForkDialog, type PierForkDialogClient } from './primitives/ForkDialog.tsx';
import { selectCompatibleProviders } from './primitives/provider-compat.ts';
import {
  formatError,
  isExpectedCapabilityStatus,
  makeUuid,
  type PierLocale,
} from './primitives/shared.ts';
import type { PierSessionEmbedClient, PierSessionEmbedProps } from './SessionEmbed.tsx';
import type { useEmbedSession } from './useEmbedSession.ts';

type EmbedSession = ReturnType<typeof useEmbedSession>;

function useRecoveryCatalog(
  client: PierSessionEmbedClient,
  detail: Detail | null,
  locale: PierLocale,
  onErrorRef: MutableRefObject<((error: Error) => void) | undefined>,
) {
  const [runtimes, setRuntimes] = useState<RuntimeSource[]>([]);
  const [providers, setProviders] = useState<ProviderProfile[]>([]);
  const canFork = detail?.canFork === true;
  const agent = detail?.session.agent;
  const deviceId = detail?.session.device?.id;

  useEffect(() => {
    if (!canFork || !agent) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const isEn = locale === 'en';
    const safe = <T,>(promise: Promise<T> | undefined, fallback: T): Promise<T> =>
      promise
        ? promise.catch((cause: unknown) => {
            if (!signal.aborted && !isExpectedCapabilityStatus(cause)) {
              onErrorRef.current?.(
                new Error(
                  formatError(cause, isEn ? 'Failed to load recovery options' : '读取恢复选项失败'),
                ),
              );
            }
            return fallback;
          })
        : Promise.resolve(fallback);

    void Promise.all([
      safe(client.runtimes?.({ deviceId, signal }), [] as RuntimeSource[]),
      safe(client.providers?.({ deviceId, signal }), [] as ProviderProfile[]),
    ]).then(([nextRuntimes, nextProviders]) => {
      if (signal.aborted) return;
      setRuntimes(nextRuntimes);
      setProviders(nextProviders);
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canFork, agent, deviceId, client, locale]);

  const currentProviderId = detail?.provider ?? detail?.session.provider ?? nativeProviderId;
  const compatibleProviders = useMemo(
    () =>
      detail
        ? selectCompatibleProviders({
            providers,
            runtimes,
            agent: detail.session.agent,
            currentProviderId,
            locale,
          })
        : [],
    [providers, runtimes, detail, currentProviderId, locale],
  );
  return { runtimes, compatibleProviders, currentProviderId };
}

export function EmbedReadOnlyRecovery({
  options,
  session,
  onNavigateSession,
}: {
  options: PierSessionEmbedProps;
  session: EmbedSession;
  onNavigateSession: (sessionId: string, reason: 'fork' | 'runtime') => void;
}) {
  const { client, detail } = session;
  const locale: PierLocale = options.locale ?? 'zh';
  const isEn = locale === 'en';
  const [targetProvider, setTargetProvider] = useState<ProviderProfile | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const onErrorRef = useRef(options.onError);
  onErrorRef.current = options.onError;

  const { runtimes, compatibleProviders, currentProviderId } = useRecoveryCatalog(
    client,
    detail,
    locale,
    onErrorRef,
  );

  if (!detail) return null;
  const deviceOffline = detail.session.device ? detail.session.device.online === false : false;
  const canSwitchProvider = detail.canFork === true && !deviceOffline;
  const permissionMode = detail.replySelection?.permissionMode;

  const forkClient: PierForkDialogClient | undefined = client.fork
    ? {
        read: client.read,
        fork: client.fork,
        providers: client.providers,
        providerModels: undefined,
        runtimes: client.runtimes,
        replyModels: client.replyModels,
        sessionPermissionModes: client.sessionPermissionModes,
        permissionModes: client.permissionModes,
      }
    : undefined;

  function handleSelectProvider(provider: ProviderProfile) {
    setActionError('');
    if (options.onForkSession) {
      void options.onForkSession({ sessionId: detail!.session.id, provider, detail: detail! });
      return;
    }
    if (!client.fork) {
      const message = isEn
        ? 'Fork is not available for this client.'
        : '当前客户端不支持 Fork 恢复。';
      setActionError(message);
      options.onError?.(new Error(message));
      return;
    }
    setTargetProvider(provider);
  }

  async function handleSwitchRuntime(request: ReadOnlyRecoveryRuntimeRequest) {
    setActionError('');
    if (options.onSwitchRuntime) {
      await options.onSwitchRuntime({ sessionId: detail!.session.id, ...request });
      return;
    }
    if (!client.create) {
      const message = isEn
        ? 'Runtime switching is not available for this client.'
        : '当前客户端不支持切换 Runtime。';
      setActionError(message);
      options.onError?.(new Error(message));
      return;
    }
    const cwd = request.cwd ?? detail!.session.cwd;
    if (!cwd) {
      const message = isEn ? 'Missing working directory.' : '缺少工作目录，无法新建会话。';
      setActionError(message);
      options.onError?.(new Error(message));
      return;
    }
    setRuntimeBusy(true);
    try {
      const receipt = await client.create(request.agent, cwd, '', makeUuid(), {
        ...(permissionMode ? { settings: { permissionMode } } : {}),
        sourceSessionId: detail!.session.id,
        lineageKind: 'switch-runtime',
      });
      if (receipt.sessionId) {
        onNavigateSession(receipt.sessionId, 'runtime');
      } else {
        throw new Error(isEn ? 'Create receipt lacks session id.' : '新建回执缺少会话 ID。');
      }
    } catch (cause) {
      const message = formatError(cause, isEn ? 'Failed to switch runtime' : '切换 Runtime 失败');
      setActionError(message);
      options.onError?.(cause instanceof Error ? cause : new Error(message));
    } finally {
      setRuntimeBusy(false);
    }
  }

  return (
    <div className="pier-embed-recovery">
      <ReadOnlyRecoveryActions
        detail={detail}
        locale={locale}
        offline={deviceOffline}
        canSwitchProvider={canSwitchProvider}
        providers={compatibleProviders}
        currentProviderId={currentProviderId}
        runtimes={runtimes}
        permissionMode={permissionMode}
        onSelectProvider={handleSelectProvider}
        onSwitchRuntime={(request) => void handleSwitchRuntime(request)}
      />
      {runtimeBusy && (
        <span className="pier-embed-recovery-status" data-testid="readonly-runtime-pending">
          {isEn ? 'Starting session…' : '正在创建会话…'}
        </span>
      )}
      {actionError && (
        <span className="pier-embed-recovery-error" role="alert">
          {actionError}
        </span>
      )}
      {targetProvider && forkClient && (
        <PierForkDialog
          inline
          open
          client={forkClient}
          sessionId={detail.session.id}
          detail={detail}
          initialProviderId={targetProvider.id}
          locale={locale}
          theme={options.theme}
          onClose={() => setTargetProvider(null)}
          onError={(error) => options.onError?.(error)}
          onForked={(receipt) => {
            setTargetProvider(null);
            if (receipt.sessionId) onNavigateSession(receipt.sessionId, 'fork');
          }}
        />
      )}
    </div>
  );
}
