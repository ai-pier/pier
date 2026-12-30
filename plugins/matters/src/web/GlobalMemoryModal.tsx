import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { GlobalMemoryClient } from '../global-memory-client.ts';
import type { GlobalMemoryAudience, GlobalMemoryEntry } from '../global-memory-model.ts';
import { buildGlobalMemoryCompactPrompt, computeGlobalMemoryBudget } from '../memory-budget.ts';
import type { MatterWorkspaceSnapshot } from '../model.ts';
import { Icon } from './Icon.tsx';
import { MemoryBudgetBar, buildGlobalCompactTargets } from './MemoryBudgetBar.tsx';
import { sanitizeErrorReason } from './web-errors.ts';

export interface GlobalMemoryModalProps {
  host: PierWebPluginHost;
  workspace?: MatterWorkspaceSnapshot;
  canWrite: boolean;
  isEn: boolean;
  onClose(): void;
  onChanged(): Promise<void>;
  resolvePreferredCoordinator?(): string | undefined;
}

interface EditorDraft {
  key: string;
  title: string;
  summary: string;
  content: string;
  audience: GlobalMemoryAudience;
  notifyRunning: boolean;
  isEdit: boolean;
}

const EMPTY_DRAFT: EditorDraft = {
  key: '',
  title: '',
  summary: '',
  content: '',
  audience: 'coordinators',
  notifyRunning: false,
  isEdit: false,
};

export function GlobalMemoryModal({
  host,
  workspace,
  canWrite,
  isEn,
  onClose,
  onChanged,
  resolvePreferredCoordinator,
}: GlobalMemoryModalProps) {
  const gmClient = useMemo(() => new GlobalMemoryClient({ requestJson: host.request }), [host]);
  const cache = useQueryClient();
  const [tab, setTab] = useState<'entries' | 'sync'>('entries');
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [expandedKey, setExpandedKey] = useState('');
  const [confirmDeleteKey, setConfirmDeleteKey] = useState('');
  const [banner, setBanner] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      if (confirmDeleteKey) {
        setConfirmDeleteKey('');
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [confirmDeleteKey, onClose]);

  const query = useQuery({
    queryKey: ['matters-global-memory'],
    queryFn: ({ signal }) => gmClient.list({ signal }),
  });

  const invalidate = async () => {
    await cache.invalidateQueries({ queryKey: ['matters-global-memory'] });
    await onChanged();
  };

  const saveMutation = useMutation({
    mutationFn: (input: EditorDraft) =>
      gmClient.upsert(input.key.trim().toLowerCase(), {
        title: input.title.trim(),
        ...(input.summary.trim() ? { summary: input.summary.trim() } : {}),
        content: input.content.trim(),
        audience: input.audience,
        ...(input.notifyRunning ? { notifyRunning: true } : {}),
      }),
    onSuccess: async (res) => {
      setDraft(null);
      const urgentNote = res.notifiedSessions.length
        ? isEn
          ? ` Notified ${res.notifiedSessions.length} running session(s).`
          : ` 已轻提示 ${res.notifiedSessions.length} 个运行中主控。`
        : isEn
          ? ' Coordinators will sync passively on their next turn.'
          : ' 其他主控将在下一轮对话自动无感同步。';
      setBanner({
        tone: 'ok',
        text:
          (isEn
            ? `Saved "${res.entry.key}" (v${res.latestRevision}).`
            : `已保存「${res.entry.key}」（v${res.latestRevision}）。`) + urgentNote,
      });
      await invalidate();
    },
    onError: (err) => {
      setBanner({ tone: 'err', text: sanitizeErrorReason(err, isEn) });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (key: string) => gmClient.remove(key),
    onSuccess: async (res) => {
      setConfirmDeleteKey('');
      setBanner({
        tone: 'ok',
        text: isEn
          ? `Retired "${res.key}" (v${res.latestRevision}). Coordinators will see the removal on their next turn.`
          : `已废止「${res.key}」（v${res.latestRevision}），主控将在下一轮对话收到废止提示。`,
      });
      await invalidate();
    },
    onError: (err) => {
      setBanner({ tone: 'err', text: sanitizeErrorReason(err, isEn) });
    },
  });

  const entries = query.data?.entries ?? [];
  const syncStatuses = query.data?.syncStatuses ?? [];
  const latestRevision = query.data?.latestRevision ?? 0;
  const pendingCoordinators = syncStatuses.filter((s) => !s.synced).length;
  const globalBudget = query.data?.budget ?? computeGlobalMemoryBudget(entries);
  const { sessions, selectedSessionId } = host.getState();
  const compactRoute = buildGlobalCompactTargets({
    sessions,
    selectedSessionId,
    preferredCoordinatorId: resolvePreferredCoordinator?.(),
    workspace,
    syncStatuses,
    isEn,
  });

  function openEdit(entry: GlobalMemoryEntry) {
    setBanner(null);
    setConfirmDeleteKey('');
    setDraft({
      key: entry.key,
      title: entry.title,
      summary: entry.summary,
      content: entry.content,
      audience: entry.audience,
      notifyRunning: false,
      isEdit: true,
    });
  }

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
        aria-label={isEn ? 'Global Shared Memory' : '全局公共记忆'}
        data-testid="matter-global-memory-modal"
      >
        <header className="matter-dir-head">
          <div className="matter-dir-title-wrap">
            <h3>
              {isEn ? 'Global Shared Memory' : '全局公共记忆'}
              {latestRevision > 0 && (
                <span className="matter-dir-pill" style={{ marginLeft: 8 }}>
                  v{latestRevision}
                </span>
              )}
            </h3>
            <p>
              {isEn
                ? 'Workspace-wide rules inherited across matters. Updates sync passively on each coordinator’s next turn without broadcast spam.'
                : '跨所有事项生效的统一约定；变更后通过水位线在主控下一轮对话无感轻提示，无需逐个群发。'}
            </p>
          </div>
          <button
            type="button"
            className="matter-dir-close"
            data-testid="matter-global-memory-close"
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
              data-testid="matter-global-memory-tab-entries"
              onClick={() => {
                setConfirmDeleteKey('');
                setTab('entries');
              }}
            >
              {isEn ? `Rules (${entries.length})` : `公共记忆 (${entries.length})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'sync'}
              className={'matter-dir-tab' + (tab === 'sync' ? ' is-active' : '')}
              data-testid="matter-global-memory-tab-sync"
              onClick={() => {
                setConfirmDeleteKey('');
                setTab('sync');
              }}
            >
              {isEn
                ? `Sync Status (${syncStatuses.length}${pendingCoordinators ? ` · ${pendingCoordinators} pending` : ''})`
                : `同步状态 (${syncStatuses.length}${pendingCoordinators ? ` · ${pendingCoordinators} 待同步` : ''})`}
            </button>
          </div>
          {tab === 'entries' && canWrite && (
            <button
              type="button"
              className="matter-dir-btn is-primary"
              data-testid="matter-global-memory-add"
              onClick={() => {
                setBanner(null);
                setConfirmDeleteKey('');
                setDraft(draft ? null : { ...EMPTY_DRAFT });
              }}
            >
              {draft ? (isEn ? 'Cancel' : '收起编辑') : isEn ? '+ Add Rule' : '+ 新增记忆'}
            </button>
          )}
        </div>

        <div className="matter-dir-body">
          {banner && (
            <div
              role={banner.tone === 'err' ? 'alert' : 'status'}
              className={'matter-dir-banner is-' + banner.tone}
              data-testid="matter-global-memory-banner"
            >
              {banner.text}
            </div>
          )}

          {tab === 'entries' && (
            <>
              {!query.isLoading && (
                <MemoryBudgetBar
                  scope="global"
                  budget={globalBudget}
                  isEn={isEn}
                  promptText={buildGlobalMemoryCompactPrompt({
                    budget: globalBudget,
                    locale: isEn ? 'en' : 'zh',
                  })}
                  targets={compactRoute.targets}
                  selectionMode="inline-picker"
                  defaultTargetId={compactRoute.defaultTargetId}
                  onPrefillDraft={async (sessionId, text) => {
                    await host.appendComposerContext({ sessionId, text, focus: true });
                    onClose();
                    if (host.previewSession) host.previewSession(sessionId);
                    else host.selectSession(sessionId);
                  }}
                />
              )}
              {draft && canWrite && (
                <form
                  className="matter-dir-form"
                  data-testid="matter-global-memory-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!draft.key.trim() || !draft.title.trim() || !draft.content.trim()) {
                      setBanner({
                        tone: 'err',
                        text: isEn
                          ? 'Key, title, and content are required.'
                          : '键名、标题和正文不能为空。',
                      });
                      return;
                    }
                    saveMutation.mutate(draft);
                  }}
                >
                  <div className="matter-dir-form-grid">
                    <label className="matter-dir-field">
                      <span>{isEn ? 'Key (slug)' : '主题键（key）'}</span>
                      <input
                        className="matter-dir-input"
                        data-testid="global-memory-input-key"
                        value={draft.key}
                        disabled={draft.isEdit}
                        placeholder="e.g. review-etiquette"
                        onChange={(e) => setDraft({ ...draft, key: e.target.value })}
                      />
                    </label>
                    <div className="matter-dir-field">
                      <span>{isEn ? 'Audience' : '生效范围'}</span>
                      <PierSelect
                        ariaLabel={isEn ? 'Audience' : '生效范围'}
                        title={isEn ? 'Audience' : '选择生效范围'}
                        testId="global-memory-input-audience"
                        locale={isEn ? 'en' : 'zh'}
                        value={draft.audience}
                        options={[
                          {
                            value: 'coordinators',
                            label: isEn ? 'Coordinators only (default)' : '仅所有主控（默认）',
                          },
                          {
                            value: 'collaborators',
                            label: isEn ? 'All collaborating sessions' : '全部协作会话',
                          },
                        ]}
                        onChange={(next) =>
                          setDraft({
                            ...draft,
                            audience: next as GlobalMemoryAudience,
                          })
                        }
                      />
                    </div>
                  </div>
                  <label className="matter-dir-field">
                    <span>{isEn ? 'Title' : '标题'}</span>
                    <input
                      className="matter-dir-input"
                      data-testid="global-memory-input-title"
                      value={draft.title}
                      placeholder={isEn ? 'Concise rule title' : '简短规则标题'}
                      onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                    />
                  </label>
                  <label className="matter-dir-field">
                    <span>
                      {isEn ? '1-line Summary (optional)' : '一句话摘要（可选，用于下轮轻提示）'}
                    </span>
                    <input
                      className="matter-dir-input"
                      data-testid="global-memory-input-summary"
                      value={draft.summary}
                      placeholder={
                        isEn ? 'Auto-derived from first line if omitted' : '省略时自动截取正文首行'
                      }
                      onChange={(e) => setDraft({ ...draft, summary: e.target.value })}
                    />
                  </label>
                  <label className="matter-dir-field">
                    <span>{isEn ? 'Content (Markdown)' : '规则正文（Markdown）'}</span>
                    <textarea
                      className="matter-dir-textarea"
                      data-testid="global-memory-input-content"
                      rows={4}
                      value={draft.content}
                      placeholder={
                        isEn
                          ? 'Shared convention or constraint all coordinators must follow…'
                          : '写下所有主控需共同遵守的规范、背景或约束…'
                      }
                      onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                    />
                  </label>
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 8,
                      fontSize: 12.5,
                      color: 'var(--ink-secondary)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      data-testid="global-memory-input-notify-running"
                      checked={draft.notifyRunning}
                      onChange={(e) => setDraft({ ...draft, notifyRunning: e.target.checked })}
                    />
                    <span>
                      {isEn
                        ? 'Urgent: lightly notify currently running coordinators immediately (never wakes idle sessions)'
                        : '紧急变更：立即轻提示当前运行中的主控（不唤醒空闲会话）'}
                    </span>
                  </label>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button type="button" className="matter-dir-btn" onClick={() => setDraft(null)}>
                      {isEn ? 'Cancel' : '取消'}
                    </button>
                    <button
                      type="submit"
                      className="matter-dir-btn is-primary"
                      data-testid="global-memory-submit"
                      disabled={saveMutation.isPending}
                    >
                      {saveMutation.isPending
                        ? isEn
                          ? 'Saving…'
                          : '保存中…'
                        : isEn
                          ? 'Save Rule'
                          : '保存记忆'}
                    </button>
                  </div>
                </form>
              )}

              {query.isLoading ? (
                <p className="matter-dir-empty">{isEn ? 'Loading…' : '正在加载全局记忆…'}</p>
              ) : entries.length === 0 ? (
                <p className="matter-dir-empty" data-testid="matter-global-memory-empty">
                  {isEn
                    ? 'No workspace global shared memories yet.'
                    : '暂无全局公共记忆，点击上方「+ 新增记忆」即可跨事项统一沉淀。'}
                </p>
              ) : (
                <ul className="matter-dir-list" data-testid="matter-global-memory-list">
                  {entries.map((entry) => {
                    const expanded = expandedKey === entry.key;
                    return (
                      <li
                        key={entry.key}
                        className="matter-dir-card"
                        data-testid={`global-memory-card-${entry.key}`}
                      >
                        <div className="matter-dir-card-top">
                          <div className="matter-dir-card-title">
                            <strong>{entry.title}</strong>
                            <span className="matter-dir-pill">{entry.key}</span>
                            <span className="matter-dir-pill">
                              {entry.audience === 'collaborators'
                                ? isEn
                                  ? 'All collaborators'
                                  : '全部协作会话'
                                : isEn
                                  ? 'Coordinators'
                                  : '仅主控'}
                            </span>
                            <span className="matter-dir-pill">v{entry.revision}</span>
                          </div>
                        </div>
                        <p className="matter-dir-card-desc">
                          {expanded ? entry.content : entry.summary || entry.content}
                        </p>
                        <div className="matter-dir-card-actions">
                          {entry.content.length > (entry.summary?.length ?? 0) && (
                            <button
                              type="button"
                              className="matter-dir-btn"
                              onClick={() => setExpandedKey(expanded ? '' : entry.key)}
                            >
                              {expanded
                                ? isEn
                                  ? 'Collapse'
                                  : '收起全文'
                                : isEn
                                  ? 'Expand'
                                  : '查看全文'}
                            </button>
                          )}
                          {canWrite && (
                            <>
                              <button
                                type="button"
                                className="matter-dir-btn"
                                data-testid={`global-memory-edit-${entry.key}`}
                                onClick={() => openEdit(entry)}
                              >
                                {isEn ? 'Edit' : '编辑'}
                              </button>
                              {confirmDeleteKey === entry.key ? (
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    flexWrap: 'wrap',
                                    alignItems: 'center',
                                    gap: 6,
                                  }}
                                  data-testid={`global-memory-delete-confirm-row-${entry.key}`}
                                >
                                  <span style={{ fontSize: 12, color: 'var(--tone-danger)' }}>
                                    {isEn ? 'Retire this rule?' : '确认废止该记忆？'}
                                  </span>
                                  <button
                                    type="button"
                                    className="matter-dir-btn"
                                    data-testid={`global-memory-delete-cancel-${entry.key}`}
                                    disabled={deleteMutation.isPending}
                                    onClick={() => setConfirmDeleteKey('')}
                                  >
                                    {isEn ? 'Cancel' : '取消'}
                                  </button>
                                  <button
                                    type="button"
                                    className="matter-dir-btn is-danger"
                                    data-testid={`global-memory-delete-confirm-${entry.key}`}
                                    disabled={deleteMutation.isPending}
                                    onClick={() => deleteMutation.mutate(entry.key)}
                                  >
                                    {deleteMutation.isPending
                                      ? isEn
                                        ? 'Retiring…'
                                        : '废止中…'
                                      : isEn
                                        ? 'Confirm Retire'
                                        : '确认废止'}
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  className="matter-dir-btn is-danger"
                                  data-testid={`global-memory-delete-${entry.key}`}
                                  disabled={deleteMutation.isPending}
                                  onClick={() => {
                                    setBanner(null);
                                    setConfirmDeleteKey(entry.key);
                                  }}
                                >
                                  {isEn ? 'Retire' : '废止'}
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}

          {tab === 'sync' && (
            <>
              {query.isLoading ? (
                <p className="matter-dir-empty">{isEn ? 'Loading…' : '正在加载同步状态…'}</p>
              ) : syncStatuses.length === 0 ? (
                <p className="matter-dir-empty" data-testid="matter-global-memory-sync-empty">
                  {isEn ? 'No active matter coordinators yet.' : '当前没有活跃的事项主控。'}
                </p>
              ) : (
                <ul className="matter-dir-list" data-testid="matter-global-memory-sync-list">
                  {syncStatuses.map((item) => (
                    <li
                      key={item.sessionId}
                      className="matter-dir-card"
                      data-testid={`global-memory-sync-${item.sessionId}`}
                    >
                      <div className="matter-dir-card-top">
                        <div className="matter-dir-card-title">
                          <strong>{item.matterTitle}</strong>
                          <span className="matter-dir-pill">{item.sessionTitle}</span>
                          {item.running && (
                            <span className="matter-dir-pill">{isEn ? 'Running' : '运行中'}</span>
                          )}
                        </div>
                        <span
                          className={'matter-dir-pill' + (item.synced ? '' : ' is-off')}
                          data-testid={`global-memory-sync-badge-${item.sessionId}`}
                        >
                          {item.synced
                            ? isEn
                              ? `Synced (v${item.seenRevision})`
                              : `已同步 (v${item.seenRevision})`
                            : isEn
                              ? `Pending next turn (${item.pendingCount})`
                              : `待下轮同步 (${item.pendingCount} 条)`}
                        </span>
                      </div>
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
