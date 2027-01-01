import type { PresetPreview, RecommendedPresetGroup } from '../dispatch-presets.ts';
import { Icon } from './Icon.tsx';
import {
  describeTierSlot,
  formatTierInline,
  localizedText,
  presetName,
  type Channel,
  type Profile,
} from './preset-ui.ts';

export function TierRow({
  label,
  slot,
  channels,
  isEn,
  testId,
}: {
  label: string;
  slot?: Profile;
  channels: readonly Channel[];
  isEn: boolean;
  testId: string;
}) {
  const parts = describeTierSlot(slot, channels, isEn);
  return (
    <div className="cr-tier-row" data-testid={testId}>
      <span className="cr-tier-badge">{label}</span>
      <div className="cr-tier-detail">
        <span className="cr-tier-runtime">{parts.runtimeLabel}</span>
        {!parts.isEmpty && parts.providerLabel && (
          <>
            <span className="cr-tier-dot" aria-hidden="true">
              ·
            </span>
            <span className={'cr-channel-pill ' + (parts.isNative ? 'is-native' : 'is-gateway')}>
              {parts.providerLabel}
            </span>
          </>
        )}
        <span className="cr-tier-model" title={slot?.model}>
          {parts.modelLabel}
        </span>
        {parts.effortLabel && <span className="cr-effort-pill">{parts.effortLabel}</span>}
      </div>
    </div>
  );
}

export function RecipeCard({
  preset,
  channels,
  isEn,
  isActive,
  isLinkedBackup,
  busy,
  allowManage,
  onApply,
  onEdit,
  onCopy,
  onDelete,
}: {
  preset: PresetPreview;
  channels: readonly Channel[];
  isEn: boolean;
  isActive: boolean;
  isLinkedBackup: boolean;
  busy: boolean;
  allowManage: boolean;
  onApply: () => void;
  onEdit?: () => void;
  onCopy: () => void;
  onDelete?: () => void;
}) {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const title = presetName(preset, isEn);
  const leadInline = formatTierInline(preset.lead, channels, isEn);
  const workerInline = formatTierInline(preset.worker, channels, isEn);
  const blockingIssue = preset.issues.find((i) => i.blocking);

  return (
    <article
      className={
        'cr-recipe-card' +
        (isActive ? ' is-active' : '') +
        (preset.status !== 'ready' ? ' is-blocked' : '')
      }
      data-testid={`cr-recipe-card-${preset.id}`}
      data-recipe-id={preset.id}
      data-active={isActive}
      data-linked-backup={isLinkedBackup}
    >
      <div className="cr-recipe-copy">
        <div className="cr-recipe-title-row">
          <strong className="cr-recipe-name" title={title}>
            {title}
          </strong>
          {preset.hasRoleOverrides && (
            <span className="cr-pill-muted">{t('含细调', 'Role overrides')}</span>
          )}
        </div>
        <p className="cr-recipe-line">
          {t('主控', 'Lead')}：{leadInline} · {t('干活', 'Worker')}：{workerInline}
        </p>
        {blockingIssue && (
          <p className="cr-recipe-issue">
            {isEn ? blockingIssue.messageEn : blockingIssue.message}
          </p>
        )}
      </div>

      <div className="cr-recipe-right">
        <div className="cr-recipe-tools">
          <button
            type="button"
            className="cr-icon-btn"
            disabled={busy}
            title={t('复制方案', 'Duplicate recipe')}
            aria-label={t('复制方案', 'Duplicate recipe') + ' · ' + title}
            onClick={onCopy}
          >
            <Icon name="copy" size={14} />
          </button>
          {allowManage && onEdit && (
            <button
              type="button"
              className="cr-icon-btn"
              disabled={busy}
              data-testid={`cr-recipe-edit-${preset.id}`}
              title={t('编辑方案', 'Edit recipe')}
              aria-label={t('编辑方案', 'Edit recipe') + ' · ' + title}
              onClick={onEdit}
            >
              <Icon name="edit" size={14} />
            </button>
          )}
          {allowManage && onDelete && (
            <button
              type="button"
              className="cr-icon-btn is-danger"
              disabled={busy}
              data-testid={`cr-recipe-delete-${preset.id}`}
              title={t('删除方案', 'Delete recipe')}
              aria-label={t('删除方案', 'Delete recipe') + ' · ' + title}
              onClick={onDelete}
            >
              <Icon name="trash" size={14} />
            </button>
          )}
        </div>

        {isActive ? (
          <span className="cr-state-pill is-primary" data-testid={`cr-recipe-status-${preset.id}`}>
            {t('主力', 'Active')}
          </span>
        ) : isLinkedBackup ? (
          <span className="cr-state-pill is-backup" data-testid={`cr-recipe-status-${preset.id}`}>
            {t('已设为替补', 'Linked backup')}
          </span>
        ) : (
          <button
            type="button"
            className="cr-apply-btn"
            data-testid={`cr-recipe-apply-${preset.id}`}
            disabled={busy || preset.status !== 'ready'}
            onClick={onApply}
          >
            {t('设为默认', 'Set default')}
          </button>
        )}
      </div>
    </article>
  );
}

export function ProviderQuickGroups({
  groups,
  channels,
  isEn,
  busy,
  linkedFallbackId,
  isLive,
  onApply,
  onCopy,
  onOpenSettings,
}: {
  groups: readonly RecommendedPresetGroup[];
  channels: readonly Channel[];
  isEn: boolean;
  busy: boolean;
  linkedFallbackId?: string;
  isLive: (preset: PresetPreview) => boolean;
  onApply: (preset: PresetPreview) => void;
  onCopy: (preset: PresetPreview) => void;
  onOpenSettings: (group: RecommendedPresetGroup) => void;
}) {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  if (!groups.length) return null;
  return (
    <div className="cr-provider-groups" data-testid="cr-provider-groups">
      {groups.map((group) => {
        const groupLabel = localizedText(group.label, isEn);
        const canOpenSettings = Boolean(group.settingsPluginId || group.settingsViewId);
        return (
          <section
            key={group.extensionId}
            className="cr-group-block"
            data-testid={`cr-provider-group-${group.extensionId}`}
            aria-label={groupLabel}
          >
            <div className="cr-group-head">
              <div className="cr-group-title-wrap">
                <span className="cr-sparkle" aria-hidden="true">
                  ✦
                </span>
                <h3>{isEn ? `${groupLabel} Quick Recipes` : `${groupLabel} 快捷搭配`}</h3>
                {group.quotaSummary && (
                  <span
                    className="cr-quota-pill"
                    data-tone={group.quotaSummary.tone ?? 'normal'}
                    data-testid={`cr-provider-quota-${group.extensionId}`}
                    title={group.quotaSummary.resetsAt}
                  >
                    {localizedText(group.quotaSummary.label, isEn)}
                  </span>
                )}
              </div>
              {canOpenSettings && (
                <button
                  type="button"
                  className="cr-ghost-btn"
                  data-testid={`cr-provider-settings-${group.extensionId}`}
                  onClick={() => onOpenSettings(group)}
                >
                  <span>{t('通道配置', 'Gateway settings')}</span>
                  <Icon name="settings" size={14} />
                </button>
              )}
            </div>
            <div className="cr-cards-grid">
              {group.presets.map((preset) => (
                <RecipeCard
                  key={preset.id}
                  preset={preset}
                  channels={channels}
                  isEn={isEn}
                  isActive={isLive(preset)}
                  isLinkedBackup={preset.id === linkedFallbackId}
                  busy={busy}
                  allowManage={false}
                  onApply={() => onApply(preset)}
                  onCopy={() => onCopy(preset)}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function OfficialRecipesDisclosure({
  presets,
  channels,
  isEn,
  open,
  busy,
  linkedFallbackId,
  isLive,
  onToggle,
  onApply,
  onCopy,
}: {
  presets: readonly PresetPreview[];
  channels: readonly Channel[];
  isEn: boolean;
  open: boolean;
  busy: boolean;
  linkedFallbackId?: string;
  isLive: (preset: PresetPreview) => boolean;
  onToggle: () => void;
  onApply: (preset: PresetPreview) => void;
  onCopy: (preset: PresetPreview) => void;
}) {
  if (!presets.length) return null;
  return (
    <section className="cr-official-block" data-testid="cr-official-group">
      <button
        type="button"
        className="cr-official-toggle"
        data-testid="cr-official-toggle"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span>
          {isEn ? 'Built-in recipes' : '官方内置方案'} ({presets.length})
        </span>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} />
      </button>
      {open && (
        <div className="cr-cards-grid cr-official-grid">
          {presets.map((preset) => (
            <RecipeCard
              key={preset.id}
              preset={preset}
              channels={channels}
              isEn={isEn}
              isActive={isLive(preset)}
              isLinkedBackup={preset.id === linkedFallbackId}
              busy={busy}
              allowManage={false}
              onApply={() => onApply(preset)}
              onCopy={() => onCopy(preset)}
            />
          ))}
        </div>
      )}
    </section>
  );
}
