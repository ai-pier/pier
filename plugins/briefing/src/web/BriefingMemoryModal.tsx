import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { BriefingAssistBar } from './BriefingAssistBar.tsx';
import { buildEditMemoryIntent, getMemoryAssistPresets } from './briefing-assist-presets.ts';
import {
  formatShortTime,
  pick,
  type BriefingAuditRecord,
  type BriefingMemoryEntry,
} from './types.ts';

export interface BriefingMemoryModalProps {
  open: boolean;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  memories: readonly BriefingMemoryEntry[];
  audits: readonly BriefingAuditRecord[];
  sessions: readonly Session[];
  boundSessionId?: string;
  stateSummary: string;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onClose(): void;
  onUpsertMemory(key: string, title: string, content: string): Promise<void>;
  onDeleteMemory(key: string): Promise<void>;
  onSelectSession(sessionId: string): void;
}

export function BriefingMemoryModal({
  open,
  locale,
  theme,
  memories,
  audits,
  sessions,
  boundSessionId,
  stateSummary,
  onAssist,
  onClose,
  onUpsertMemory,
  onDeleteMemory,
  onSelectSession,
}: BriefingMemoryModalProps) {
  const isEn = locale === 'en';
  const [tab, setTab] = useState<'memory' | 'audit'>('memory');
  const [manualOpen, setManualOpen] = useState(false);
  const [key, setKey] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [actionBusyKey, setActionBusyKey] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setManualOpen(false);
      setConfirmDeleteKey(null);
      setError(null);
    }
  }, [open]);

  const presets = useMemo(() => getMemoryAssistPresets(isEn), [isEn]);

  if (!open) return null;

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const cleanKey = key.trim().toLowerCase();
    if (!cleanKey || !title.trim() || !content.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await onUpsertMemory(cleanKey, title.trim(), content.trim());
      setKey('');
      setTitle('');
      setContent('');
      setManualOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleAskAgentEditMemory = async (mem: BriefingMemoryEntry) => {
    if (!onAssist) return;
    setActionBusyKey(mem.key);
    setError(null);
    try {
      const result = await onAssist({
        capability: 'briefing.inbox',
        pluginId: 'briefing',
        targetScope: 'hub-local',
        skillHint: 'pier-briefing',
        title: pick(isEn, `调整策略记忆：${mem.title}`, `Update policy: ${mem.title}`),
        intent: buildEditMemoryIntent(mem, isEn),
        stateSummary,
        delivery: 'draft',
      });
      if (result?.outcome === 'routed' || result?.outcome === 'opened-new-session') {
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusyKey(null);
    }
  };

  return (
    <div
      className="pier-briefing-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={pick(isEn, '策略记忆与已代办审计', 'Policy Memory & Auto-Handled Audit')}
      data-testid="briefing-memory-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="pier-briefing-modal">
        <header className="pier-briefing-modal-head">
          <h2>{pick(isEn, '策略记忆与审计', 'Policy Memory & Audits')}</h2>
          <button
            type="button"
            className="pier-briefing-btn is-ghost"
            onClick={onClose}
            aria-label={pick(isEn, '关闭', 'Close')}
          >
            ✕
          </button>
        </header>

        <div className="pier-briefing-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'memory'}
            className={`pier-briefing-tab${tab === 'memory' ? ' is-active' : ''}`}
            data-testid="briefing-memory-tab-memory"
            onClick={() => setTab('memory')}
          >
            {pick(isEn, `策略记忆 (${memories.length})`, `Policy Memory (${memories.length})`)}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'audit'}
            className={`pier-briefing-tab${tab === 'audit' ? ' is-active' : ''}`}
            data-testid="briefing-memory-tab-audit"
            onClick={() => setTab('audit')}
          >
            {pick(isEn, `已代办审计 (${audits.length})`, `Auto-Handled Audit (${audits.length})`)}
          </button>
        </div>

        <div className="pier-briefing-modal-body">
          {tab === 'memory' ? (
            <>
              <BriefingAssistBar
                testId="briefing-memory-assist-bar"
                locale={locale}
                theme={theme}
                variant="compact"
                title={pick(
                  isEn,
                  '告诉 Agent 你的分拣习惯，自动沉淀为策略记忆',
                  'Tell an agent your triage habits — saved automatically as policy memory',
                )}
                statusSummary={pick(
                  isEn,
                  `当前已有 ${memories.length} 条策略记忆；无需手填技术键名，直接用自然语言说明偏好即可。`,
                  `${memories.length} policy ${memories.length === 1 ? 'memory' : 'memories'} saved. Describe preferences in plain words — no technical keys required.`,
                )}
                stateSummary={stateSummary}
                presets={presets}
                sessions={sessions}
                boundSessionId={boundSessionId}
                placeholder={pick(
                  isEn,
                  '例：晚上 22 点后非紧急消息全部静音，涉及线上发布的必须留给我拍板…',
                  'e.g. Mute non-urgent messages after 22:00; always escalate production releases…',
                )}
                onAssist={onAssist}
                onAfterRouted={onClose}
              />

              {error && (
                <p className="pier-briefing-form-error" role="alert">
                  {error}
                </p>
              )}

              <section className="pier-briefing-section-block">
                <div className="pier-briefing-section-head">
                  <h3>
                    {pick(
                      isEn,
                      `已保存的策略记忆 (${memories.length})`,
                      `Saved Policy Memories (${memories.length})`,
                    )}
                  </h3>
                </div>

                <div className="pier-briefing-memory-list" data-testid="briefing-memory-list">
                  {memories.length === 0 ? (
                    <p className="pier-briefing-empty-hint">
                      {pick(
                        isEn,
                        '暂无自定义策略记忆。直接点上方快捷场景或说一句话，让 Agent 自动帮你归档保存。',
                        'No policy memories yet. Pick a preset or describe a habit above and let an agent save it for you.',
                      )}
                    </p>
                  ) : (
                    memories.map((mem) => (
                      <article
                        key={mem.key}
                        className="pier-briefing-memory-card"
                        data-testid={`briefing-memory-item-${mem.key}`}
                      >
                        <div className="pier-briefing-memory-head">
                          <div className="pier-briefing-rule-title-row">
                            <strong>{mem.title}</strong>
                            <code className="pier-briefing-key-pill">{mem.key}</code>
                          </div>
                        </div>
                        <p className="pier-briefing-rule-summary">{mem.content}</p>
                        <div className="pier-briefing-rule-footer">
                          <span className="pier-briefing-card-time">
                            {pick(isEn, '更新于 ', 'Updated ')}
                            {formatShortTime(mem.updatedAt, isEn)} ({mem.updatedBy})
                          </span>
                          <div className="pier-briefing-memory-actions">
                            {onAssist && (
                              <button
                                type="button"
                                className="pier-briefing-btn is-sm is-subtle"
                                data-testid={`briefing-memory-ask-agent-${mem.key}`}
                                disabled={actionBusyKey === mem.key}
                                onClick={() => void handleAskAgentEditMemory(mem)}
                              >
                                {pick(isEn, '让 Agent 修改', 'Edit via Agent')}
                              </button>
                            )}
                            <button
                              type="button"
                              className="pier-briefing-btn is-sm is-ghost"
                              onClick={() => {
                                setKey(mem.key);
                                setTitle(mem.title);
                                setContent(mem.content);
                                setManualOpen(true);
                              }}
                            >
                              {pick(isEn, '手动改', 'Manual')}
                            </button>
                            {confirmDeleteKey === mem.key ? (
                              <>
                                <button
                                  type="button"
                                  className="pier-briefing-btn is-sm is-danger"
                                  onClick={() => {
                                    setConfirmDeleteKey(null);
                                    void onDeleteMemory(mem.key);
                                  }}
                                >
                                  {pick(isEn, '确认删除', 'Confirm')}
                                </button>
                                <button
                                  type="button"
                                  className="pier-briefing-btn is-sm is-ghost"
                                  onClick={() => setConfirmDeleteKey(null)}
                                >
                                  {pick(isEn, '取消', 'Cancel')}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="pier-briefing-btn is-sm is-ghost"
                                onClick={() => setConfirmDeleteKey(mem.key)}
                              >
                                {pick(isEn, '删除', 'Delete')}
                              </button>
                            )}
                          </div>
                        </div>
                      </article>
                    ))
                  )}
                </div>
              </section>

              <div className="pier-briefing-collapsible">
                <button
                  type="button"
                  className="pier-briefing-collapse-trigger"
                  data-testid="briefing-memory-manual-toggle"
                  aria-expanded={manualOpen}
                  onClick={() => setManualOpen((v) => !v)}
                >
                  <span>
                    {pick(
                      isEn,
                      '高级：手动添加 / 编辑一条策略记忆',
                      'Advanced: Add / edit a policy memory manually',
                    )}
                  </span>
                  <span aria-hidden="true">{manualOpen ? '▴' : '▾'}</span>
                </button>

                {manualOpen && (
                  <form
                    className="pier-briefing-form pier-briefing-manual-panel"
                    data-testid="briefing-memory-manual-form"
                    onSubmit={handleSave}
                  >
                    <div className="pier-briefing-form-row">
                      <input
                        type="text"
                        className="pier-briefing-input"
                        data-testid="briefing-memory-key-input"
                        value={key}
                        onChange={(e) => setKey(e.target.value)}
                        placeholder={pick(
                          isEn,
                          '策略键（如 quiet-hours）',
                          'Key (e.g. quiet-hours)',
                        )}
                      />
                      <input
                        type="text"
                        className="pier-briefing-input"
                        data-testid="briefing-memory-title-input"
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        placeholder={pick(isEn, '策略标题', 'Policy title')}
                      />
                    </div>
                    <textarea
                      className="pier-briefing-textarea"
                      data-testid="briefing-memory-content-input"
                      rows={3}
                      value={content}
                      onChange={(e) => setContent(e.target.value)}
                      placeholder={pick(
                        isEn,
                        '例如：纯文档拼写修复可直接推进并记审计；涉及线上发布或删表必须留给我拍板；晚上 22 点后不推送通知。',
                        'e.g. Auto-advance docs typo fixes and log audit; always escalate production deploys; quiet hours after 22:00.',
                      )}
                    />
                    <div className="pier-inbox-form-actions">
                      <button
                        type="submit"
                        className="pier-briefing-btn is-primary"
                        data-testid="briefing-memory-save-btn"
                        disabled={saving || !key.trim() || !title.trim() || !content.trim()}
                      >
                        {saving
                          ? pick(isEn, '保存中…', 'Saving…')
                          : pick(isEn, '保存策略记忆', 'Save Memory')}
                      </button>
                      <button
                        type="button"
                        className="pier-briefing-btn is-ghost"
                        onClick={() => setManualOpen(false)}
                      >
                        {pick(isEn, '收起', 'Collapse')}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </>
          ) : (
            <div className="pier-briefing-audit-list">
              {audits.length === 0 ? (
                <p className="pier-briefing-empty-hint">
                  {pick(
                    isEn,
                    '暂无自动代办记录。按默认保守策略，分拣会话仅整理待办，除非你明确授权自动推进。',
                    'No auto-handled audit records yet.',
                  )}
                </p>
              ) : (
                audits.map((audit) => (
                  <div key={audit.id} className="pier-briefing-memory-card">
                    <div className="pier-briefing-memory-head">
                      <strong>{audit.action}</strong>
                      <span className="pier-briefing-card-time">
                        {formatShortTime(audit.createdAt, isEn)}
                      </span>
                    </div>
                    <p className="pier-briefing-rule-summary">{audit.summary}</p>
                    {audit.sessionId && (
                      <button
                        type="button"
                        className="pier-briefing-link-chip"
                        onClick={() => {
                          onClose();
                          onSelectSession(audit.sessionId!);
                        }}
                      >
                        {pick(isEn, '查看原会话：', 'Open session: ')}
                        {audit.sessionTitle || audit.sessionId}
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
