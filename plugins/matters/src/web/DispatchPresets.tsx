import { useState, useEffect, useRef, useMemo } from 'react';
import type { PierWebState } from '@ai-pier/core/plugin';
import type { MattersClient } from '../client.ts';
import type { PresetPreview, PresetList, CustomInput } from '../dispatch-presets.ts';
import type { MatterExperimentalSettings } from '../model.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { roles } from './dispatch-roles.ts';

type Props = {
  client: MattersClient;
  isEn: boolean;
  devices?: PierWebState['devices'];
  disabled?: boolean;
  dirty?: boolean;
  onApplied: (settings: MatterExperimentalSettings) => void;
};
const titles = {
  flagship: 'High performance',
  balanced: 'Balanced',
  value: 'Economical',
  single: 'Single runtime',
};
const descriptions = {
  flagship: 'Codex handles deep reasoning and reviews. Claude tackles complex work.',
  balanced: 'Codex plans and reviews. Claude implements and handles triage.',
  value: 'Claude plans with a balanced model and uses a fast model for frequent tasks.',
  single: 'Codex handles every role with task-specific models and effort.',
};

export function DispatchPresets({ client, isEn, devices, dirty, disabled, onApplied }: Props) {
  const [device, setDevice] = useState('');
  const [list, setList] = useState<PresetList>();
  const [choice, setChoice] = useState('');
  const [providers, setProviders] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<PresetPreview>();
  const [revision, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [edit, setEdit] = useState<CustomInput['action']>();
  const [name, setName] = useState('');
  const t = (zh: string, en: string) => (isEn ? en : zh);
  function refresh() {
    setPending(undefined);
    setEdit(undefined);
    setList(undefined);
    reload((n) => n + 1);
  }
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    client
      .listDispatchPresets(device || undefined, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setList(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [client, device, revision]);
  const active = list?.presets.find((x) => x.id === list.activeId);
  const balanced = list?.presets.find((x) => x.tier === 'balanced');
  const selected =
    list?.presets.find((x) => x.id === choice) ??
    active ??
    (balanced?.status === 'ready' ? balanced : undefined) ??
    list?.presets.find((x) => x.source === 'official' && x.status === 'ready') ??
    balanced ??
    list?.presets[0];
  const agents = useMemo(
    () =>
      selected?.source === 'official'
        ? [...new Set(Object.values(selected.profiles).flatMap((p) => (p.agent ? [p.agent] : [])))]
        : [],
    [selected],
  );
  const request = useMemo(() => {
    const entries = agents.filter((a) => providers[a]).map((a) => [a, providers[a]]);
    if (selected && entries.length)
      return {
        id: selected.id,
        deviceId: device || undefined,
        providers: Object.fromEntries(entries),
      };
  }, [agents, selected, providers, device]);
  const [resolved, setResolved] = useState<{ request: typeof request; preview: PresetPreview }>();
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    client
      .previewDispatchPreset(request, { signal: controller.signal })
      .then((preview) => {
        if (controller.signal.aborted) return;
        if (preview.version !== list?.version)
          throw new Error(
            isEn ? 'Settings changed. Recheck the preset.' : '设置已变化，请重新检测。',
          );
        setResolved({ request, preview });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [request, client, list, isEn]);
  const checking = !!request && resolved?.request !== request;
  const candidate =
    pending ?? (request && resolved?.request === request ? resolved.preview : selected);
  const label = (p: PresetPreview) => (isEn && p.tier ? titles[p.tier] : p.name);
  const description = (p: PresetPreview) => (isEn && p.tier ? descriptions[p.tier] : p.description);
  const source = (p: PresetPreview) =>
    p.source === 'official' ? t('官方', 'Official') : t('自定义', 'Custom');
  const status = (p: PresetPreview) =>
    p.status === 'unavailable'
      ? t('不可用', 'Unavailable')
      : p.status === 'partial'
        ? t('部分缺失', 'Partially available')
        : p.issues.length
          ? t('待确认', 'Check required')
          : t('完全就绪', 'Ready');
  const format = (p: PresetList['current']['work']) =>
    [p?.agent, p?.provider, p?.model, p?.effort].filter(Boolean).join(' · ') ||
    t('自动选择', 'Automatic');
  const changes = candidate?.changes ?? [];
  function badge(p: PresetPreview) {
    if (
      p.source === 'official' &&
      Object.values(p.profiles).some((v) => v.agent && providers[v.agent])
    ) {
      if (p.id !== selected?.id || checking || !candidate) return;
      p = candidate;
    }
    return p.id === active?.id && !p.changes.length ? t('已应用', 'Applied') : status(p);
  }
  const manual = list && !active && Object.keys(list.current).length > 0;
  const blocked = disabled || busy || dirty || checking;
  const reason =
    candidate &&
    list &&
    [
      !list.enabled && candidate.enabled
        ? t(
            '会开启实验增强，已有的角色提示词也会生效。',
            'Enables experimental features including saved role prompts.',
          )
        : null,
      !list.enabled && candidate.enabled && list.pilotEnabled
        ? t('已保存的领航模式将同时生效。', 'Saved Pilot Mode will also become active.')
        : null,
      manual && changes.some((r) => list.current[r])
        ? t(
            '将覆盖现有微调，可先保存当前搭配。',
            'Replaces manual changes. You can save a copy first.',
          )
        : null,
      ...candidate.issues.map((x) => t(x.message, x.messageEn)),
    ].filter(Boolean);
  async function apply(p: PresetPreview) {
    if (!list || blocked || p.status !== 'ready') return;
    if (!pending && (p.source === 'undo' || reason?.length)) {
      setPending(p);
      setEdit(undefined);
      return;
    }
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const result = await client.applyDispatchPreset({
        id: p.id,
        providers: p.source === 'official' ? request?.providers : undefined,
        token: p.token,
        confirm: true,
        deviceId: device || undefined,
      });
      onApplied(result.settings);
      setNotice(
        p.source === 'undo'
          ? t('已撤销切换。', 'Switch undone.')
          : t('已应用，后续新会话生效。', 'Applied to future sessions.'),
      );
      setProviders({});
      setChoice(p.source === 'undo' ? '' : p.id);
      refresh();
    } catch (e) {
      setError((e as Error).message);
      setPending(undefined);
    } finally {
      setBusy(false);
    }
  }
  async function manage() {
    if (!edit || !list || blocked) return;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const result = await client.editDispatchPreset({
        action: edit,
        version: list.version,
        id: edit === 'save' ? undefined : selected?.id,
        name: edit === 'delete' ? undefined : name.trim(),
      });
      setChoice(edit === 'delete' ? '' : result.id);
      refresh();
      setNotice(
        edit === 'delete'
          ? t('已删除，当前生效配置不变。', 'Deleted. Active settings were kept.')
          : t('自定义搭配已保存。', 'Custom preset saved.'),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function startEdit(action: CustomInput['action']) {
    setEdit(action);
    setName(action === 'rename' ? (selected?.name ?? '') : '');
    setPending(undefined);
  }
  return (
    <section className="matter-settings-card matter-presets" data-testid="matter-presets">
      <div className="matter-settings-switch-row">
        <strong>{t('协作模型搭配', 'Collaboration models')}</strong>
        <button type="button" className="btn" disabled={busy} onClick={refresh}>
          {t('重新检测', 'Recheck')}
        </button>
      </div>
      <p className="matter-settings-note">
        {t(
          '切换整个工作区后续新建的主控和子会话。已有会话、普通聊天不变。',
          'For future coordinators and delegated sessions in this workspace. Existing sessions and ordinary chats stay unchanged.',
        )}
      </p>
      {devices && devices.length > 1 && (
        <div className="matter-preset-field">
          <span>{t('校验设备', 'Check device')}</span>
          <PierSelect
            ariaLabel={t('校验设备', 'Check device')}
            disabled={busy}
            value={device}
            onChange={(value) => {
              setDevice(value);
              setProviders({});
              setChoice('');
              setNotice('');
              refresh();
            }}
            options={[
              { value: '', label: t('本机', 'Local device') },
              ...devices.map((d) => ({
                value: d.id,
                label: d.name,
                disabled: !d.online,
                badge: !d.online ? t('离线', 'Offline') : undefined,
              })),
            ]}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="matter-intake-error">
          {error}
        </p>
      )}
      {!list && !error && (
        <span role="status" className="matter-settings-note">
          {t('正在检查运行时与模型…', 'Checking runtimes and models…')}
        </span>
      )}
      {list && candidate && selected && (
        <>
          <div className="matter-preset-bar">
            <small>
              {t('当前 · ', 'Current · ')}
              {!list.enabled
                ? t('未启用', 'Off')
                : active
                  ? label(active)
                  : manual
                    ? t('手动配置', 'Manual')
                    : t('自动选择', 'Automatic')}
            </small>
            {list.undo && !pending && (
              <button
                type="button"
                className="btn"
                disabled={blocked}
                onClick={() => {
                  setEdit(undefined);
                  setPending(list.undo);
                }}
              >
                {t('撤销上次切换', 'Undo last switch')}
              </button>
            )}
          </div>
          {!pending && (
            <>
              <PierSelect
                className="matter-preset-picker"
                ariaLabel={t('选择模型搭配', 'Choose a preset')}
                value={selected.id}
                disabled={busy}
                options={list.presets.map((p) => ({
                  value: p.id,
                  label: label(p),
                  description: description(p),
                  group: source(p),
                  badge: badge(p),
                }))}
                onChange={(id) => {
                  setChoice(id);
                  setEdit(undefined);
                  setNotice('');
                  setError('');
                }}
              />
              {!!agents.length && (
                <div className="matter-preset-channels">
                  {agents.map((agent) => {
                    const channels = list.channels.filter((c) => c.agent === agent);
                    const agentLabel = channels[0]?.agentLabel ?? agent;
                    const defaultId = Object.values(
                      (providers[agent] ? selected : candidate).profiles,
                    ).find((p) => p.agent === agent)?.provider;
                    const providerName = (c: (typeof channels)[number]) =>
                      c.mode === 'native' ? t('原生账号', 'Native account') : c.providerLabel;
                    const auto = channels.find((c) => c.providerId === defaultId);
                    const title = agentLabel + t(' 通道', ' provider');
                    const value = providers[agent] ?? '';
                    const autoLabel = auto ? providerName(auto) : defaultId;
                    return (
                      <div key={agent} className="matter-preset-field">
                        <span>{title}</span>
                        <PierSelect
                          ariaLabel={title}
                          disabled={busy || !channels.length}
                          value={value}
                          placeholder={value}
                          options={[
                            {
                              value: '',
                              label: t('自动', 'Auto') + (autoLabel ? ' · ' + autoLabel : ''),
                              description: t(
                                '沿用已配置通道或设备默认值',
                                'Use the current or device default provider',
                              ),
                            },
                            ...channels.map((c) => ({
                              value: c.providerId,
                              label: providerName(c),
                              description: c.providerId,
                              badge: c.isDefaultGateway ? t('设备默认', 'Default') : undefined,
                            })),
                          ]}
                          onChange={(next) => {
                            setEdit(undefined);
                            setNotice('');
                            setError('');
                            setProviders((prev) => ({ ...prev, [agent]: next }));
                          }}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
          {checking ? (
            !error && <small role="status">{t('正在检查通道…', 'Checking providers…')}</small>
          ) : (
            <div className="matter-preset-preview">
              <div className="matter-preset-bar">
                <strong>
                  {candidate.source === 'undo'
                    ? t('撤销上次切换', 'Undo last switch')
                    : label(candidate)}
                </strong>
                <span data-state={candidate.status}>
                  {candidate.source !== 'undo' && <>{source(candidate)} · </>}
                  {status(candidate)}
                </span>
              </div>
              {description(candidate) && (
                <p className="matter-settings-note">{description(candidate)}</p>
              )}
              {candidate.references.map(({ url, date }) => (
                <a key={url} href={url} target="_blank" rel="noreferrer">
                  {t('查看选型依据', 'Selection guide')} {date}
                </a>
              ))}
              <details open={!!pending}>
                <summary>
                  {t('预览分工与差异', 'Review changes')} · {changes.length}{' '}
                  {t('个角色将更改', 'roles will change')}
                </summary>
                {roles.map(({ key, zh, en }) => {
                  const before = list.current[key],
                    after = candidate.profiles[key];
                  return (
                    <div className="matter-preset-row" key={key}>
                      <b>
                        {isEn ? en : zh}
                        {candidate.issues.some((i) => i.role === key && i.blocking) && (
                          <span data-state="unavailable"> · {t('缺失', 'Unavailable')}</span>
                        )}
                      </b>
                      <span>
                        {changes.includes(key) && (
                          <>
                            <del>{format(before)}</del> →{' '}
                          </>
                        )}
                        {after ? format(after) : t('保留原配置', 'Unchanged')}
                      </span>
                    </div>
                  );
                })}
              </details>
              {!!reason?.length && (
                <ul>
                  {[...new Set(reason)].map((msg) => (
                    <li key={msg}>{msg}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {dirty && (
            <p className="matter-settings-note">
              {t(
                '页面有未保存的微调，请先保存设置。',
                'Save the changes on this page before switching.',
              )}
            </p>
          )}
          {!edit ? (
            <div className="matter-preset-bar">
              <button
                className="btn primary"
                type="button"
                disabled={
                  blocked ||
                  candidate.status !== 'ready' ||
                  (!changes.length && list.enabled === candidate.enabled)
                }
                onClick={() => void apply(candidate)}
              >
                {checking
                  ? t('应用搭配', 'Apply preset')
                  : pending
                    ? t('确认切换', 'Confirm switch')
                    : !changes.length && list.enabled === candidate.enabled
                      ? t('已应用', 'Applied')
                      : t('应用搭配', 'Apply preset')}
              </button>
              {pending ? (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => setPending(undefined)}
                >
                  {t('取消', 'Cancel')}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn"
                    disabled={blocked}
                    onClick={() => startEdit('save')}
                  >
                    {t('保存当前为自定义', 'Save current as…')}
                  </button>
                  {selected.source === 'custom' && (
                    <>
                      <button
                        type="button"
                        className="btn"
                        disabled={blocked}
                        onClick={() => startEdit('rename')}
                      >
                        {t('改名', 'Rename')}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={blocked}
                        onClick={() => startEdit('delete')}
                      >
                        {t('删除', 'Delete')}
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          ) : (
            <div className="matter-preset-bar">
              {edit === 'delete' ? (
                <span>
                  {t('删除搭配', 'Delete')} “{selected.name}”?
                </span>
              ) : (
                <input
                  autoFocus
                  maxLength={64}
                  placeholder={t('搭配名称', 'Preset name')}
                  aria-label={t('搭配名称', 'Preset name')}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              )}
              <button
                type="button"
                className="btn primary"
                disabled={blocked || (edit !== 'delete' && !name.trim())}
                onClick={() => void manage()}
              >
                {edit === 'delete' ? t('确认删除', 'Confirm delete') : t('保存', 'Save')}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => setEdit(undefined)}
              >
                {t('取消', 'Cancel')}
              </button>
            </div>
          )}
        </>
      )}
      {notice && (
        <span className="matter-settings-saved" role="status">
          {notice}
        </span>
      )}
    </section>
  );
}

export function PresetDialog({ close, ...props }: Props & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="matter-preset-dialog"
      aria-label={props.isEn ? 'Collaboration models' : '协作模型搭配'}
      onCancel={close}
    >
      <DispatchPresets {...props} />
      <div className="matter-settings-footer">
        <button type="button" className="btn" onClick={close}>
          {props.isEn ? 'Close' : '关闭'}
        </button>
      </div>
    </dialog>
  );
}
