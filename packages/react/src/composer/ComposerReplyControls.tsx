import { useState } from 'react';
import {
  findReplyModel,
  type PermissionMode,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import { PierSelect } from '../primitives/PierSelect.tsx';
import type { PierLocale } from '../primitives/shared.ts';
import {
  formatEffortLabel,
  formatPermissionLabel,
  formatServiceTierLabel,
  isElevatedPermissionMode,
  requiresPermissionConfirmation,
} from './headless.ts';
import { PermissionGuardBanner } from './ComposerControls.tsx';

export function ComposerReplyControlsTrigger({
  catalog,
  permissionModes,
  currentSettings,
  value,
  configurable = true,
  open,
  disabled = false,
  locale = 'zh',
  onToggle,
}: {
  catalog?: ReplyModels;
  permissionModes: readonly PermissionMode[];
  currentSettings?: ReplySettings;
  value: ReplySettings;
  configurable?: boolean;
  open: boolean;
  disabled?: boolean;
  locale?: PierLocale;
  onToggle: () => void;
}) {
  const isEn = locale === 'en';
  const models = catalog?.models ?? [];
  const effectiveValue = configurable ? value : {};
  const nativeModelId = currentSettings?.model ?? catalog?.current?.model;
  const nativeEffort = currentSettings?.effort ?? catalog?.current?.effort;
  const nativeServiceTier = currentSettings?.serviceTier ?? catalog?.current?.serviceTier;
  const activeModelId = effectiveValue.model ?? nativeModelId;
  const activeModel = findReplyModel(models, activeModelId);
  const activeEffort =
    effectiveValue.effort ??
    (effectiveValue.model ? activeModel?.defaultEffort : nativeEffort) ??
    undefined;
  const activeServiceTier =
    effectiveValue.serviceTier ??
    (effectiveValue.model ? activeModel?.defaultServiceTier : nativeServiceTier) ??
    undefined;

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
  const summaryServiceTier =
    activeServiceTier &&
    catalog?.controls?.serviceTier !== false &&
    (!activeModel || activeModel.serviceTiers?.some((t) => t.id === activeServiceTier))
      ? formatServiceTierLabel(activeServiceTier, activeModel?.serviceTiers, locale)
      : undefined;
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
      {summaryServiceTier && (
        <>
          <span className="pier-ctrl-sep" aria-hidden="true">
            ·
          </span>
          <span className="pier-ctrl-seg pier-ctrl-tier" data-testid="pier-embed-tier-tag">
            {summaryServiceTier}
          </span>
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
  runningTurnNotice,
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
  runningTurnNotice?: string;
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
  const canSelectServiceTier = configurable && catalog?.controls?.serviceTier !== false;

  const nativeModelId = currentSettings?.model ?? catalog?.current?.model;
  const activeModelId = value.model ?? nativeModelId;
  const activeModel =
    findReplyModel(models, activeModelId) ??
    (!activeModelId ? models.find((m) => m.isDefault) : undefined);

  const defaultPermission = permissionModes.find((m) => m.isDefault);
  const effectivePermissionId =
    value.permissionMode ?? currentSettings?.permissionMode ?? defaultPermission?.id;

  const hasOverrides = Boolean(
    value.model || value.effort || value.serviceTier || value.permissionMode,
  );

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

      {runningTurnNotice && (
        <p
          className="pier-reply-staged-hint"
          role="status"
          data-testid="pier-embed-running-staged-notice"
        >
          {runningTurnNotice}
        </p>
      )}

      {loading ? (
        <div className="pier-empty-note">{isEn ? 'Loading options…' : '正在读取可用配置…'}</div>
      ) : (
        <div className="pier-reply-ctrl-grid">
          <label className="pier-field">
            <span>{isEn ? 'Model' : '模型'}</span>
            {canSelectModel ? (
              <PierSelect
                ariaLabel={isEn ? 'Model' : '选择模型'}
                title={isEn ? 'Model' : '选择模型'}
                testId="pier-embed-model-select"
                locale={locale}
                value={value.model ?? ''}
                disabled={disabled}
                options={[
                  {
                    value: '',
                    label: nativeModelId
                      ? isEn
                        ? `Session default (${findReplyModel(models, nativeModelId)?.name ?? nativeModelId})`
                        : `沿用会话默认（${findReplyModel(models, nativeModelId)?.name ?? nativeModelId}）`
                      : isEn
                        ? 'Session default'
                        : '沿用会话默认',
                  },
                  ...models.map((m) => ({
                    value: m.id,
                    label: m.name,
                  })),
                ]}
                onChange={(nextRaw) => {
                  const nextModelId = nextRaw || undefined;
                  const nextModel = findReplyModel(models, nextModelId ?? nativeModelId);
                  const nextTier =
                    value.serviceTier &&
                    nextModel?.serviceTiers?.some((t) => t.id === value.serviceTier)
                      ? value.serviceTier
                      : undefined;
                  onChange({
                    ...value,
                    model: nextModelId,
                    effort: undefined,
                    serviceTier: nextTier,
                  });
                }}
              />
            ) : (
              <span className="pier-field-static" data-testid="pier-embed-model-managed">
                {isEn ? 'Managed by native runtime' : '由原生客户端管理'}
              </span>
            )}
          </label>

          {canSelectEffort && activeModel && activeModel.efforts.length > 0 && (
            <label className="pier-field">
              <span>{isEn ? 'Reasoning Effort' : '思考深度'}</span>
              <PierSelect
                ariaLabel={isEn ? 'Reasoning effort' : '思考深度'}
                title={isEn ? 'Reasoning effort' : '选择思考深度'}
                testId="pier-embed-effort-select"
                locale={locale}
                value={value.effort ?? ''}
                disabled={disabled}
                options={[
                  {
                    value: '',
                    label: activeModel.defaultEffort
                      ? isEn
                        ? `Default (${formatEffortLabel(activeModel.defaultEffort, locale)})`
                        : `默认（${formatEffortLabel(activeModel.defaultEffort, locale)}）`
                      : isEn
                        ? 'Default'
                        : '默认',
                  },
                  ...activeModel.efforts.map((opt) => ({
                    value: opt.id,
                    label: formatEffortLabel(opt.id, locale),
                  })),
                ]}
                onChange={(nextEffort) =>
                  onChange({
                    ...value,
                    effort: nextEffort || undefined,
                  })
                }
              />
            </label>
          )}

          {canSelectServiceTier &&
            activeModel?.serviceTiers &&
            activeModel.serviceTiers.length > 0 && (
              <label className="pier-field">
                <span>{isEn ? 'Speed / Fast Mode' : '速度 / Fast Mode'}</span>
                <PierSelect
                  ariaLabel={isEn ? 'Speed / Fast Mode' : '速度档位'}
                  title={isEn ? 'Speed / Fast Mode' : '选择速度档位'}
                  testId="pier-embed-service-tier-select"
                  locale={locale}
                  value={value.serviceTier ?? ''}
                  disabled={disabled}
                  options={[
                    {
                      value: '',
                      label: activeModel.defaultServiceTier
                        ? isEn
                          ? `Default (${formatServiceTierLabel(activeModel.defaultServiceTier, activeModel.serviceTiers, locale)})`
                          : `默认（${formatServiceTierLabel(activeModel.defaultServiceTier, activeModel.serviceTiers, locale)}）`
                        : isEn
                          ? 'Default'
                          : '默认',
                    },
                    ...activeModel.serviceTiers.map((tier) => ({
                      value: tier.id,
                      label: formatServiceTierLabel(tier.id, activeModel.serviceTiers, locale),
                    })),
                  ]}
                  onChange={(nextTier) =>
                    onChange({
                      ...value,
                      serviceTier: nextTier || undefined,
                    })
                  }
                />
              </label>
            )}

          {permissionModes.length > 0 && (
            <label className="pier-field">
              <span>{isEn ? 'Permission Mode' : '权限模式'}</span>
              <PierSelect
                ariaLabel={isEn ? 'Permission mode' : '权限模式'}
                title={isEn ? 'Permission mode' : '选择权限模式'}
                testId="pier-embed-permission-select"
                locale={locale}
                value={value.permissionMode ?? ''}
                disabled={disabled}
                options={[
                  {
                    value: '',
                    label: defaultPermission
                      ? isEn
                        ? `Inherit (${formatPermissionLabel(defaultPermission, defaultPermission.id, locale)})`
                        : `沿用默认（${formatPermissionLabel(defaultPermission, defaultPermission.id, locale)}）`
                      : isEn
                        ? 'Inherit session default'
                        : '沿用会话默认',
                  },
                  ...permissionModes.map((pm) => ({
                    value: pm.id,
                    label: formatPermissionLabel(pm, pm.id, locale),
                    badge: pm.requiresConfirmation ? (isEn ? 'Elevated' : '高权限') : undefined,
                  })),
                ]}
                onChange={(nextMode) => handlePermissionSelect(nextMode)}
              />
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
