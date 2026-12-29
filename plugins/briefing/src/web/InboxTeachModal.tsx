import { useState, type FormEvent } from 'react';
import { pick, type BriefingItem, type InboxFilterRuleCreateInput } from './types.ts';

export interface InboxTeachModalProps {
  item: BriefingItem | null;
  isEn: boolean;
  onClose(): void;
  onSaveMemory(
    key: string,
    title: string,
    content: string,
    options?: { createOnly?: boolean },
  ): Promise<void>;
  onCreateRule(input: InboxFilterRuleCreateInput): Promise<void>;
}

export function InboxTeachModal({
  item,
  isEn,
  onClose,
  onSaveMemory,
  onCreateRule,
}: InboxTeachModalProps) {
  const [mode, setMode] = useState<'memory' | 'keyword_rule'>('memory');
  const [direction, setDirection] = useState<'filter' | 'always_notify'>('filter');
  const [keyword, setKeyword] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!item) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      if (mode === 'memory') {
        const key = `pref-${Date.now().toString(36).slice(-6)}`;
        const title =
          direction === 'filter'
            ? pick(
                isEn,
                `过滤「${item.sessionTitle}」类消息`,
                `Filter similar to ${item.sessionTitle}`,
              )
            : pick(
                isEn,
                `重点提醒「${item.sessionTitle}」`,
                `Always notify for ${item.sessionTitle}`,
              );
        const content =
          note.trim() ||
          (direction === 'filter'
            ? `类似来自「${item.sessionTitle}」的「${item.title}」这类消息请直接归入 filtered，无需打扰。`
            : `类似来自「${item.sessionTitle}」的「${item.title}」这类消息必须归入 action_needed 提醒我处理。`);
        await onSaveMemory(key, title.slice(0, 120), content.slice(0, 4000), { createOnly: true });
      } else {
        const kw = keyword.trim();
        if (!kw) {
          setError(pick(isEn, '请输入关键词。', 'Please enter a keyword.'));
          setSaving(false);
          return;
        }
        await onCreateRule({
          name:
            direction === 'filter'
              ? pick(isEn, `关键词过滤：${kw}`, `Filter keyword: ${kw}`)
              : pick(isEn, `关键词直通：${kw}`, `Direct keyword: ${kw}`),
          priority: 20,
          sourceMode: 'leads',
          matchKeywords: [kw],
          action: direction === 'filter' ? 'filter_out' : 'inbox_direct',
        });
      }
      setKeyword('');
      setNote('');
      onClose();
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
      data-testid="briefing-teach-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="pier-briefing-modal">
        <header className="pier-briefing-modal-head">
          <h2>{pick(isEn, '教总控记住这条偏好', 'Teach Coordinator Preference')}</h2>
          <button
            type="button"
            className="pier-briefing-btn is-ghost"
            onClick={onClose}
            aria-label={pick(isEn, '关闭', 'Close')}
          >
            ✕
          </button>
        </header>

        <div className="pier-briefing-modal-body">
          <form className="pier-briefing-form" onSubmit={handleSubmit}>
            <div className="pier-inbox-seg-row">
              <button
                type="button"
                className={`pier-briefing-btn is-sm${direction === 'filter' ? ' is-active-mode' : ''}`}
                onClick={() => setDirection('filter')}
              >
                {pick(isEn, '以后类似消息直接过滤', 'Filter similar in future')}
              </button>
              <button
                type="button"
                className={`pier-briefing-btn is-sm${direction === 'always_notify' ? ' is-active-mode' : ''}`}
                onClick={() => setDirection('always_notify')}
              >
                {pick(isEn, '以后必须提醒我处理', 'Always notify me')}
              </button>
            </div>

            <div className="pier-inbox-seg-row">
              <button
                type="button"
                className={`pier-briefing-btn is-sm${mode === 'memory' ? ' is-active-mode' : ''}`}
                onClick={() => setMode('memory')}
              >
                {pick(isEn, '存为总控策略记忆', 'Save as Policy Memory')}
              </button>
              <button
                type="button"
                className={`pier-briefing-btn is-sm${mode === 'keyword_rule' ? ' is-active-mode' : ''}`}
                onClick={() => setMode('keyword_rule')}
              >
                {pick(isEn, '建零 Token 关键词规则', 'Create Keyword Rule')}
              </button>
            </div>

            {mode === 'memory' ? (
              <textarea
                className="pier-briefing-textarea"
                data-testid="briefing-teach-note-input"
                rows={3}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={pick(
                  isEn,
                  `补充说明（留空将自动基于「${item.title}」生成策略记忆）`,
                  `Optional note (defaults to rule based on "${item.title}")`,
                )}
              />
            ) : (
              <input
                type="text"
                className="pier-briefing-input"
                data-testid="briefing-teach-keyword-input"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder={pick(
                  isEn,
                  '输入触发关键词（大小写不敏感）',
                  'Enter trigger keyword (case-insensitive)',
                )}
              />
            )}

            {error && <p className="pier-briefing-form-error">{error}</p>}

            <div className="pier-inbox-form-actions">
              <button
                type="submit"
                className="pier-briefing-btn is-primary"
                data-testid="briefing-teach-save-btn"
                disabled={saving}
              >
                {saving
                  ? pick(isEn, '保存中…', 'Saving…')
                  : pick(isEn, '确认教给总控', 'Save Preference')}
              </button>
              <button type="button" className="pier-briefing-btn is-ghost" onClick={onClose}>
                {pick(isEn, '取消', 'Cancel')}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
