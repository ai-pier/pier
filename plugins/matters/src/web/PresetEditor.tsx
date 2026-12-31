import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { focusInputIfDesktop } from '../../../../packages/react/src/primitives/focus-guard.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { MattersClient } from '../client.ts';
import type { PresetList } from '../dispatch-presets.ts';
import type { MatterSettings, ProfileRole } from '../model.ts';
import { Icon } from './Icon.tsx';
import {
  allRoles,
  coreRoles,
  roleName,
  sameProfile,
  shortModel,
  effortName,
  providerOptions,
  type Profile,
} from './preset-ui.ts';

export type EditorDraft = {
  id?: string;
  source: string;
  name: string;
  description?: string;
  profiles: PresetList['current'];
  apply: boolean;
  deleting?: boolean;
};

type Context = { client: MattersClient; list: PresetList; isEn: boolean };
function EditorRole({
  client,
  list,
  isEn,
  label,
  value,
  onChange,
}: Context & {
  label: string;
  value: Profile;
  onChange: (profile: Profile) => void;
}) {
  const { agent = '', provider = '', model = '', effort = '' } = value;
  const channels = list.channels.filter((c) => c.agent === agent);
  const channel = channels.find((c) => (provider ? c.providerId === provider : c.isDefaultGateway));
  const catalog = useQuery({
    queryKey: ['matter-preset-models', list.deviceId, agent, channel?.providerId],
    enabled: !!channel,
    queryFn: ({ signal }) =>
      client.getPresetModels(agent, channel!.providerId, list.deviceId, signal),
    staleTime: 30_000,
    retry: false,
  });
  const models = catalog.data?.models ?? [];
  const selected =
    models.find((m) => m.id === model) ?? models.find((m) => m.aliases?.includes(model));
  const target = model
    ? selected
    : (models.find((m) => m.id === (channel?.defaultModel ?? catalog.data?.current?.model)) ??
      models.find((m) => m.isDefault) ??
      (models.length === 1 ? models[0] : undefined));
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const auto = { value: '', label: t('自动选择模型', 'Auto model') };
  const runtimes = Array.from(
    new Map(list.channels.map((c) => [c.agent, c.agentLabel])),
    ([value, label]) => ({ value, label }),
  );
  const prefix = label + ' · ';
  return (
    <div className="mp-editor-row">
      <strong>{label}</strong>
      <PierSelect
        ariaLabel={prefix + t('运行时', 'Runtime')}
        value={agent}
        placeholder={agent}
        options={[{ value: '', label: t('自动选择', 'Auto runtime') }, ...runtimes]}
        onChange={(a) => onChange(a ? { agent: a } : {})}
      />
      <PierSelect
        ariaLabel={prefix + t('通道', 'Provider')}
        value={provider}
        placeholder={provider}
        disabled={!agent}
        options={[
          { value: '', label: t('默认通道', 'Default provider') },
          ...providerOptions(channels, isEn),
        ]}
        onChange={(p) => onChange({ agent, provider: p || undefined })}
      />
      <PierSelect
        ariaLabel={prefix + t('模型', 'Model')}
        value={model}
        placeholder={model}
        disabled={
          !channel ||
          catalog.isLoading ||
          (!model && (!models.length || catalog.data?.controls?.model === false))
        }
        options={[
          catalog.isLoading ? { value: '', label: t('正在读取…', 'Loading…') } : auto,
          ...models.map((m) => ({
            value: m.id,
            label: shortModel(m.id),
            description: m.id,
            badge: m.isDefault ? t('默认', 'Default') : undefined,
          })),
        ]}
        onChange={(m) =>
          onChange({
            agent,
            provider: provider || (m ? channel?.providerId : undefined),
            model: m || undefined,
          })
        }
      />
      <PierSelect
        ariaLabel={prefix + t('思考强度', 'Effort')}
        value={effort}
        placeholder={effort}
        disabled={!effort && (!target?.efforts.length || catalog.data?.controls?.effort === false)}
        options={[
          { value: '', label: t('自动强度', 'Auto effort') },
          ...(target?.efforts ?? []).map((e) => ({ value: e.id, label: effortName(e.id, isEn) })),
        ]}
        onChange={(e) =>
          onChange({
            ...value,
            provider: provider || (e ? channel?.providerId : undefined),
            effort: e || undefined,
          })
        }
      />
      {((agent && !channel) ||
        catalog.isError ||
        (catalog.data && (!models.length || (model && !selected)))) && (
        <span className="mp-error">
          {t(
            '无法匹配已选模型，请检查通道或重新选择。',
            'Check this provider or choose an available model.',
          )}
        </span>
      )}
    </div>
  );
}

export function PresetEditor({
  client,
  list,
  isEn,
  device,
  draft,
  close,
  saved,
}: Context & {
  device?: string;
  draft: EditorDraft;
  close: () => void;
  saved: (id: string, settings?: MatterSettings) => void;
}) {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const ref = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(draft.name);
  const [description, setDescription] = useState(draft.description ?? '');
  const [apply, setApply] = useState(draft.apply);
  const [profiles, setProfiles] = useState<PresetList['current']>(() =>
    Object.fromEntries(allRoles.map((key) => [key, draft.profiles[key] ?? {}])),
  );
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    focusInputIfDesktop(nameInput.current);
    return () => dialog.close();
  }, []);
  const grouped = !expanded && sameProfile(profiles.plan, profiles.architecture);
  const change = (key: ProfileRole, next: Profile) =>
    setProfiles((prev) => ({
      ...prev,
      [key]: next,
      ...(grouped && key === 'plan' && { architecture: next }),
    }));
  const title = draft.deleting
    ? t('删除自定义方案', 'Delete preset')
    : draft.id
      ? t('编辑自定义方案', 'Edit custom preset')
      : t('新建自定义方案', 'New custom preset');
  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const version = list.version;
      if (draft.deleting) {
        await client.editDispatchPreset({ action: 'delete', id: draft.id, version });
        saved('');
        return;
      }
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
      saved(result.id, result.settings);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <dialog
      className="mp-editor"
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="mp-between mp-modal-head">
          <strong>{title}</strong>
          {!draft.deleting && <span className="mp-tag">{draft.source}</span>}
          <button
            type="button"
            className="mp-icon"
            disabled={busy}
            aria-label={t('关闭', 'Close')}
            onClick={close}
          >
            <Icon name="close" />
          </button>
        </div>
        <div inert={busy} className="mp-modal-body">
          {draft.deleting ? (
            <div>
              {isEn
                ? 'Delete “' + draft.name + '”? Active assignments will be kept.'
                : '删除「' + draft.name + '」？当前生效的岗位分工会保留。'}
            </div>
          ) : (
            <>
              <div className="mp-grid">
                <label className="mp-field">
                  {t('方案名称', 'Name')}
                  <input
                    required
                    ref={nameInput}
                    maxLength={64}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t('为这套分工命名', 'Name your preset')}
                  />
                </label>
                <label className="mp-field">
                  {t('一句话备注（可选）', 'Note (optional)')}
                  <input
                    maxLength={200}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t('适合什么场景', 'When to use it')}
                  />
                </label>
              </div>
              <div className="mp-between">
                <strong>{t('按岗位配置模型', 'Models by role')}</strong>
                <button
                  type="button"
                  className="mp-link"
                  aria-expanded={expanded}
                  onClick={() => setExpanded(!expanded)}
                >
                  {expanded
                    ? t('仅看核心 4 岗', 'Show core roles')
                    : t('展开全部 10 岗', 'Show all 10 roles')}
                </button>
              </div>
              <div className="mp-editor-labels">
                {(isEn
                  ? ['Role', 'Runtime', 'Provider', 'Model', 'Effort']
                  : ['岗位', '运行时', '通道', '模型', '思考强度']
                ).map((x) => (
                  <span key={x}>{x}</span>
                ))}
              </div>
              {(expanded ? allRoles : coreRoles).map((key) => (
                <EditorRole
                  key={key}
                  client={client}
                  list={list}
                  isEn={isEn}
                  label={roleName(key, isEn, grouped)}
                  value={profiles[key]!}
                  onChange={(p) => change(key, p)}
                />
              ))}
              {!expanded && !grouped && (
                <small>
                  {t(
                    '架构设计已单独配置，展开后可编辑。',
                    'Expand to edit the separate architecture role.',
                  )}
                </small>
              )}
            </>
          )}
        </div>
        {error && (
          <div className="mp-error" role="alert">
            {error}
          </div>
        )}
        <div className="mp-between mp-modal-foot">
          {!draft.deleting && (
            <label>
              <input
                type="checkbox"
                checked={apply}
                disabled={busy}
                onChange={(e) => setApply(e.target.checked)}
              />
              {t('保存后立即应用为当前生效方案', 'Apply immediately after saving')}
            </label>
          )}
          <div className="mp-tools">
            <button className="btn" type="button" disabled={busy} onClick={close}>
              {t('取消', 'Cancel')}
            </button>
            <button
              type="submit"
              className="btn primary"
              disabled={busy || (!draft.deleting && !name.trim())}
            >
              {draft.deleting
                ? t('确认删除', 'Confirm deletion')
                : draft.id
                  ? t('保存修改', 'Save changes')
                  : t('保存方案', 'Save preset')}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
