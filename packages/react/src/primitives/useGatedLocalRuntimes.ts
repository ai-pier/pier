import { useCallback, useEffect, useRef, useState } from 'react';
import type { RuntimeSource } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { formatError, isExpectedCapabilityStatus, type PierLocale } from './shared.ts';

/**
 * Loads the device-less local runtime inventory. The caller must pass
 * `localAdminProbesAllowed` from {@link useWorkspaceAccess}; the hook never
 * issues `/api/runtimes` for a non-admin principal. Failures that are not
 * capability signals are reported through `onError`.
 */
export function useGatedLocalRuntimes(input: {
  client: { runtimes?: PierClient['runtimes'] };
  allowed: boolean;
  locale: PierLocale;
  onError?: (error: Error) => void;
}) {
  const { client, allowed, locale, onError } = input;
  const isEn = locale === 'en';
  const [runtimes, setRuntimes] = useState<RuntimeSource[]>([]);

  // Stable host callback: inline closures must not change refresh identity.
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const refresh = useCallback(async () => {
    if (!allowed || !client.runtimes) return;
    try {
      setRuntimes(await client.runtimes());
    } catch (cause) {
      if (!isExpectedCapabilityStatus(cause)) {
        onErrorRef.current?.(
          new Error(
            formatError(cause, isEn ? 'Failed to load local runtimes' : '读取本机运行时失败'),
          ),
        );
      }
    }
  }, [client, allowed, isEn]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { runtimes, refresh };
}
