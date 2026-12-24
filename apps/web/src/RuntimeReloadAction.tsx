import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { BrokerBlockingDetails } from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { pierKeys } from './pier-cache.ts';
import {
  formatBrokerBlockingSummary,
  parseBrokerBlockingDetails,
  RUNTIME_BUSY_CODE,
} from './runtime-reload-details.ts';

export interface RuntimeReloadActionProps {
  client: PierClient;
  details?: unknown;
  isEn?: boolean;
  variant?: 'banner' | 'inline';
  onReloaded(): void;
}

export function RuntimeReloadAction({
  client,
  details,
  isEn = false,
  variant = 'banner',
  onReloaded,
}: RuntimeReloadActionProps) {
  const cache = useQueryClient();
  const [blockingDetails, setBlockingDetails] = useState<BrokerBlockingDetails | undefined>(() =>
    parseBrokerBlockingDetails(details),
  );
  const [reloading, setReloading] = useState(false);
  const [confirmForce, setConfirmForce] = useState(false);
  const [reloadError, setReloadError] = useState('');

  useEffect(() => {
    const parsed = parseBrokerBlockingDetails(details);
    if (parsed) setBlockingDetails(parsed);
  }, [details]);

  const summary = formatBrokerBlockingSummary(blockingDetails, isEn);

  async function runReload(force: boolean) {
    if (reloading) return;
    setReloading(true);
    setReloadError('');
    try {
      await client.reloadRuntimeBroker({ force });
      setConfirmForce(false);
      void Promise.all([
        cache.invalidateQueries({ queryKey: pierKeys.catalog }),
        cache.invalidateQueries({ queryKey: ['runtimes'] }),
        cache.invalidateQueries({ queryKey: ['providers'] }),
        cache.invalidateQueries({ queryKey: ['create-catalog'] }),
        cache.invalidateQueries({ queryKey: ['creation-capabilities'] }),
        cache.invalidateQueries({ queryKey: ['permission-modes'] }),
        cache.invalidateQueries({ queryKey: ['new-session-devices'] }),
      ]);
      onReloaded();
    } catch (error) {
      if (!force && error instanceof PierClientError && error.code === RUNTIME_BUSY_CODE) {
        const freshDetails = parseBrokerBlockingDetails(error.details);
        if (freshDetails) setBlockingDetails(freshDetails);
        setConfirmForce(true);
      } else {
        setReloadError(problem(error, isEn ? 'en' : 'zh'));
      }
    } finally {
      setReloading(false);
    }
  }

  return (
    <div
      className={`runtime-reload-panel runtime-reload-panel--${variant}`}
      data-testid="runtime-reload-panel"
    >
      <div className="runtime-reload-summary" data-testid="runtime-reload-summary">
        {summary}
      </div>

      {confirmForce ? (
        <div className="runtime-reload-confirm" data-testid="runtime-force-reload-confirm">
          <span className="runtime-reload-confirm-text" data-testid="runtime-force-reload-warning">
            {isEn
              ? 'Active broker-hosted sessions or unconfirmed operations are still running. Force reload will interrupt those turns. Continue?'
              : '检测到仍有托管中的活跃会话或未确认操作，强制重载将中断这些未完成回合。确认强制重载并恢复吗？'}
          </span>
          <div className="runtime-reload-controls">
            <button
              type="button"
              className="runtime-reload-btn runtime-reload-btn--danger"
              data-testid="runtime-force-reload-confirm-btn"
              disabled={reloading}
              onClick={() => void runReload(true)}
            >
              {reloading
                ? isEn
                  ? 'Reloading…'
                  : '正在强制重载…'
                : isEn
                  ? 'Force reload & recover'
                  : '强制重载并恢复'}
            </button>
            <button
              type="button"
              className="runtime-reload-btn runtime-reload-btn--ghost"
              data-testid="runtime-force-reload-cancel-btn"
              disabled={reloading}
              onClick={() => {
                setConfirmForce(false);
                setReloadError('');
              }}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
          </div>
        </div>
      ) : (
        <div className="runtime-reload-controls">
          <button
            type="button"
            className="runtime-reload-btn runtime-reload-btn--primary"
            data-testid="runtime-reload-btn"
            disabled={reloading}
            onClick={() => void runReload(false)}
          >
            {reloading
              ? isEn
                ? 'Reloading…'
                : '正在重载…'
              : isEn
                ? 'Reload runtime'
                : '重载运行时'}
          </button>
        </div>
      )}

      {reloadError && (
        <div className="runtime-reload-error" role="alert" data-testid="runtime-reload-error">
          {reloadError}
        </div>
      )}
    </div>
  );
}
