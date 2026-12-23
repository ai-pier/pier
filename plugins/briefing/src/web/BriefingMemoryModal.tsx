import { useState, type FormEvent } from 'react';
import {
  formatShortTime,
  pick,
  type BriefingAuditRecord,
  type BriefingMemoryEntry,
} from './types.ts';

export interface BriefingMemoryModalProps {
  open: boolean;
  isEn: boolean;
  memories: readonly BriefingMemoryEntry[];
  audits: readonly BriefingAuditRecord[];
  onClose(): void;
  onUpsertMemory(key: string, title: string, content: string): Promise<void>;
  onDeleteMemory(key: string): Promise<void>;
  onSelectSession(sessionId: string): void;
}

export function BriefingMemoryModal({
  open,
  isEn,
  memories,
  audits,
  onClose,
  onUpsertMemory,
  onDeleteMemory,
  onSelectSession,
}: BriefingMemoryModalProps) {
  const [tab, setTab] = useState<'memory' | 'audit'>('memory');
  const [key, setKey] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="pier-briefing-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={pick(isEn, '总览总控记忆与已代办审计', 'Overview Coordinator Memory & Audit')}
      data-testid="briefing-memory-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="pier-briefing-modal">
        <header className="pier-briefing-modal-head">
          <h2>{pick(isEn, '总览总控记忆与审计', 'Overview Coordinator Memory & Audits')}</h2>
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
            onClick={() => setTab('memory')}
          >
            {pick(isEn, `策略记忆 (${memories.length})`, `Policy Memory (${memories.length})`)}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'audit'}
            className={`pier-briefing-tab${tab === 'audit' ? ' is-active' : ''}`}
            onClick={() => setTab('audit')}
          >
            {pick(isEn, `总控已代办 (${audits.length})`, `Auto-Handled Audit (${audits.length})`)}
          </button>
        </div>

        <div className="pier-briefing-modal-body">
          {tab === 'memory' ? (
            <>
              <form className="pier-briefing-form" onSubmit={handleSave}>
                <div className="pier-briefing-form-row">
                  <input
                    type="text"
                    className="pier-briefing-input"
                    data-testid="briefing-memory-key-input"
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                    placeholder={pick(isEn, '策略键（如 quiet-hours）', 'Key (e.g. quiet-hours)')}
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
                {error && <p className="pier-briefing-form-error">{error}</p>}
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
              </form>

              <div className="pier-briefing-memory-list">
                {memories.length === 0 ? (
                  <p className="pier-briefing-empty-hint">
                    {pick(
                      isEn,
                      '暂无自定义策略记忆。你可以在此添加，或直接通过顶部总控对话约定你的协作习惯。',
                      'No policy memories yet. Add one here or teach your coordinator via chat.',
                    )}
                  </p>
                ) : (
                  memories.map((mem) => (
                    <div
                      key={mem.key}
                      className="pier-briefing-memory-card"
                      data-testid={`briefing-memory-item-${mem.key}`}
                    >
                      <div className="pier-briefing-memory-head">
                        <div>
                          <code>{mem.key}</code> <strong>{mem.title}</strong>
                        </div>
                        <div className="pier-briefing-memory-actions">
                          <button
                            type="button"
                            className="pier-briefing-btn is-ghost"
                            onClick={() => {
                              setKey(mem.key);
                              setTitle(mem.title);
                              setContent(mem.content);
                            }}
                          >
                            {pick(isEn, '编辑', 'Edit')}
                          </button>
                          {confirmDeleteKey === mem.key ? (
                            <>
                              <button
                                type="button"
                                className="pier-briefing-btn is-danger"
                                onClick={() => {
                                  setConfirmDeleteKey(null);
                                  void onDeleteMemory(mem.key);
                                }}
                              >
                                {pick(isEn, '确认删除', 'Confirm')}
                              </button>
                              <button
                                type="button"
                                className="pier-briefing-btn is-ghost"
                                onClick={() => setConfirmDeleteKey(null)}
                              >
                                {pick(isEn, '取消', 'Cancel')}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="pier-briefing-btn is-ghost"
                              onClick={() => setConfirmDeleteKey(mem.key)}
                            >
                              {pick(isEn, '删除', 'Delete')}
                            </button>
                          )}
                        </div>
                      </div>
                      <p>{mem.content}</p>
                      <span className="pier-briefing-card-time">
                        {pick(isEn, '更新于 ', 'Updated ')}
                        {formatShortTime(mem.updatedAt, isEn)} ({mem.updatedBy})
                      </span>
                    </div>
                  ))
                )}
              </div>
            </>
          ) : (
            <div className="pier-briefing-audit-list">
              {audits.length === 0 ? (
                <p className="pier-briefing-empty-hint">
                  {pick(
                    isEn,
                    '暂无总控自动代办记录。按默认保守策略，总控仅整理待办，除非你明确授权自动推进。',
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
                    <p>{audit.summary}</p>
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
