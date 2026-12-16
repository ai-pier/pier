import { useEffect, useRef, useState } from 'react';
import {
  findReplyModel,
  type ParsedSessionMention,
  type PermissionMode,
  type ReplyModels,
  type ReplySettings,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import {
  formatFileSize,
  formatRuntimeLabel,
  shortPath,
  type PierLocale,
} from '../primitives/shared.ts';
import {
  formatEffortLabel,
  formatPermissionLabel,
  isElevatedPermissionMode,
  requiresPermissionConfirmation,
  type ComposerImageItem,
} from './headless.ts';

export function PermissionGuardBanner({
  pendingMode,
  locale = 'zh',
  onConfirm,
  onCancel,
}: {
  pendingMode: PermissionMode;
  locale?: PierLocale;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const isEn = locale === 'en';
  return (
    <div
      className="pier-perm-guard"
      role="alertdialog"
      aria-label={isEn ? 'Confirm elevated permission mode' : '确认切换高权限模式'}
      data-testid="pier-permission-guard"
    >
      <div className="pier-perm-guard-copy">
        <strong>
          {isEn
            ? `Enable elevated mode "${formatPermissionLabel(pendingMode, pendingMode.id, locale)}"?`
            : `确认切换为高权限模式「${formatPermissionLabel(pendingMode, pendingMode.id, locale)}」？`}
        </strong>
        <p>
          {isEn
            ? 'This mode allows the agent to run commands and modify files without asking for per-action approval.'
            : pendingMode.description || '该模式允许 Agent 直接执行操作，无需逐项审批确认。'}
        </p>
      </div>
      <div className="pier-perm-guard-actions">
        <button
          type="button"
          className="pier-btn"
          data-testid="pier-permission-guard-cancel"
          onClick={onCancel}
        >
          {isEn ? 'Cancel' : '取消'}
        </button>
        <button
          type="button"
          className="pier-btn is-danger"
          data-testid="pier-permission-guard-confirm"
          onClick={onConfirm}
        >
          {isEn ? 'Confirm switch' : '确认启用'}
        </button>
      </div>
    </div>
  );
}

export function ComposerMentionChips({
  mentions,
  locale = 'zh',
  disabled = false,
  onOpenMention,
  onRemove,
}: {
  mentions: readonly SessionMention[];
  locale?: PierLocale;
  disabled?: boolean;
  onOpenMention?: (mention: ParsedSessionMention) => void;
  onRemove: (sessionId: string) => void;
}) {
  if (!mentions.length) return null;
  const isEn = locale === 'en';
  return (
    <div
      className="pier-composer-chips"
      role="list"
      aria-label={isEn ? 'Mentioned sessions' : '已引用会话'}
      data-testid="pier-embed-mention-chips"
    >
      {mentions.map((item) => {
        const title = item.title || item.sessionId;
        const parsed: ParsedSessionMention = {
          sessionId: item.sessionId,
          title,
          ...(item.agent && { agent: item.agent }),
          ...(item.deviceName && { deviceName: item.deviceName }),
          ...(item.cwd && { cwd: item.cwd }),
        };
        return (
          <span
            key={item.sessionId}
            role="listitem"
            className="pier-mention-chip"
            data-session-id={item.sessionId}
          >
            {onOpenMention ? (
              <button
                type="button"
                className="pier-mention-chip-btn"
                title={isEn ? `Open @${title}` : `查看 @${title}`}
                onClick={() => onOpenMention(parsed)}
              >
                <span className="pier-mention-chip-at">@</span>
                <span className="pier-mention-chip-title">{title}</span>
              </button>
            ) : (
              <span className="pier-mention-chip-btn">
                <span className="pier-mention-chip-at">@</span>
                <span className="pier-mention-chip-title">{title}</span>
              </span>
            )}
            <button
              type="button"
              className="pier-mention-chip-rm"
              disabled={disabled}
              aria-label={isEn ? `Remove @${title}` : `移除引用 ${title}`}
              onClick={() => onRemove(item.sessionId)}
            >
              ×
            </button>
          </span>
        );
      })}
    </div>
  );
}

export function ComposerImageStrip({
  images,
  locale = 'zh',
  disabled = false,
  onRemove,
}: {
  images: readonly ComposerImageItem[];
  locale?: PierLocale;
  disabled?: boolean;
  onRemove: (id: string) => void;
}) {
  if (!images.length) return null;
  const isEn = locale === 'en';
  return (
    <div
      className="pier-composer-images"
      role="list"
      aria-label={isEn ? 'Attached images' : '已添加图片'}
      data-testid="pier-embed-image-strip"
    >
      {images.map((img) => (
        <div key={img.id} role="listitem" className="pier-image-thumb">
          <img src={img.previewUrl} alt={img.name} />
          <div className="pier-image-thumb-meta">
            <span className="pier-image-thumb-name" title={img.name}>
              {img.name}
            </span>
            <small>{formatFileSize(img.size)}</small>
          </div>
          <button
            type="button"
            className="pier-image-thumb-rm"
            disabled={disabled}
            aria-label={isEn ? `Remove ${img.name}` : `移除 ${img.name}`}
            onClick={() => onRemove(img.id)}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

export function ComposerMentionPopover({
  open,
  candidates,
  selectedIds,
  highlightedIndex,
  loading,
  query,
  locale = 'zh',
  onHighlight,
  onPick,
  onClose,
}: {
  open: boolean;
  candidates: readonly Session[];
  selectedIds: ReadonlySet<string>;
  highlightedIndex: number;
  loading: boolean;
  query: string;
  locale?: PierLocale;
  onHighlight: (index: number) => void;
  onPick: (session: Session) => void;
  onClose: () => void;
}) {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isEn = locale === 'en';
  const clamped = candidates.length
    ? Math.max(0, Math.min(highlightedIndex, candidates.length - 1))
    : 0;

  useEffect(() => {
    if (!open) return;
    itemRefs.current[clamped]?.scrollIntoView({ block: 'nearest' });
  }, [open, clamped]);

  if (!open) return null;

  return (
    <div
      className="pier-mention-popover"
      role="listbox"
      aria-label={isEn ? 'Mention session' : '引用同工作区会话'}
      data-testid="pier-embed-mention-popover"
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="pier-mention-popover-head">
        <span>{isEn ? 'Mention Session (@)' : '提及会话（@）'}</span>
        <button
          type="button"
          className="pier-icon-btn"
          aria-label={isEn ? 'Close' : '关闭'}
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className="pier-mention-popover-list">
        {loading && candidates.length === 0 ? (
          <div className="pier-empty-note">{isEn ? 'Loading sessions…' : '正在读取会话列表…'}</div>
        ) : candidates.length === 0 ? (
          <div className="pier-empty-note">
            {query
              ? isEn
                ? `No sessions matching "${query}"`
                : `未找到匹配「${query}」的会话`
              : isEn
                ? 'No other sessions available'
                : '暂无可引用的其他会话'}
          </div>
        ) : (
          candidates.map((session, idx) => {
            const selected = selectedIds.has(session.id);
            const active = idx === clamped;
            return (
              <button
                key={session.id}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={selected}
                data-testid="pier-embed-mention-option"
                data-session-id={session.id}
                className={
                  'pier-mention-option' +
                  (active ? ' is-highlighted' : '') +
                  (selected ? ' is-selected' : '')
                }
                onMouseEnter={() => onHighlight(idx)}
                onClick={() => onPick(session)}
              >
                <span className="pier-mention-option-top">
                  <strong>{session.title || session.id}</strong>
                  <span className="pier-pill">
                    {formatRuntimeLabel(session.agent, session.agentLabel)}
                  </span>
                </span>
                <span className="pier-mention-option-meta">
                  <span>{session.device?.name || (isEn ? 'Local' : '本机')}</span>
                  {session.cwd && <span>{shortPath(session.cwd)}</span>}
                  {selected && <span>{isEn ? 'Selected' : '已选'}</span>}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export function ComposerReplyControlsTrigger({
  catalog,
  permissionModes,
  currentSettings,
  value,
  open,
  disabled = false,
  locale = 'zh',
  onToggle,
}: {
  catalog?: ReplyModels;
  permissionModes: readonly PermissionMode[];
  currentSettings?: ReplySettings;
  value: ReplySettings;
  open: boolean;
  disabled?: boolean;
  locale?: PierLocale;
  onToggle: () => void;
}) {
  const isEn = locale === 'en';
  const models = catalog?.models ?? [];
  const nativeModelId = currentSettings?.model ?? catalog?.current?.model;
  const nativeEffort = currentSettings?.effort ?? catalog?.current?.effort;
  const activeModelId = value.model ?? nativeModelId;
  const activeModel = findReplyModel(models, activeModelId);
  const activeEffort =
    value.effort ?? (value.model ? activeModel?.defaultEffort : nativeEffort) ?? undefined;

  const defaultPermission = permissionModes.find((m) => m.isDefault);
  const effectivePermissionId =
    value.permissionMode ?? currentSettings?.permissionMode ?? defaultPermission?.id;
  const effectivePermission = permissionModes.find((m) => m.id === effectivePermissionId);
  const elevated = isElevatedPermissionMode(effectivePermission, effectivePermissionId);

  const summaryModel =
    activeModel?.name ??
    (activeModelId === 'default' ? (isEn ? 'Default model' : '默认模型') : activeModelId) ??
    (isEn ? 'Default model' : '默认模型');
  const summaryEffort = activeEffort ? formatEffortLabel(activeEffort, locale) : undefined;
  const summaryPermission = permissionModes.length
    ? formatPermissionLabel(effectivePermission, effectivePermissionId, locale)
    : undefined;

  return (
    <button
      type="button"
      className={'pier-ctrl-trigger' + (open ? ' is-open' : '') + (elevated ? ' is-elevated' : '')}
      disabled={disabled}
      aria-expanded={open}
      data-testid="pier-embed-controls-toggle"
      onClick={onToggle}
    >
      <span className="pier-ctrl-seg">{summaryModel}</span>
      {summaryEffort && (
        <>
          <span className="pier-ctrl-sep" aria-hidden="true">
            ·
          </span>
          <span className="pier-ctrl-seg">{summaryEffort}</span>
        </>
      )}
      {summaryPermission && (
        <>
          <span className="pier-ctrl-sep" aria-hidden="true">
            ·
          </span>
          <span className={'pier-ctrl-seg' + (elevated ? ' is-elevated-text' : '')}>
            {summaryPermission}
          </span>
        </>
      )}
      <span className="pier-ctrl-caret" aria-hidden="true">
        {open ? '▴' : '▾'}
      </span>
    </button>
  );
}

export function ComposerReplyControlsDrawer({
  catalog,
  permissionModes,
  currentSettings,
  value,
  configurable = true,
  loading = false,
  disabled = false,
  locale = 'zh',
  onChange,
  onClose,
}: {
  catalog?: ReplyModels;
  permissionModes: readonly PermissionMode[];
  currentSettings?: ReplySettings;
  value: ReplySettings;
  configurable?: boolean;
  loading?: boolean;
  disabled?: boolean;
  locale?: PierLocale;
  onChange: (next: ReplySettings) => void;
  onClose: () => void;
}) {
  const isEn = locale === 'en';
  const [pendingMode, setPendingMode] = useState<PermissionMode | null>(null);

  const models = catalog?.models ?? [];
  const canSelectModel = configurable && catalog?.controls?.model !== false && models.length > 0;
  const canSelectEffort = configurable && catalog?.controls?.effort !== false;

  const nativeModelId = currentSettings?.model ?? catalog?.current?.model;
  const activeModelId = value.model ?? nativeModelId;
  const activeModel = findReplyModel(models, activeModelId);

  const defaultPermission = permissionModes.find((m) => m.isDefault);
  const effectivePermissionId =
    value.permissionMode ?? currentSettings?.permissionMode ?? defaultPermission?.id;

  const hasOverrides = Boolean(value.model || value.effort || value.permissionMode);

  const handlePermissionSelect = (nextId: string) => {
    if (!nextId) {
      setPendingMode(null);
      onChange({ ...value, permissionMode: undefined });
      return;
    }
    const target = permissionModes.find((m) => m.id === nextId);
    if (requiresPermissionConfirmation(target, effectivePermissionId)) {
      setPendingMode(target ?? null);
      return;
    }
    setPendingMode(null);
    onChange({ ...value, permissionMode: nextId });
  };

  return (
    <div
      className="pier-reply-ctrl-panel"
      role="region"
      aria-label={isEn ? 'Reply controls' : '回复参数配置'}
      data-testid="pier-embed-controls-panel"
    >
      <div className="pier-reply-ctrl-head">
        <strong>{isEn ? 'Reply Controls' : '模型与权限配置'}</strong>
        <div className="pier-reply-ctrl-head-actions">
          {hasOverrides && (
            <button
              type="button"
              className="pier-link-btn"
              onClick={() => {
                setPendingMode(null);
                onChange({});
              }}
            >
              {isEn ? 'Reset' : '恢复默认'}
            </button>
          )}
          <button
            type="button"
            className="pier-link-btn"
            onClick={() => {
              setPendingMode(null);
              onClose();
            }}
          >
            {isEn ? 'Done' : '收起'}
          </button>
        </div>
      </div>

      {loading ? (
        <div className="pier-empty-note">{isEn ? 'Loading options…' : '正在读取可用配置…'}</div>
      ) : (
        <div className="pier-reply-ctrl-grid">
          {configurable && (
            <label className="pier-field">
              <span>{isEn ? 'Model' : '模型'}</span>
              {canSelectModel ? (
                <select
                  aria-label={isEn ? 'Model' : '选择模型'}
                  data-testid="pier-embed-model-select"
                  value={value.model ?? ''}
                  disabled={disabled}
                  onChange={(e) => {
                    const nextModel = e.target.value || undefined;
                    onChange({
                      ...value,
                      model: nextModel,
                      effort: undefined,
                    });
                  }}
                >
                  <option value="">
                    {nativeModelId
                      ? isEn
                        ? `Session default (${findReplyModel(models, nativeModelId)?.name ?? nativeModelId})`
                        : `沿用会话默认（${findReplyModel(models, nativeModelId)?.name ?? nativeModelId}）`
                      : isEn
                        ? 'Session default'
                        : '沿用会话默认'}
                  </option>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="pier-field-static">
                  {isEn ? 'Managed by native runtime' : '由原生客户端管理'}
                </span>
              )}
            </label>
          )}

          {canSelectEffort && activeModel && activeModel.efforts.length > 0 && (
            <label className="pier-field">
              <span>{isEn ? 'Reasoning Effort' : '思考深度'}</span>
              <select
                aria-label={isEn ? 'Reasoning effort' : '思考深度'}
                data-testid="pier-embed-effort-select"
                value={value.effort ?? ''}
                disabled={disabled}
                onChange={(e) =>
                  onChange({
                    ...value,
                    effort: e.target.value || undefined,
                  })
                }
              >
                <option value="">
                  {activeModel.defaultEffort
                    ? isEn
                      ? `Default (${formatEffortLabel(activeModel.defaultEffort, locale)})`
                      : `默认（${formatEffortLabel(activeModel.defaultEffort, locale)}）`
                    : isEn
                      ? 'Default'
                      : '默认'}
                </option>
                {activeModel.efforts.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {formatEffortLabel(opt.id, locale)}
                  </option>
                ))}
              </select>
            </label>
          )}

          {permissionModes.length > 0 && (
            <label className="pier-field">
              <span>{isEn ? 'Permission Mode' : '权限模式'}</span>
              <select
                aria-label={isEn ? 'Permission mode' : '权限模式'}
                data-testid="pier-embed-permission-select"
                value={value.permissionMode ?? ''}
                disabled={disabled}
                onChange={(e) => handlePermissionSelect(e.target.value)}
              >
                <option value="">
                  {defaultPermission
                    ? isEn
                      ? `Inherit (${formatPermissionLabel(defaultPermission, defaultPermission.id, locale)})`
                      : `沿用默认（${formatPermissionLabel(defaultPermission, defaultPermission.id, locale)}）`
                    : isEn
                      ? 'Inherit session default'
                      : '沿用会话默认'}
                </option>
                {permissionModes.map((pm) => (
                  <option key={pm.id} value={pm.id}>
                    {formatPermissionLabel(pm, pm.id, locale)}
                    {pm.requiresConfirmation ? (isEn ? ' (Elevated)' : '（高权限）') : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {pendingMode && (
        <PermissionGuardBanner
          pendingMode={pendingMode}
          locale={locale}
          onCancel={() => setPendingMode(null)}
          onConfirm={() => {
            onChange({ ...value, permissionMode: pendingMode.id });
            setPendingMode(null);
          }}
        />
      )}
    </div>
  );
}
