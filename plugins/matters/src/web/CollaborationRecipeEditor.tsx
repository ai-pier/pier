import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PierQuickConfigSectionContext } from '@ai-pier/core/plugin';
import { focusInputIfDesktop } from '../../../../packages/react/src/primitives/focus-guard.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { MattersClient } from '../client.ts';
import type { PresetList } from '../dispatch-presets.ts';
import { expandTwoTierProfiles, summarizeTwoTierProfiles } from '../preset-tiers.ts';
import type { MatterSettings, ProfileRole } from '../model.ts';
import { Icon } from './Icon.tsx';
import { allRoles, providerOptions, roleName, shortModel, type Profile } from './preset-ui.ts';
import { cleanPickerProfile, MountedQuickPicker } from './RoleAdjustmentsDrawer.tsx';

export interface RecipeEditorDraft {
  id?: string;
  sourceLabel: string;
  name: string;
  description?: string;
  profiles: PresetList['current'];
  apply: boolean;
}

function FallbackSlotSelect({
  list,
  isEn,
  label,
  value,
  disabled,
  testId,
  onChange,
}: {
  list: PresetList;
  isEn: boolean;
  label: string;
  value?: Profile;
  disabled?: boolean;
  testId?: string;
  onChange: (next: Profile | undefined) => void;
}) {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const agent = value?.agent ?? '';
  const provider = value?.provider ?? '';
  const runtimes = Array.from(
    new Map(list.channels.map((c) => [c.agent, c.agentLabel])),
    ([val, text]) => ({ value: val, label: text }),
  );
  const channels = list.channels.filter((c) => c.agent === agent);
  return (
    <div className="cr-fallback-selects" data-testid={testId}>
      <PierSelect
        ariaLabel={label + ' · ' + t('运行时', 'Runtime')}
        value={agent}
        placeholder={agent}
        disabled={disabled}
        options={[{ value: '', label: t('自动选择', 'Auto runtime') }, ...runtimes]}
        onChange={(a) => onChange(a ? { agent: a } : undefined)}
      />
      <PierSelect
        ariaLabel={label + ' · ' + t('通道', 'Provider')}
        value={provider}
        placeholder={provider}
        disabled={disabled || !agent}
        options={[
          { value: '', label: t('默认通道', 'Default provider') },
          ...providerOptions(channels, isEn),
        ]}
        onChange={(p) => onChange(agent ? { agent, provider: p || undefined } : undefined)}
      />
      {value?.model && <span className="cr-model-chip">{shortModel(value.model)}</span>}
    </div>
  );
}

export function CollaborationRecipeEditor({
  client,
  list,
  isEn,
  device,
  draft,
  mountExecutionPicker,
  onClose,
  onSaved,
}: {
  client: MattersClient;
  list: PresetList;
  isEn: boolean;
  device?: string;
  draft: RecipeEditorDraft;
  mountExecutionPicker?: PierQuickConfigSectionContext['mountExecutionPicker'];
  onClose: () => void;
  onSaved: (id: string, settings?: MatterSettings) => void;
}) {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(draft.name);
  const [description, setDescription] = useState(draft.description ?? '');
  const [apply, setApply] = useState(draft.apply);
  const [profiles, setProfiles] = useState<PresetList['current']>(() =>
    Object.fromEntries(allRoles.map((role) => [role, draft.profiles[role] ?? {}])),
  );
  const [showRoles, setShowRoles] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    focusInputIfDesktop(nameRef.current);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        const execOpen = document.querySelector('[data-testid="execution-panel"]');
        if (execOpen) return;
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const summary = summarizeTwoTierProfiles(profiles);
  const title = draft.id ? t('编辑协作方案', 'Edit recipe') : t('自建协作方案', 'New recipe');

  function updateTier(tier: 'lead' | 'worker', next: Profile | undefined) {
    setProfiles((prev) =>
      expandTwoTierProfiles(tier === 'lead' ? { lead: next ?? {} } : { worker: next ?? {} }, prev),
    );
  }

  function updateSingleRole(role: ProfileRole, next: Profile | undefined) {
    setProfiles((prev) => ({
      ...prev,
      [role]: next ?? {},
    }));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError('');
    try {
      const version = list.version;
      const preview = apply
        ? await client.previewDispatchPreset({ profiles, deviceId: device })
        : undefined;
      if (preview && preview.status !== 'ready') {
        const issue = preview.issues.find((i) => i.blocking)!;
        throw new Error(
          roleName(issue.role, isEn) + ' · ' + (isEn ? issue.messageEn : issue.message),
        );
      }
      const result = await client.editDispatchPreset({
        action: draft.id ? 'update' : 'save',
        id: draft.id,
        name: name.trim(),
        description: description.trim(),
        profiles,
        version,
        ...(preview && { token: preview.token, confirm: true as const, deviceId: device }),
      });
      onSaved(result.id, result.settings);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('保存失败', 'Save failed'));
      setBusy(false);
    }
  }

  const content = (
    <div
      className="cr-modal-backdrop"
      data-testid="cr-recipe-editor-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="cr-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="cr-recipe-editor"
      >
        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="cr-modal-head">
            <div className="cr-modal-title-row">
              <strong>{title}</strong>
              <span className="cr-pill-muted">{draft.sourceLabel}</span>
            </div>
            <button
              type="button"
              className="cr-icon-btn"
              disabled={busy}
              aria-label={t('关闭', 'Close')}
              onClick={onClose}
            >
              <Icon name="close" size={16} />
            </button>
          </div>

          <div className="cr-modal-body">
            <div className="cr-field-grid">
              <label className="cr-field">
                <span>{t('方案名称', 'Recipe name')}</span>
                <input
                  ref={nameRef}
                  required
                  maxLength={64}
                  data-testid="cr-editor-name"
                  value={name}
                  disabled={busy}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('例如：纯原生省心版', 'e.g. Native All-in-One')}
                />
              </label>
              <label className="cr-field">
                <span>{t('备注（可选）', 'Note (optional)')}</span>
                <input
                  maxLength={200}
                  data-testid="cr-editor-desc"
                  value={description}
                  disabled={busy}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={t('适用场景简述', 'Short note on when to use it')}
                />
              </label>
            </div>

            <div className="cr-editor-tiers">
              {(
                [
                  {
                    key: 'lead',
                    label: t('主控', 'Lead'),
                    desc: t(
                      '指挥 · 规划 · 架构 · 审查 · 视觉',
                      'Lead · Plan · Arch · Review · Visual',
                    ),
                    value: summary.lead,
                  },
                  {
                    key: 'worker',
                    label: t('干活', 'Worker'),
                    desc: t(
                      '写码 · 排障 · 通用 · 快速 · 分诊',
                      'Build · Debug · General · Fast · Triage',
                    ),
                    value: summary.worker,
                  },
                ] as const
              ).map((tier) => (
                <div
                  key={tier.key}
                  className="cr-editor-tier-row"
                  data-testid={`cr-editor-tier-${tier.key}`}
                >
                  <div className="cr-editor-tier-meta">
                    <span className="cr-tier-badge">{tier.label}</span>
                    <small>{tier.desc}</small>
                  </div>
                  <div className="cr-editor-tier-control">
                    {mountExecutionPicker ? (
                      <MountedQuickPicker
                        mountExecutionPicker={mountExecutionPicker}
                        options={{
                          value: tier.value,
                          placeholder: t('自动选择运行时与模型', 'Auto runtime & model'),
                          clearLabel: t('重置', 'Reset'),
                          disabled: busy,
                          testId: `cr-editor-picker-${tier.key}`,
                          onChange: (nextVal) => updateTier(tier.key, cleanPickerProfile(nextVal)),
                        }}
                      />
                    ) : (
                      <FallbackSlotSelect
                        list={list}
                        isEn={isEn}
                        label={tier.label}
                        value={tier.value}
                        disabled={busy}
                        testId={`cr-editor-picker-${tier.key}`}
                        onChange={(nextVal) => updateTier(tier.key, nextVal)}
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="cr-editor-advanced">
              <button
                type="button"
                className="cr-disclosure-btn"
                data-testid="cr-editor-roles-toggle"
                aria-expanded={showRoles}
                onClick={() => setShowRoles((prev) => !prev)}
              >
                <span>
                  {showRoles
                    ? t('收起按岗细调 ▾', 'Hide 10-role details ▾')
                    : t('按岗细调 ▸', 'Fine-tune by role ▸')}
                </span>
                {summary.hasRoleOverrides && (
                  <span className="cr-pill-muted">{t('含单岗覆盖', 'Role overrides')}</span>
                )}
              </button>
              {showRoles && (
                <div className="cr-editor-roles-grid" data-testid="cr-editor-roles-grid">
                  {allRoles.map((roleKey) => (
                    <div key={roleKey} className="cr-editor-role-item">
                      <strong>{roleName(roleKey, isEn)}</strong>
                      {mountExecutionPicker ? (
                        <MountedQuickPicker
                          mountExecutionPicker={mountExecutionPicker}
                          options={{
                            value: profiles[roleKey],
                            placeholder: t('自动', 'Auto'),
                            clearLabel: t('重置', 'Reset'),
                            disabled: busy,
                            testId: `cr-editor-role-${roleKey}`,
                            onChange: (nextVal) =>
                              updateSingleRole(roleKey, cleanPickerProfile(nextVal)),
                          }}
                        />
                      ) : (
                        <FallbackSlotSelect
                          list={list}
                          isEn={isEn}
                          label={roleName(roleKey, isEn)}
                          value={profiles[roleKey]}
                          disabled={busy}
                          testId={`cr-editor-role-${roleKey}`}
                          onChange={(nextVal) => updateSingleRole(roleKey, nextVal)}
                        />
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {error && (
              <div className="cr-error" role="alert">
                {error}
              </div>
            )}
          </div>

          <div className="cr-modal-foot">
            <label className="cr-check-label">
              <input
                type="checkbox"
                checked={apply}
                disabled={busy}
                data-testid="cr-editor-apply-checkbox"
                onChange={(e) => setApply(e.target.checked)}
              />
              <span>{t('保存后立即设为当前主力', 'Set as active immediately')}</span>
            </label>
            <div className="cr-modal-actions">
              <button type="button" className="cr-secondary-btn" disabled={busy} onClick={onClose}>
                {t('取消', 'Cancel')}
              </button>
              <button
                type="submit"
                className="cr-primary-btn"
                data-testid="cr-editor-submit"
                disabled={busy || !name.trim()}
              >
                {busy
                  ? t('保存中…', 'Saving…')
                  : draft.id
                    ? t('保存修改', 'Save changes')
                    : t('保存方案', 'Save recipe')}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : null;
}

export function LinkedRecipeConfirmDialog({
  isEn,
  action,
  recipeName,
  isLinkedBackup,
  busy,
  onCancel,
  onConfirm,
}: {
  isEn: boolean;
  action: 'edit' | 'delete';
  recipeName: string;
  isLinkedBackup: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const title =
    action === 'delete'
      ? isLinkedBackup
        ? t('删除关联替补方案？', 'Delete linked backup recipe?')
        : t('删除方案？', 'Delete recipe?')
      : t('编辑关联替补方案？', 'Edit linked backup recipe?');
  const message = isLinkedBackup
    ? isEn
      ? `“${recipeName}” is currently linked as a backup recipe. Modifying or deleting it will affect automatic failover. Continue?`
      : `「${recipeName}」当前已被关联为替补方案，修改或删除会影响自动顶班，确定继续？`
    : isEn
      ? `Delete “${recipeName}”? Active role assignments will be kept.`
      : `删除「${recipeName}」？当前生效的配置不会受影响。`;

  const dialog = (
    <div
      className="cr-confirm-backdrop"
      data-testid="cr-confirm-dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className="cr-confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        data-testid="cr-confirm-dialog"
      >
        <div className="cr-confirm-head">
          <Icon name="alert" size={18} />
          <strong>{title}</strong>
        </div>
        <p className="cr-confirm-body">{message}</p>
        <div className="cr-confirm-actions">
          <button
            type="button"
            className="cr-secondary-btn"
            data-testid="cr-confirm-cancel"
            disabled={busy}
            onClick={onCancel}
          >
            {t('取消', 'Cancel')}
          </button>
          <button
            type="button"
            className={action === 'delete' ? 'cr-danger-btn' : 'cr-primary-btn'}
            data-testid="cr-confirm-proceed"
            disabled={busy}
            onClick={onConfirm}
          >
            {action === 'delete'
              ? t('确认删除', 'Confirm delete')
              : t('继续编辑', 'Continue editing')}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : null;
}
