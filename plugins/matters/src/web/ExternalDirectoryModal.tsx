import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PeerMessageReplyMode } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { ExternalDirectoryClient } from '../directory-client.ts';
import type { ExternalCoordinatorEntry } from '../directory-model.ts';
import { ExternalDirectoryRegisterForm } from './ExternalDirectoryRegisterForm.tsx';
import { Icon } from './Icon.tsx';
import { sanitizeErrorReason } from './web-errors.ts';

export interface ExternalDirectoryModalProps {
  host: PierWebPluginHost;
  selectedSessionId?: string;
  isEn: boolean;
  onClose(): void;
}

export function ExternalDirectoryModal({
  host,
  selectedSessionId,
  isEn,
  onClose,
}: ExternalDirectoryModalProps) {
  const dirClient = useMemo(
    () => new ExternalDirectoryClient({ requestJson: host.request }),
    [host],
  );
  const cache = useQueryClient();
  const [tab, setTab] = useState<'entries' | 'calls'>('entries');
  const [query, setQuery] = useState('');
  const [showRegister, setShowRegister] = useState(false);
  const [callingId, setCallingId] = useState('');
  const [callText, setCallText] = useState('');
  const [callReplyMode, setCallReplyMode] = useState<PeerMessageReplyMode>(
    selectedSessionId ? 'send-back' : 'caller-waits',
  );
  const [copiedId, setCopiedId] = useState('');
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [banner, setBanner] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== undefined) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = undefined;
      }
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const entriesQuery = useQuery({
    queryKey: ['matters-directory', query.trim()],
    queryFn: ({ signal }) => dirClient.list({ q: query.trim() || undefined, signal }),
  });

  const callsQuery = useQuery({
    queryKey: ['matters-directory-calls'],
    enabled: tab === 'calls',
    queryFn: ({ signal }) => dirClient.listCalls({ limit: 50, signal }),
  });

  const invalidate = () => {
    void cache.invalidateQueries({ queryKey: ['matters-directory'] });
    void cache.invalidateQueries({ queryKey: ['matters-directory-calls'] });
  };

  const toggleMutation = useMutation({
    mutationFn: (entry: ExternalCoordinatorEntry) =>
      dirClient.update(entry.id, { enabled: !entry.enabled }),
    onSuccess: () => {
      setBanner(null);
      invalidate();
    },
    onError: (err) => {
      setBanner({ tone: 'err', text: sanitizeErrorReason(err, isEn) });
    },
  });

  const removeMutation = useMutation({
    mutationFn: (id: string) => dirClient.remove(id),
    onSuccess: () => {
      setBanner(null);
      invalidate();
    },
    onError: (err) => {
      setBanner({ tone: 'err', text: sanitizeErrorReason(err, isEn) });
    },
  });

  const callMutation = useMutation({
    mutationFn: (entry: ExternalCoordinatorEntry) =>
      dirClient.call(entry.id, {
        text: callText.trim(),
        ...(selectedSessionId && { fromSessionId: selectedSessionId }),
        replyMode:
          callReplyMode === 'send-back' && !selectedSessionId ? 'caller-waits' : callReplyMode,
      }),
    onSuccess: (res) => {
      setCallingId('');
      setCallText('');
      setBanner({
        tone: 'ok',
        text: isEn
          ? `Sent to "${res.entry.name}" (round ${res.call.relayRound}/${res.entry.maxRelayRounds}).`
          : `已呼叫「${res.entry.name}」（轮次 ${res.call.relayRound}/${res.entry.maxRelayRounds}）。`,
      });
      invalidate();
    },
    onError: (err) => {
      setBanner({ tone: 'err', text: sanitizeErrorReason(err, isEn) });
      void cache.invalidateQueries({ queryKey: ['matters-directory-calls'] });
    },
  });

  const copySessionId = async (entry: ExternalCoordinatorEntry) => {
    try {
      await navigator.clipboard.writeText(entry.sessionId);
      setCopiedId(entry.id);
      if (copiedTimerRef.current !== undefined) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = undefined;
        setCopiedId((prev) => (prev === entry.id ? '' : prev));
      }, 1500);
    } catch {
      setBanner({
        tone: 'err',
        text: isEn ? 'Clipboard copy unavailable.' : '当前环境无法写入剪贴板。',
      });
    }
  };

  const entries = entriesQuery.data ?? [];
  const calls = callsQuery.data ?? [];

  return (
    <div
      className="matter-dir-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="matter-dir-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? 'External Coordinator Directory' : '对外主控名录'}
        data-testid="matter-directory-modal"
      >
        <header className="matter-dir-head">
          <div className="matter-dir-title-wrap">
            <h3>{isEn ? 'External Coordinator Directory' : '对外应答主控名录'}</h3>
            <p>
              {isEn
                ? 'Discover registered external coordinators and send loop-guarded cross-team calls.'
                : '检索中心 Hub 登记的对外应答主控，支持一键停用、复制与防环跨主控呼叫。'}
            </p>
          </div>
          <button
            type="button"
            className="matter-dir-close"
            data-testid="matter-directory-close"
            aria-label={isEn ? 'Close' : '关闭'}
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </button>
        </header>

        <div className="matter-dir-bar">
          <div className="matter-dir-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'entries'}
              className={'matter-dir-tab' + (tab === 'entries' ? ' is-active' : '')}
              data-testid="matter-directory-tab-entries"
              onClick={() => setTab('entries')}
            >
              {isEn ? `Directory (${entries.length})` : `名录 (${entries.length})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'calls'}
              className={'matter-dir-tab' + (tab === 'calls' ? ' is-active' : '')}
              data-testid="matter-directory-tab-calls"
              onClick={() => setTab('calls')}
            >
              {isEn ? 'Audit Log' : '呼叫记录'}
            </button>
          </div>
          {tab === 'entries' && (
            <button
              type="button"
              className="matter-dir-btn is-primary"
              data-testid="matter-directory-open-register"
              onClick={() => {
                setBanner(null);
                setShowRegister((v) => !v);
              }}
            >
              {showRegister ? (isEn ? 'Cancel' : '收起登记') : isEn ? '+ Register' : '+ 登记主控'}
            </button>
          )}
        </div>

        <div className="matter-dir-body">
          {banner && (
            <div
              role={banner.tone === 'err' ? 'alert' : 'status'}
              className={'matter-dir-banner is-' + banner.tone}
              data-testid="matter-directory-banner"
            >
              {banner.text}
            </div>
          )}

          {tab === 'entries' && (
            <>
              <div className="matter-dir-search-row">
                <input
                  type="search"
                  className="matter-dir-input"
                  data-testid="matter-directory-search"
                  placeholder={
                    isEn
                      ? 'Search by name, module, owner, or description…'
                      : '按名称、模块、负责人或说明检索…'
                  }
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>

              {showRegister && (
                <ExternalDirectoryRegisterForm
                  dirClient={dirClient}
                  isEn={isEn}
                  onRegistered={(created) => {
                    setShowRegister(false);
                    setBanner({
                      tone: 'ok',
                      text: isEn
                        ? `Registered "${created.name}".`
                        : `已登记对外主控「${created.name}」。`,
                    });
                    invalidate();
                  }}
                  onError={(err) => {
                    setBanner({ tone: 'err', text: sanitizeErrorReason(err, isEn) });
                  }}
                />
              )}

              {entriesQuery.isLoading ? (
                <p className="matter-dir-empty">{isEn ? 'Loading directory…' : '正在加载名录…'}</p>
              ) : entries.length === 0 ? (
                <p className="matter-dir-empty" data-testid="matter-directory-empty">
                  {isEn
                    ? 'No external coordinators registered yet.'
                    : '暂无匹配的对外应答主控名录项。'}
                </p>
              ) : (
                <ul className="matter-dir-list" data-testid="matter-directory-list">
                  {entries.map((entry) => {
                    const isCalling = callingId === entry.id;
                    return (
                      <li
                        key={entry.id}
                        className={'matter-dir-card' + (!entry.enabled ? ' is-disabled' : '')}
                        data-testid={`matter-dir-card-${entry.id}`}
                      >
                        <div className="matter-dir-card-top">
                          <div className="matter-dir-card-title">
                            <strong>{entry.name}</strong>
                            <span className="matter-dir-pill">{entry.module}</span>
                            {!entry.enabled && (
                              <span className="matter-dir-pill is-off">
                                {isEn ? 'Disabled' : '已停用'}
                              </span>
                            )}
                          </div>
                          <div className="matter-dir-card-meta">
                            {entry.ownerName && <span>@{entry.ownerName}</span>}
                            <span>
                              {isEn
                                ? `Max rounds ${entry.maxRelayRounds}`
                                : `防环上限 ${entry.maxRelayRounds} 轮`}
                            </span>
                            {entry.defaultDisallowedTools?.length ? (
                              <span>
                                {isEn
                                  ? `Blocked tools: ${entry.defaultDisallowedTools.length}`
                                  : `禁用工具 ${entry.defaultDisallowedTools.length} 项`}
                              </span>
                            ) : null}
                          </div>
                        </div>
                        {entry.description && (
                          <p className="matter-dir-card-desc">{entry.description}</p>
                        )}
                        <code className="matter-dir-session">{entry.sessionId}</code>

                        <div className="matter-dir-card-actions">
                          <button
                            type="button"
                            className="matter-dir-btn"
                            data-testid={`matter-dir-copy-${entry.id}`}
                            onClick={() => void copySessionId(entry)}
                          >
                            {copiedId === entry.id
                              ? isEn
                                ? 'Copied'
                                : '已复制'
                              : isEn
                                ? 'Copy ID'
                                : '复制会话 ID'}
                          </button>
                          <button
                            type="button"
                            className="matter-dir-btn is-primary"
                            data-testid={`matter-dir-call-btn-${entry.id}`}
                            disabled={!entry.enabled}
                            onClick={() => {
                              setBanner(null);
                              setCallingId(isCalling ? '' : entry.id);
                            }}
                          >
                            {isCalling ? (isEn ? 'Close' : '收起') : isEn ? 'Call' : '发起呼叫'}
                          </button>
                          <button
                            type="button"
                            className="matter-dir-btn"
                            data-testid={`matter-dir-toggle-${entry.id}`}
                            disabled={toggleMutation.isPending}
                            onClick={() => toggleMutation.mutate(entry)}
                          >
                            {entry.enabled
                              ? isEn
                                ? 'Disable'
                                : '一键停用'
                              : isEn
                                ? 'Enable'
                                : '恢复启用'}
                          </button>
                          <button
                            type="button"
                            className="matter-dir-btn is-danger"
                            data-testid={`matter-dir-remove-${entry.id}`}
                            disabled={removeMutation.isPending}
                            onClick={() => removeMutation.mutate(entry.id)}
                          >
                            {isEn ? 'Remove' : '删除'}
                          </button>
                        </div>

                        {isCalling && (
                          <form
                            className="matter-dir-call-box"
                            data-testid={`matter-dir-call-form-${entry.id}`}
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (callText.trim() && !callMutation.isPending) {
                                callMutation.mutate(entry);
                              }
                            }}
                          >
                            <textarea
                              rows={2}
                              className="matter-dir-textarea"
                              data-testid={`matter-dir-call-text-${entry.id}`}
                              placeholder={
                                isEn
                                  ? 'Message for external coordinator…'
                                  : '输入要发送给对外主控的问题或协作请求…'
                              }
                              value={callText}
                              onChange={(e) => setCallText(e.target.value)}
                            />
                            <div className="matter-dir-call-foot">
                              <PierSelect
                                className="matter-dir-select"
                                ariaLabel={isEn ? 'Reply mode' : '回传模式'}
                                title={isEn ? 'Reply mode' : '选择回传模式'}
                                testId={`matter-dir-call-reply-mode-${entry.id}`}
                                locale={isEn ? 'en' : 'zh'}
                                value={
                                  callReplyMode === 'send-back' && !selectedSessionId
                                    ? 'caller-waits'
                                    : callReplyMode
                                }
                                options={[
                                  ...(selectedSessionId
                                    ? [{ value: 'send-back', label: 'send-back' }]
                                    : []),
                                  { value: 'caller-waits', label: 'caller-waits' },
                                  { value: 'none', label: 'none' },
                                ]}
                                onChange={(next) => setCallReplyMode(next as PeerMessageReplyMode)}
                              />
                              <button
                                type="submit"
                                className="matter-dir-btn is-primary"
                                data-testid={`matter-dir-call-submit-${entry.id}`}
                                disabled={!callText.trim() || callMutation.isPending}
                              >
                                {callMutation.isPending
                                  ? isEn
                                    ? 'Sending…'
                                    : '发送中…'
                                  : isEn
                                    ? 'Send Call'
                                    : '确认呼叫'}
                              </button>
                            </div>
                          </form>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}

          {tab === 'calls' && (
            <>
              {callsQuery.isLoading ? (
                <p className="matter-dir-empty">{isEn ? 'Loading audit log…' : '正在加载记录…'}</p>
              ) : calls.length === 0 ? (
                <p className="matter-dir-empty" data-testid="matter-directory-calls-empty">
                  {isEn ? 'No cross-coordinator calls recorded yet.' : '暂无跨主控呼叫记录。'}
                </p>
              ) : (
                <ul className="matter-dir-list" data-testid="matter-directory-calls-list">
                  {calls.map((c) => (
                    <li key={c.id} className="matter-dir-card">
                      <div className="matter-dir-card-top">
                        <div className="matter-dir-card-title">
                          <strong>{c.directoryName}</strong>
                          <span className={'matter-dir-pill is-status-' + c.status}>
                            {c.status}
                          </span>
                          <span className="matter-dir-pill">
                            R{c.relayRound} · {c.replyMode}
                          </span>
                        </div>
                        <div className="matter-dir-card-meta">
                          {c.errorCode && <code>{c.errorCode}</code>}
                          <span>{new Date(c.createdAt).toLocaleString()}</span>
                        </div>
                      </div>
                      {c.messagePreview && (
                        <p className="matter-dir-card-desc">{c.messagePreview}</p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
