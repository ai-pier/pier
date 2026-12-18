import { useEffect, useMemo, useState } from 'react';
import {
  nativeProviderId,
  providerAllowsAgent,
  type Detail,
  type PermissionMode,
  type ProviderProfile,
  type ReplyModels,
  type RuntimeSource,
} from '@ai-pier/core';
import type { PierForkDialogClient } from './ForkDialog.tsx';
import { formatError, isExpectedCapabilityStatus, type PierLocale } from './shared.ts';

export function useForkDialogData(input: {
  client: PierForkDialogClient;
  sessionId: string;
  providedDetail?: Detail;
  open: boolean;
  providerId: string;
  locale: PierLocale;
  onError?: (error: Error) => void;
}) {
  const { client, sessionId, providedDetail, open, providerId, locale, onError } = input;
  const isEn = locale === 'en';

  const [detail, setDetail] = useState<Detail | null>(providedDetail ?? null);
  const [runtimes, setRuntimes] = useState<RuntimeSource[]>([]);
  const [providers, setProviders] = useState<ProviderProfile[]>([]);
  const [modelCatalog, setModelCatalog] = useState<ReplyModels | undefined>(undefined);
  const [permissionModes, setPermissionModes] = useState<PermissionMode[]>([]);
  const [loading, setLoading] = useState(!providedDetail);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    if (providedDetail) setDetail(providedDetail);
  }, [providedDetail]);

  useEffect(() => {
    if (!open || providedDetail) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    void client
      .read(sessionId, { recentTurns: 1, signal: controller.signal })
      .then((next) => {
        if (!controller.signal.aborted) setDetail(next);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        const err = new Error(formatError(cause, isEn ? 'Failed to load session' : '读取会话失败'));
        setLoadError(err.message);
        onError?.(err);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, providedDetail, client, sessionId, isEn, onError]);

  const deviceId = detail?.session.device?.id;
  const agent = detail?.session.agent;
  const currentProviderId = detail?.provider ?? detail?.session.provider ?? nativeProviderId;

  useEffect(() => {
    if (!open || !agent) return;
    const controller = new AbortController();
    const signal = controller.signal;

    const safeOptional = <T>(promise: Promise<T>, fallback: T): Promise<T> =>
      promise.catch((cause: unknown) => {
        if (!signal.aborted && !isExpectedCapabilityStatus(cause)) {
          onError?.(
            new Error(formatError(cause, isEn ? 'Failed to load options' : '读取配置失败')),
          );
        }
        return fallback;
      });

    const rtPromise = client.runtimes
      ? safeOptional(client.runtimes({ deviceId, signal }), [])
      : Promise.resolve([]);
    const provPromise = client.providers
      ? safeOptional(client.providers({ deviceId, signal }), [])
      : Promise.resolve([]);
    const permPromise = client.sessionPermissionModes
      ? client.sessionPermissionModes(sessionId, { signal }).catch((cause: unknown) => {
          if (client.permissionModes) {
            return safeOptional(client.permissionModes(agent, { deviceId, signal }), []);
          }
          if (!signal.aborted && !isExpectedCapabilityStatus(cause)) {
            onError?.(
              new Error(
                formatError(cause, isEn ? 'Failed to load permissions' : '读取权限模式失败'),
              ),
            );
          }
          return [];
        })
      : client.permissionModes
        ? safeOptional(client.permissionModes(agent, { deviceId, signal }), [])
        : Promise.resolve([]);

    void Promise.all([rtPromise, provPromise, permPromise]).then(([rts, provs, perms]) => {
      if (signal.aborted) return;
      setRuntimes(rts);
      setProviders(provs);
      setPermissionModes(perms);
    });

    return () => controller.abort();
  }, [open, client, sessionId, agent, deviceId, isEn, onError]);

  const supportedWireApis = runtimes.find((rt) => rt.id === agent)?.supportedWireApis;
  const compatibleProviders = useMemo(() => {
    const list = providers.filter(
      (profile) =>
        (profile.mode === 'native' ||
          !supportedWireApis?.length ||
          (profile.wireApi !== undefined && supportedWireApis.includes(profile.wireApi))) &&
        providerAllowsAgent(profile, agent),
    );
    if (!list.some((p) => p.id === nativeProviderId)) {
      list.unshift({
        id: nativeProviderId,
        label: isEn ? 'Native (Default)' : '原生（默认）',
        mode: 'native',
        hasCredentials: true,
      });
    }
    return list;
  }, [providers, supportedWireApis, isEn, agent]);

  const effectiveProviderId =
    providerId && compatibleProviders.some((p) => p.id === providerId)
      ? providerId
      : (compatibleProviders.find((p) => p.id !== currentProviderId)?.id ?? currentProviderId);
  const currentProvider = compatibleProviders.find((p) => p.id === currentProviderId) ?? {
    id: currentProviderId,
    label: currentProviderId === nativeProviderId ? (isEn ? 'Native' : '原生') : currentProviderId,
    mode: currentProviderId === nativeProviderId ? ('native' as const) : ('proxy' as const),
    hasCredentials: true,
  };
  const targetProvider =
    compatibleProviders.find((p) => p.id === effectiveProviderId) ?? currentProvider;
  const isTargetProxy = targetProvider.mode === 'proxy';

  useEffect(() => {
    if (!open || !detail) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const promise = isTargetProxy
      ? client.providerModels
        ? client.providerModels(targetProvider.id, { deviceId, signal })
        : Promise.resolve(undefined)
      : detail.canConfigureReply === true && client.replyModels
        ? client.replyModels(sessionId, { signal })
        : Promise.resolve(undefined);

    void promise
      .then((catalog) => {
        if (!signal.aborted) setModelCatalog(catalog);
      })
      .catch((cause: unknown) => {
        if (!signal.aborted && !isExpectedCapabilityStatus(cause)) {
          onError?.(
            new Error(formatError(cause, isEn ? 'Failed to load models' : '读取模型列表失败')),
          );
        }
        if (!signal.aborted) setModelCatalog(undefined);
      });
    return () => controller.abort();
  }, [open, detail, isTargetProxy, targetProvider.id, client, deviceId, sessionId, isEn, onError]);

  return {
    detail,
    loading,
    loadError,
    compatibleProviders,
    currentProvider,
    targetProvider,
    isTargetProxy,
    modelCatalog,
    permissionModes,
  };
}
