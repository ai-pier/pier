import { useState, type FormEvent } from 'react';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { buildEditMemoryIntent } from './briefing-assist-presets.ts';
import { BriefingMenu } from './BriefingMenu.tsx';
import {
  formatShortTime,
  pick,
  type BriefingAuditRecord,
  type BriefingMemoryEntry,
} from './types.ts';

export interface ConfigPrefsSectionProps {
  isEn: boolean;
  memories: readonly BriefingMemoryEntry[];
  audits: readonly BriefingAuditRecord[];
  stateSummary: string;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onAfterRouted(): void;
  onUpsertMemory(key: string, title: string, content: string): Promise<void>;
  onDeleteMemory(key: string): Promise<void>;
  onSelectSession(sessionId: string): void;
}

function deriveMemoryKey(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (slug.length >= 2) return slug;
  return `pref-${Date.now().toString(36).slice(-6)}`;
}

export function ConfigPrefsSection({
  isEn,
  memories,
  audits,
  stateSummary,
  onAssist,
  onAfterRouted,
  onUpsertMemory,
  onDeleteMemory,
  onSelectSession,
}: ConfigPrefsSectionProps) {
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [auditsOpen, setAuditsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resetForm = () => {
    setEditingKey(null);
    setTitle('');
    setContent('');
    setManualOpen(false);
    setError(null);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    const cleanContent = content.trim();
    if (!cleanTitle || !cleanContent) return;
    setSaving(true);
    setError(null);
    try {
      const targetKey = editingKey ?? deriveMemoryKey(cleanTitle);
      await onUpsertMemory(targetKey, cleanTitle, cleanContent);
      resetForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (mem: BriefingMemoryEntry) => {
    setOpenMenuKey(null);
    setBusyKey(mem.key);
    setError(null);
    try {
      await onDeleteMemory(mem.key);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleAskAgentEdit = async (mem: BriefingMemoryEntry) => {
    if (!onAssist) return;
    setOpenMenuKey(null);
    setBusyKey(mem.key);
    setError(null);
    try {
      const result = await onAssist({
        capability: 'briefing.inbox',
        pluginId: 'briefing',
        targetScope: 'hub-local',
        skillHint: 'pier-briefing',
        title: pick(isEn, `调整偏好：${mem.title}`, `Update preference: ${mem.title}`),
        intent: buildEditMemoryIntent(mem, isEn),
        stateSummary,
        delivery: 'draft',
      });
      if (result?.outcome === 'routed' || result?.outcome === 'opened-new-session') {
        onAfterRouted();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="pier-drawer-section">
      {error && (
        <p className="pier-briefing-form-error" role="alert">
          {error}
        </p>
      )}

      <div className="pier-drawer-list" data-testid="briefing-memory-list">
        {memories.length === 0 ? (
          <p className="pier-drawer-empty">
            {pick(
              isEn,
              '暂无保存的偏好习惯。在上方直接用大白话告诉 Agent，会自动整理保存。',
              'No preferences yet. Describe your triage habits above and the agent will save them.',
            )}
          </p>
        ) : (
          memories.map((mem) => (
            <div
              key={mem.key}
              className="pier-drawer-row"
              data-testid={`briefing-memory-item-${mem.key}`}
            >
              <div className="pier-drawer-row-copy">
                <div className="pier-drawer-row-title">{mem.title}</div>
                <div className="pier-drawer-row-desc is-multiline">{mem.content}</div>
              </div>

              <div className="pier-drawer-row-controls">
                <div className="pier-briefing-menu-anchor">
                  <button
                    type="button"
                    className="pier-inbox-more-btn"
                    data-testid={`briefing-memory-more-${mem.key}`}
                    aria-label={pick(isEn, '偏好操作', 'Preference actions')}
                    aria-expanded={openMenuKey === mem.key}
                    aria-haspopup="menu"
                    disabled={busyKey === mem.key}
                    onClick={() => setOpenMenuKey((cur) => (cur === mem.key ? null : mem.key))}
                  >
                    ···
                  </button>

                  <BriefingMenu
                    open={openMenuKey === mem.key}
                    onClose={() => setOpenMenuKey(null)}
                    align="right"
                    testId={`briefing-memory-menu-${mem.key}`}
                  >
                    {onAssist && (
                      <button
                        type="button"
                        role="menuitem"
                        className="pier-briefing-popover-item"
                        data-testid={`briefing-memory-ask-agent-${mem.key}`}
                        onClick={() => void handleAskAgentEdit(mem)}
                      >
                        <span>{pick(isEn, '让 Agent 修改', 'Edit with Agent')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className="pier-briefing-popover-item"
                      data-testid={`briefing-memory-edit-${mem.key}`}
                      onClick={() => {
                        setOpenMenuKey(null);
                        setEditingKey(mem.key);
                        setTitle(mem.title);
                        setContent(mem.content);
                        setManualOpen(true);
                      }}
                    >
                      <span>{pick(isEn, '手动编辑', 'Edit Manually')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="pier-briefing-popover-item is-danger"
                      data-testid={`briefing-memory-delete-${mem.key}`}
                      onClick={() => void handleDelete(mem)}
                    >
                      <span>{pick(isEn, '删除', 'Delete')}</span>
                    </button>
                  </BriefingMenu>
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="pier-drawer-manual-wrap">
        <button
          type="button"
          className="pier-drawer-manual-link"
          data-testid="briefing-memory-manual-toggle"
          aria-expanded={manualOpen}
          onClick={() => {
            if (manualOpen) resetForm();
            else {
              setEditingKey(null);
              setTitle('');
              setContent('');
              setManualOpen(true);
            }
          }}
        >
          {manualOpen
            ? pick(isEn, '收起手动表单', 'Hide manual form')
            : pick(isEn, '+ 手动添加偏好', '+ Add preference manually')}
        </button>

        {manualOpen && (
          <form
            className="pier-briefing-form pier-drawer-manual-body"
            data-testid="briefing-memory-manual-form"
            onSubmit={handleSave}
          >
            <input
              type="text"
              className="pier-briefing-input"
              data-testid="briefing-memory-title-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={pick(isEn, '偏好标题（如 夜间免打扰）', 'Title (e.g. Quiet hours)')}
            />
            <textarea
              className="pier-briefing-textarea"
              data-testid="briefing-memory-content-input"
              rows={3}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder={pick(
                isEn,
                '用自然语言描述习惯，如：晚上 22 点后非紧急消息全部过滤，涉及发版留给我拍板。',
                'Describe your preference in plain language, e.g. Mute non-urgent messages after 22:00.',
              )}
            />
            <div className="pier-inbox-form-actions">
              <button
                type="submit"
                className="pier-briefing-btn is-sm is-primary"
                data-testid="briefing-memory-save-btn"
                disabled={saving || !title.trim() || !content.trim()}
              >
                {saving ? pick(isEn, '保存中…', 'Saving…') : pick(isEn, '保存偏好', 'Save')}
              </button>
              <button
                type="button"
                className="pier-briefing-btn is-sm is-ghost"
                onClick={resetForm}
              >
                {pick(isEn, '取消', 'Cancel')}
              </button>
            </div>
          </form>
        )}
      </div>

      {audits.length > 0 && (
        <div className="pier-drawer-audit-collapse">
          <button
            type="button"
            className="pier-drawer-manual-link is-muted"
            data-testid="briefing-audits-toggle"
            aria-expanded={auditsOpen}
            onClick={() => setAuditsOpen((v) => !v)}
          >
            <span>
              {pick(
                isEn,
                `查看总控已代办审计 (${audits.length})`,
                `Auto-handled audit log (${audits.length})`,
              )}
            </span>
            <span aria-hidden="true">{auditsOpen ? '▴' : '▾'}</span>
          </button>

          {auditsOpen && (
            <div className="pier-drawer-list is-compact" data-testid="briefing-audit-list">
              {audits.map((audit) => (
                <div key={audit.id} className="pier-drawer-row">
                  <div className="pier-drawer-row-copy">
                    <div className="pier-drawer-audit-head">
                      <span className="pier-drawer-row-title">{audit.action}</span>
                      <span className="pier-inbox-row-time">
                        {formatShortTime(audit.createdAt, isEn)}
                      </span>
                    </div>
                    <div className="pier-drawer-row-desc is-multiline">{audit.summary}</div>
                    {audit.sessionId && (
                      <button
                        type="button"
                        className="pier-inbox-source-link"
                        onClick={() => {
                          onAfterRouted();
                          onSelectSession(audit.sessionId!);
                        }}
                      >
                        {audit.sessionTitle || audit.sessionId}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
