import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { PierWebState } from '@ai-pier/core/plugin';
import type { MattersClient } from '../client.ts';
import type { PresetPreview, PresetList } from '../dispatch-presets.ts';
import type { MatterSettings, ProfileRole } from '../model.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { Icon } from './Icon.tsx';
import { PresetEditor, type EditorDraft } from './PresetEditor.tsx';
import {
  allRoles,
  coreRoles,
  effortName,
  presetName,
  presetDescription,
  profileChannel,
  providerOptions,
  providerName,
  roleName,
  sameProfile,
  shortModel,
  type Profile,
} from './preset-ui.ts';

type Props = {
  client: MattersClient;
  isEn: boolean;
  devices?: PierWebState['devices'];
  disabled?: boolean;
  dirty?: boolean;
  settingsRevision?: number;
  renderAdjustments?: (activeName?: string) => ReactNode;
  onApplied: (settings: MatterSettings) => void;
};
const summaryRows = [
  ['coordinator', 'plan', '主控 / 规划', 'Lead / Plan'],
  ['work', 'debug', '开发 / 排障', 'Build / Debug'],
  ['fast', 'triage', '分诊 / 快速', 'Triage / Fast'],
] as const;

function Sources({
  list,
  official,
  isEn,
  busy,
  providers,
  choose,
}: {
  list: PresetList;
  official: PresetPreview[];
  isEn: boolean;
  busy: boolean;
  providers: Record<string, string>;
  choose: (agent: string, id: string) => void;
}) {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const profiles = official.flatMap((p) => Object.values(p.profiles));
  const agents = [...new Set(profiles.flatMap((p) => (p.agent ? [p.agent] : [])))];
  return (
    <div className="mp-grid">
      {agents.map((agent) => {
        const channels = list.channels.filter((c) => c.agent === agent);
        const label = (channels[0]?.agentLabel ?? agent) + t(' 通道', ' provider');
        const chosen = providers[agent] ?? '';
        const matched = profiles.find((p) => p.agent === agent)?.provider;
        const automatic = channels.find((c) => c.providerId === matched);
        return (
          <div key={agent} className="mp-field">
            <span>{label}</span>
            <PierSelect
              ariaLabel={label}
              value={chosen}
              placeholder={chosen}
              disabled={busy || !channels.length}
              options={[
                {
                  value: '',
                  label: !channels.length
                    ? t('缺少运行时', 'Runtime missing')
                    : t('自动', 'Auto') +
                      (!chosen && automatic ? ' · ' + providerName(automatic, isEn) : ''),
                  description: t('沿用已配置通道或设备默认值', 'Use current or device default'),
                },
                ...providerOptions(channels, isEn),
              ]}
              onChange={(id) => choose(agent, id)}
            />
          </div>
        );
      })}
    </div>
  );
}

export function DispatchPresets({
  client,
  isEn,
  devices,
  dirty,
  disabled,
  settingsRevision,
  renderAdjustments,
  onApplied,
}: Props) {
  const [device, setDevice] = useState('');
  const [list, setList] = useState<PresetList>();
  const [choice, setChoice] = useState('');
  const [providers, setProviders] = useState<Record<string, string>>({});
  const [revision, reload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState<EditorDraft>();
  const [expanded, setExpanded] = useState(false);
  const [diff, setDiff] = useState(false);
  const [notice, setNotice] = useState('');
  const anchor = useRef<HTMLElement>(null);
  const t = (zh: string, en: string) => (isEn ? en : zh);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    client
      .listDispatchPresets(device || undefined, { signal: controller.signal, providers })
      .then((data) => {
        if (!controller.signal.aborted) {
          setList(data);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setError(e.message);
          setLoading(false);
          setList(undefined);
        }
      });
    return () => controller.abort();
  }, [client, device, providers, revision, settingsRevision]);

  useEffect(() => setNotice(''), [settingsRevision]);

  const official = list?.presets.filter((p) => p.source === 'official') ?? [];
  const custom = list?.presets.filter((p) => p.source === 'custom') ?? [];
  const officialTitle = t('官方通用方案', 'Official presets');
  const customTitle = t('我的自定义方案', 'My presets');
  const refs = new Map(official.flatMap((p) => p.references.map((r) => [r.url, r.date] as const)));
  const active = list?.presets.find((p) => p.id === list.activeId);
  const hasProfiles = !!list && Object.keys(list.current).length > 0;
  const manual = !active && hasProfiles;
  const balanced = official.find((p) => p.tier === 'balanced');
  const selected =
    list?.presets.find((p) => p.id === choice) ??
    active ??
    (balanced?.status === 'ready' ? balanced : official.find((p) => p.status === 'ready')) ??
    balanced;
  const locked = !!(disabled || busy || dirty || loading);
  const name = (p: PresetPreview) => presetName(p, isEn);
  const live = (p: PresetPreview) => active?.id === p.id && !p.changes.length;
  const model = (p?: Profile) => (p?.model ? shortModel(p.model) : t('自动选择', 'Automatic'));
  const channel = (p?: Profile) => profileChannel(p ?? {}, list!.channels, isEn);
  function finished(id: string, settings?: MatterSettings) {
    setEditor(undefined);
    setChoice(id);
    setDiff(false);
    setNotice(
      settings
        ? id
          ? t('已应用，后续新任务生效。', 'Applied to future tasks.')
          : t('已撤销上次切换。', 'Switch undone.')
        : id
          ? t('自定义方案已保存。', 'Preset saved.')
          : t('方案已删除，当前分工不变。', 'Preset deleted. Active assignments kept.'),
    );
    setLoading(true);
    if (settings) {
      setProviders({});
      onApplied(settings);
    }
    reload((n) => n + 1);
    anchor.current?.scrollIntoView({ block: 'start' });
  }
  async function apply(p: PresetPreview | 'automatic') {
    if (!list || locked || (p !== 'automatic' && p.status !== 'ready')) return;
    setBusy(true);
    setError('');
    try {
      const deviceId = device || undefined;
      if (p === 'automatic') {
        const profiles = Object.fromEntries(allRoles.map((role) => [role, {}]));
        const { token, version } = await client.previewDispatchPreset({ profiles, deviceId });
        if (version !== list.version)
          throw new Error(
            t('配置已变化，请重新检测。', 'Settings changed. Recheck before resetting.'),
          );
        const result = await client.applyDispatchPreset({
          profiles,
          deviceId,
          token,
          confirm: true,
        });
        finished('', result.settings);
        setNotice(t('已恢复全部自动路由。', 'All roles use automatic routing.'));
      } else {
        const result = await client.applyDispatchPreset({
          id: p.id,
          providers: p.providers,
          deviceId,
          token: p.token,
          confirm: true,
        });
        finished(p.source === 'undo' ? '' : p.id, result.settings);
      }
    } catch (e) {
      setError((e as Error).message);
      anchor.current?.scrollIntoView({ block: 'start' });
    } finally {
      setBusy(false);
    }
  }
  function tools(p: PresetPreview) {
    const actions =
      p.source === 'custom' ? (['copy', 'edit', 'trash'] as const) : (['copy'] as const);
    return (
      <span className="mp-tools">
        {actions.map((action) => {
          const copy = action === 'copy';
          const label = copy
            ? t('复制方案', 'Copy preset')
            : action === 'edit'
              ? t('编辑方案', 'Edit preset')
              : t('删除方案', 'Delete preset');
          return (
            <button
              type="button"
              className="mp-icon"
              key={action}
              disabled={locked}
              title={label + ' · ' + name(p)}
              aria-label={label}
              onClick={() =>
                setEditor({
                  source: copy
                    ? isEn
                      ? 'Copy of ' + name(p)
                      : '复制自「' + name(p) + '」'
                    : t('自定义', 'Custom'),
                  name: copy ? name(p).slice(0, 59) + t(' · 副本', ' copy') : name(p),
                  id: copy ? undefined : p.id,
                  description: presetDescription(p, isEn),
                  profiles: p.profiles,
                  apply: copy || live(p),
                  deleting: action === 'trash',
                })
              }
            >
              <Icon name={action} size={15} />
            </button>
          );
        })}
      </span>
    );
  }

  function card(p: PresetPreview) {
    const picked = selected?.id === p.id;
    const blocked = p.status !== 'ready';
    const tag = p.tier
      ? {
          flagship: t('攻坚', 'Complex'),
          balanced: t('推荐', 'Recommended'),
          value: t('省额', 'Budget'),
          single: t('仅 Codex', 'Codex only'),
        }[p.tier]
      : t('自定义', 'Custom');
    return (
      <div
        key={p.id}
        className="mp-card"
        data-preset={p.id}
        onClick={(e) => {
          if (!busy && !(e.target as Element).closest('.mp-tools')) {
            setChoice(p.id);
            setDiff(false);
            setNotice('');
            setError('');
          }
        }}
        data-picked={picked}
        data-live={live(p)}
        data-blocked={blocked}
      >
        <div className="mp-card-head">
          <button
            type="button"
            className="mp-pick"
            aria-pressed={picked}
            title={name(p)}
            disabled={busy}
          >
            {name(p)}
          </button>
          <span className="mp-tag" data-kind={p.tier ? 'accent' : undefined}>
            {tag}
          </span>
          {tools(p)}
          {blocked ? (
            <span className="mp-tag" data-kind="error">
              {t('缺通道', 'Unavailable')}
            </span>
          ) : live(p) ? (
            <span className="mp-tag" data-kind="active">
              {t('✓ 生效中', '✓ Active')}
            </span>
          ) : picked ? (
            <span className="mp-tag" data-kind="preview">
              {t('预览中', 'Preview')}
            </span>
          ) : null}
        </div>
        <div className="mp-desc">
          {presetDescription(p, isEn) ||
            t(
              '按岗位使用保存的运行时、通道与模型。',
              'Saved runtime, provider and model for each role.',
            )}
        </div>
        <div className="mp-summary">
          {summaryRows.map(([key, other, zh, en]) => {
            const v = p.profiles[key];
            const missing = p.issues.some((i) => i.role === key && i.blocking);
            return (
              <div key={key}>
                <span>{sameProfile(v, p.profiles[other]) ? t(zh, en) : roleName(key, isEn)}</span>
                <strong title={v?.model} data-missing={missing}>
                  {missing ? t('不可用', 'Unavailable') : model(v)}
                </strong>
                {!missing && <small>{effortName(v?.effort, isEn)}</small>}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  function tile(p: PresetPreview, key: ProfileRole) {
    const profile = p.profiles[key];
    const old = list?.current[key];
    const issue = p.issues.find((i) => i.role === key && i.blocking);
    const changed = diff && p.changes.includes(key);
    const grouped = !expanded && sameProfile(p.profiles.plan, p.profiles.architecture);
    return (
      <div
        className="mp-role"
        key={key}
        data-changed={changed}
        data-blocked={!!issue}
        data-role={key}
      >
        <div>
          <strong>{roleName(key, isEn, grouped)}</strong>
          <small>{channel(profile)}</small>
        </div>
        <div>
          {changed && (
            <del>
              {channel(old)} · {model(old)} · {effortName(old?.effort, isEn)}
            </del>
          )}
          <strong title={profile?.model}>{model(profile)}</strong>
          <small>
            {issue ? t('需检查配置', 'Check settings') : effortName(profile?.effort, isEn)}
          </small>
        </div>
      </div>
    );
  }
  const errors = (p: PresetPreview) => [
    ...new Set(p.issues.filter((i) => i.blocking).map((i) => t(i.message, i.messageEn))),
  ];
  const hints = [
    ...new Set(selected?.issues.filter((i) => !i.blocking).map((i) => t(i.message, i.messageEn))),
  ];
  return (
    <section
      className="matter-settings-card matter-presets"
      data-testid="matter-presets"
      ref={anchor}
      aria-busy={loading}
    >
      <div className="mp-head">
        <div>
          <strong>
            {renderAdjustments
              ? t('协作模型与岗位配置', 'Collaboration models and roles')
              : t('协作模型搭配', 'Collaboration models')}
          </strong>
          <p>
            {t(
              '决定后续新建事项的主控与子会话各自用什么模型。已有会话和普通聊天不变。',
              'Choose models for new coordinators and delegated sessions. Existing sessions and chats stay unchanged.',
            )}
          </p>
        </div>
        {list && (
          <span
            className="mp-status"
            data-kind={active ? 'active' : manual ? 'manual' : 'auto'}
            data-testid="preset-status"
          >
            {active
              ? isEn
                ? 'Active · ' + name(active)
                : '当前生效：' + name(active)
              : manual
                ? t('当前：已自定义微调', 'Current · Manual adjustments')
                : t('当前：默认自动路由', 'Current · Automatic routing')}
          </span>
        )}
      </div>
      {devices && devices.length > 1 && (
        <div className="mp-device">
          {t('校验设备', 'Check device')}
          <PierSelect
            ariaLabel={t('校验设备', 'Check device')}
            value={device}
            disabled={busy}
            options={[
              { value: '', label: t('本机', 'Local device') },
              ...devices.map((d) => ({
                value: d.id,
                label: d.name,
                disabled: !d.online,
                badge: !d.online ? t('离线', 'Offline') : undefined,
              })),
            ]}
            onChange={(id) => {
              setLoading(true);
              setDevice(id);
              setProviders({});
              setChoice('');
              setNotice('');
              setDiff(false);
            }}
          />
        </div>
      )}
      {error && (
        <div role="alert" className="mp-error">
          {error}{' '}
          <button className="mp-link" type="button" onClick={() => reload((n) => n + 1)}>
            {t('重新检测', 'Recheck')}
          </button>
        </div>
      )}
      {!list && loading && <span role="status">{t('正在读取模型…', 'Loading models…')}</span>}
      {list && selected && (
        <>
          {(notice || list.undo || hasProfiles) && (
            <div className="mp-notice mp-between" role="status">
              <span>
                {notice ||
                  t(
                    '后续新建的协作任务将按当前分工运行。',
                    'New tasks will use the active assignments.',
                  )}
              </span>
              {hasProfiles && (
                <button
                  type="button"
                  className="mp-link"
                  disabled={locked}
                  onClick={() => void apply('automatic')}
                >
                  {t('恢复全部自动路由', 'Reset all to automatic routing')}
                </button>
              )}
              {list.undo && (
                <button
                  type="button"
                  className="mp-link"
                  disabled={locked || list.undo.status !== 'ready'}
                  onClick={() => void apply(list.undo!)}
                >
                  {t('撤销上次切换', 'Undo last switch')}
                </button>
              )}
              {list.undo && list.undo.status !== 'ready' && (
                <span className="mp-error">{errors(list.undo).join(' ')}</span>
              )}
            </div>
          )}
          <section className="mp-group" aria-label={officialTitle}>
            <header>
              <div className="mp-between">
                <h3>{officialTitle}</h3>
                {Array.from(refs, ([url, date]) => (
                  <a
                    key={url}
                    className="mp-link"
                    href={url}
                    title={date}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('选型依据', 'Selection guide')} ↗
                  </a>
                ))}
              </div>
              <small>
                {loading
                  ? t('正在更新模型…', 'Updating models…')
                  : t(
                      '下方 4 套方案会按所选通道自动匹配模型。',
                      'The four presets below use models from the selected providers.',
                    )}
              </small>
            </header>
            <Sources
              {...{ list, official, isEn, providers, busy }}
              choose={(agent, id) => {
                setChoice(selected.id);
                setNotice('');
                setLoading(true);
                const next = { ...providers };
                if (id) next[agent] = id;
                else delete next[agent];
                setProviders(next);
              }}
            />
            <div className="mp-grid">{official.map(card)}</div>
          </section>
          <section className="mp-group" aria-label={customTitle}>
            <header>
              <h3>
                {customTitle} ({custom.length})
              </h3>
              <small>
                {t(
                  '每套方案独立保存运行时和通道，可自由混搭 Agy、Codex、Claude 等。',
                  'Each preset saves its own runtimes and providers. Mix Agy, Codex, Claude and more.',
                )}
              </small>
            </header>
            <div className="mp-grid">
              {custom.map(card)}
              <button
                type="button"
                disabled={locked}
                className="mp-add"
                aria-label={t('新建自定义方案', 'New custom preset')}
                onClick={() =>
                  setEditor({
                    name: '',
                    source: t('空白新建', 'Blank preset'),
                    profiles: {},
                    apply: false,
                  })
                }
              >
                <span>
                  <Icon name="plus" size={18} />
                </span>
                <strong>{t('新建自定义方案', 'New custom preset')}</strong>
                <small>
                  {t(
                    '从空白配置开始，按岗位自由选择运行时与模型',
                    'Start with automatic routing for every role.',
                  )}
                </small>
              </button>
            </div>
          </section>
          {selected.status !== 'ready' && (
            <div className="mp-error mp-between" role="alert">
              <span>{errors(selected).join(' ')}</span>
              <button
                type="button"
                className="mp-link"
                disabled={loading}
                onClick={() => reload((n) => n + 1)}
              >
                {t('重新检测', 'Recheck')}
              </button>
            </div>
          )}
          <div className="mp-box mp-details">
            <div className="mp-between">
              <strong>
                {isEn
                  ? name(selected) + ' · Role assignments'
                  : '「' + name(selected) + '」岗位分工明细'}
              </strong>
              <div className="mp-tools">
                {tools(selected)}
                {!!selected.changes.length && (
                  <button
                    type="button"
                    className="mp-link"
                    aria-pressed={diff}
                    onClick={() => setDiff(!diff)}
                  >
                    {diff ? t('隐藏对比', 'Hide changes') : t('变更对比', 'Compare changes')}
                  </button>
                )}
              </div>
            </div>
            <div className="mp-grid">
              {(expanded ? allRoles : coreRoles).map((k) => tile(selected, k))}
            </div>
            <div className="mp-between mp-aux">
              <small>
                {expanded
                  ? t('已展示全部 10 个岗位', 'Showing all 10 roles')
                  : t('另有 6 个岗位可查看', '6 more roles')}
              </small>
              <button
                type="button"
                className="mp-link"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded
                  ? t('收起辅助岗位 ▴', 'Show less ▴')
                  : t('展开全部岗位 ▾', 'Show all roles ▾')}
              </button>
            </div>
          </div>
          {hints.length > 0 && (
            <div className="mp-hints">
              {hints.map((h) => (
                <small key={h}>{h}</small>
              ))}
            </div>
          )}
          {dirty && (
            <small>
              {t('请先保存页面上未提交的微调。', 'Save your role adjustments before switching.')}
            </small>
          )}
          <div className="mp-between mp-action">
            <div className="mp-tools">
              <button
                type="button"
                className="btn primary"
                disabled={locked || selected.status !== 'ready' || live(selected)}
                onClick={() => void apply(selected)}
              >
                {live(selected)
                  ? t('✓ 已是当前生效方案', '✓ Active preset')
                  : isEn
                    ? 'Apply “' + name(selected) + '”'
                    : '应用「' + name(selected) + '」'}
              </button>
              {manual && (
                <button
                  type="button"
                  className="btn"
                  disabled={locked}
                  onClick={() =>
                    setEditor({
                      source: t('来自当前手动微调', 'Current adjustments'),
                      name: t('我的手调搭配', 'My settings'),
                      profiles: list.current,
                      apply: false,
                    })
                  }
                >
                  {t('把当前手调存为卡片', 'Save current adjustments')}
                </button>
              )}
            </div>
            <small>{t('切换方案后可撤销上一步', 'You can undo the last switch.')}</small>
          </div>
          {editor && (
            <PresetEditor
              {...{ client, list, isEn }}
              device={device || undefined}
              draft={editor}
              close={() => setEditor(undefined)}
              saved={finished}
            />
          )}
        </>
      )}
      {renderAdjustments?.(active && name(active))}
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
