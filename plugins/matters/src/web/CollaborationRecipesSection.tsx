import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import type {
  PierGenericWebSlotContext,
  PierQuickConfigSectionContext,
  PierWebPluginHost,
  PierWebSlotMountHandle,
} from '@ai-pier/core/plugin';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { MattersClient } from '../client.ts';
import type { PresetList, PresetPreview, RecommendedPresetGroup } from '../dispatch-presets.ts';
import { summarizeTwoTierProfiles, type CollaborationRecipeOption } from '../preset-tiers.ts';
import type { MatterSettings } from '../model.ts';
import {
  OfficialRecipesDisclosure,
  ProviderQuickGroups,
  RecipeCard,
  TierRow,
} from './CollaborationRecipeCard.tsx';
import {
  CollaborationRecipeEditor,
  LinkedRecipeConfirmDialog,
  type RecipeEditorDraft,
} from './CollaborationRecipeEditor.tsx';
import { Icon } from './Icon.tsx';
import { presetDescription, presetName } from './preset-ui.ts';
import { RoleAdjustmentsDrawer } from './RoleAdjustmentsDrawer.tsx';

function isForbidden(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { status?: unknown; code?: unknown; message?: unknown };
  if (candidate.status === 403 || candidate.code === 'forbidden') return true;
  return typeof candidate.message === 'string' && /403|forbidden|仅管理员/i.test(candidate.message);
}

export function CollaborationRecipesSection({
  client,
  ctx,
  onWorkspaceChanged,
}: {
  client: MattersClient;
  ctx: PierQuickConfigSectionContext;
  onWorkspaceChanged: () => void;
}) {
  const { isEn, locale, theme, devices, mountExecutionPicker, mountSlot } = ctx;
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const [device, setDevice] = useState('');
  const [list, setList] = useState<PresetList>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [rolesOpen, setRolesOpen] = useState(false);
  const [officialOpen, setOfficialOpen] = useState(false);
  const [editor, setEditor] = useState<RecipeEditorDraft>();
  const [confirmAction, setConfirmAction] = useState<{
    action: 'edit' | 'delete';
    preset: PresetPreview;
  }>();
  const [linkedFallbackId, setLinkedFallbackId] = useState<string | undefined>();

  const footerSlotRef = useRef<HTMLDivElement>(null);
  const footerHandleRef = useRef<PierWebSlotMountHandle<PierGenericWebSlotContext> | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setForbidden(false);
    client
      .listDispatchPresets(device || undefined, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setList(data);
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (isForbidden(err)) setForbidden(true);
        else setError(err instanceof Error ? err.message : t('加载协作方案失败', 'Failed to load'));
        setLoading(false);
      });
    return () => controller.abort();
  }, [client, device, revision]);

  const handleLinkedChange = useCallback((id: string | undefined) => {
    setLinkedFallbackId(id || undefined);
  }, []);

  const currentSummary = useMemo(
    () => list?.currentSummary ?? summarizeTwoTierProfiles(list?.current ?? {}),
    [list],
  );
  const activeRecipe = useMemo(() => list?.presets.find((p) => p.id === list.activeId), [list]);
  const recommendedGroups: RecommendedPresetGroup[] = list?.recommendedGroups ?? [];
  const customPresets = useMemo(
    () => list?.presets.filter((p) => p.source === 'custom') ?? [],
    [list],
  );
  const officialPresets = useMemo(
    () => list?.presets.filter((p) => p.source === 'official') ?? [],
    [list],
  );

  const recipeOptions = useMemo<CollaborationRecipeOption[]>(() => {
    if (!list) return [];
    const ordered = [
      ...recommendedGroups.flatMap((g) => g.presets),
      ...customPresets,
      ...officialPresets,
    ];
    return ordered.map((p) => ({
      id: p.id,
      name: presetName(p, isEn),
      source: p.source === 'recommended' || p.source === 'custom' ? p.source : 'official',
      ...(p.lead ? { lead: p.lead } : {}),
      ...(p.worker ? { worker: p.worker } : {}),
      ...(p.trustDomain ? { trustDomain: p.trustDomain } : {}),
    }));
  }, [list, recommendedGroups, customPresets, officialPresets, isEn]);

  const footerContext = useMemo<PierGenericWebSlotContext>(
    () => ({
      isEn,
      locale,
      theme,
      payload: {
        activeRecipeId: activeRecipe?.id,
        activeRecipeName: activeRecipe ? presetName(activeRecipe, isEn) : undefined,
        activeLead: currentSummary.lead,
        activeWorker: currentSummary.worker,
        recipes: recipeOptions,
        onLinkedRecipeChange: handleLinkedChange,
      },
    }),
    [isEn, locale, theme, activeRecipe, currentSummary, recipeOptions, handleLinkedChange],
  );

  const latestFooterCtxRef = useRef(footerContext);
  latestFooterCtxRef.current = footerContext;
  const hasList = Boolean(list);

  useLayoutEffect(() => {
    const el = footerSlotRef.current;
    if (!el || !mountSlot || !hasList) return;
    const handle = mountSlot('collaboration-recipe.footer', el, latestFooterCtxRef.current);
    footerHandleRef.current = handle;
    return () => {
      handle.dispose();
      footerHandleRef.current = null;
    };
  }, [mountSlot, hasList]);

  useLayoutEffect(() => {
    footerHandleRef.current?.update(footerContext);
  }, [footerContext]);

  const hasCurrentProfiles = Boolean(
    currentSummary.lead || currentSummary.worker || Object.keys(list?.current ?? {}).length > 0,
  );
  const heroTitle = activeRecipe
    ? presetName(activeRecipe, isEn)
    : hasCurrentProfiles
      ? t('自定义搭配', 'Custom setup')
      : t('默认自动路由', 'Automatic routing');

  const isLive = (p: PresetPreview) => Boolean(activeRecipe?.id === p.id && !p.changes.length);

  function finishAction(message: string, settingsChanged: boolean) {
    setEditor(undefined);
    setConfirmAction(undefined);
    setNotice(message);
    setError('');
    setRevision((n) => n + 1);
    if (settingsChanged) onWorkspaceChanged();
  }

  async function applyPreset(preset: PresetPreview) {
    if (!list || busy || preset.status !== 'ready') return;
    setBusy(true);
    setError('');
    try {
      await client.applyDispatchPreset({
        id: preset.id,
        providers: preset.providers,
        deviceId: device || undefined,
        token: preset.token,
        confirm: true,
      });
      finishAction(
        preset.source === 'undo'
          ? t('已撤销上次切换。', 'Undid the last switch.')
          : isEn
            ? `Switched active recipe to “${presetName(preset, true)}”.`
            : `已切换主力方案为「${presetName(preset, false)}」。`,
        true,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : t('应用方案失败', 'Failed to apply recipe'));
    } finally {
      setBusy(false);
    }
  }

  async function deletePreset(preset: PresetPreview) {
    if (!list || busy) return;
    setBusy(true);
    setError('');
    try {
      await client.editDispatchPreset({
        action: 'delete',
        id: preset.id,
        version: list.version,
      });
      finishAction(t('方案已删除，当前主力配置不受影响。', 'Recipe deleted.'), false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('删除方案失败', 'Failed to delete recipe'));
    } finally {
      setBusy(false);
    }
  }

  function openEditorFor(preset: PresetPreview, asCopy: boolean) {
    const title = presetName(preset, isEn);
    setEditor({
      id: asCopy ? undefined : preset.id,
      sourceLabel: asCopy
        ? isEn
          ? `Copy of ${title}`
          : `复制自「${title}」`
        : t('自定义方案', 'Custom recipe'),
      name: asCopy ? title.slice(0, 56) + t(' · 副本', ' copy') : title,
      description: presetDescription(preset, isEn),
      profiles: preset.profiles,
      apply: !asCopy && isLive(preset),
    });
  }

  function requestEdit(preset: PresetPreview) {
    if (preset.id === linkedFallbackId) {
      setConfirmAction({ action: 'edit', preset });
      return;
    }
    openEditorFor(preset, false);
  }

  function openGroupSettings(group: RecommendedPresetGroup) {
    if (group.settingsPluginId) ctx.openPluginSettings(group.settingsPluginId);
    else if (group.settingsViewId) ctx.openWorkspaceView(group.settingsViewId);
  }

  if (forbidden) {
    return (
      <p className="cr-status-line" role="status" data-testid="cr-forbidden">
        {t(
          '仅工作区管理员可查看与修改协作方案。',
          'Only workspace administrators can view and edit collaboration recipes.',
        )}
      </p>
    );
  }

  if (loading && !list) {
    return (
      <p className="cr-status-line" role="status" data-testid="cr-loading">
        {t('正在读取协作方案…', 'Loading collaboration recipes…')}
      </p>
    );
  }

  return (
    <div
      className="cr-root"
      data-testid="collaboration-recipes-section"
      aria-busy={loading || busy}
    >
      <div className="cr-toolbar">
        <div className="cr-toolbar-left">
          <span className="cr-section-kicker">{t('当前主力方案', 'Active recipe')}</span>
          {devices.length > 1 && (
            <div className="cr-device-select">
              <PierSelect
                ariaLabel={t('目标设备', 'Target device')}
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
                  setDevice(id);
                  setNotice('');
                }}
              />
            </div>
          )}
        </div>
        <div className="cr-toolbar-actions">
          {list?.undo && (
            <button
              type="button"
              className="cr-secondary-btn"
              data-testid="cr-undo-btn"
              disabled={busy || list.undo.status !== 'ready'}
              onClick={() => void applyPreset(list.undo!)}
            >
              <Icon name="restore" size={14} />
              <span>{t('撤销', 'Undo')}</span>
            </button>
          )}
          <button
            type="button"
            className="cr-create-btn"
            data-testid="cr-new-recipe-btn"
            disabled={busy || !list}
            onClick={() =>
              setEditor({
                sourceLabel: t('2 档自建', '2-tier custom'),
                name: '',
                profiles: {},
                apply: false,
              })
            }
          >
            <Icon name="plus" size={14} />
            <span>{t('自建方案', 'New recipe')}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="cr-error" role="alert" data-testid="cr-error-banner">
          <span>{error}</span>
          <button type="button" className="cr-link-btn" onClick={() => setRevision((n) => n + 1)}>
            {t('重试', 'Retry')}
          </button>
        </div>
      )}

      {notice && (
        <div className="cr-notice" role="status" data-testid="cr-notice-banner">
          <span>{notice}</span>
        </div>
      )}

      {list && (
        <>
          <section
            className={'cr-hero-card' + (hasCurrentProfiles ? ' is-active' : '')}
            data-testid="cr-active-hero"
          >
            <div className="cr-hero-head">
              <div className="cr-hero-title-wrap">
                <span
                  className={'cr-live-dot' + (hasCurrentProfiles ? ' is-live' : '')}
                  aria-hidden="true"
                />
                <strong className="cr-hero-title" data-testid="cr-active-title">
                  {heroTitle}
                </strong>
                {currentSummary.hasRoleOverrides && (
                  <span className="cr-pill-muted">{t('含按岗细调', 'Role overrides')}</span>
                )}
              </div>
              <span
                className={'cr-active-badge' + (hasCurrentProfiles ? ' is-live' : '')}
                data-testid="cr-active-badge"
              >
                {hasCurrentProfiles ? t('✓ 生效中', '✓ Active') : t('自动', 'Auto')}
              </span>
            </div>

            <div className="cr-hero-tiers">
              <TierRow
                label={t('主控', 'Lead')}
                slot={currentSummary.lead}
                channels={list.channels}
                isEn={isEn}
                testId="cr-active-lead-row"
              />
              <TierRow
                label={t('干活', 'Worker')}
                slot={currentSummary.worker}
                channels={list.channels}
                isEn={isEn}
                testId="cr-active-worker-row"
              />
            </div>

            <div className="cr-hero-foot">
              <span className="cr-muted">
                {t(
                  '后续新建事项主控与干活子会话默认使用此搭配',
                  'Used by default for new coordinators and delegated workers',
                )}
              </span>
              <button
                type="button"
                className="cr-disclosure-btn"
                data-testid="cr-role-adjustments-toggle"
                aria-expanded={rolesOpen}
                onClick={() => setRolesOpen((prev) => !prev)}
              >
                <span>
                  {rolesOpen
                    ? t('收起按岗细调 ▾', 'Hide role adjustments ▾')
                    : t('按岗细调 ▸', 'Fine-tune by role ▸')}
                </span>
              </button>
            </div>

            {rolesOpen && (
              <RoleAdjustmentsDrawer
                client={client}
                isEn={isEn}
                revision={revision}
                mountExecutionPicker={mountExecutionPicker}
                onSaved={(_saved: MatterSettings) => {
                  finishAction(t('已保存 10 岗细调配置。', 'Saved 10-role adjustments.'), true);
                }}
              />
            )}

            <div
              ref={footerSlotRef}
              className="cr-footer-slot"
              data-testid="collaboration-recipe-footer-slot"
            />
          </section>

          <ProviderQuickGroups
            groups={recommendedGroups}
            channels={list.channels}
            isEn={isEn}
            busy={busy}
            linkedFallbackId={linkedFallbackId}
            isLive={isLive}
            onApply={(preset) => void applyPreset(preset)}
            onCopy={(preset) => openEditorFor(preset, true)}
            onOpenSettings={openGroupSettings}
          />

          <section className="cr-group-block" data-testid="cr-my-recipes-group">
            <div className="cr-group-head">
              <h3>
                {t('我的方案', 'My Recipes')} ({customPresets.length})
              </h3>
            </div>
            {customPresets.length === 0 ? (
              <div className="cr-empty-box" data-testid="cr-my-recipes-empty">
                <span>
                  {t(
                    '还没有自建方案。点击右上角「+ 自建方案」自由组合主控与干活。',
                    'No custom recipes yet. Click “+ New recipe” to combine any Lead and Worker.',
                  )}
                </span>
              </div>
            ) : (
              <div className="cr-cards-grid">
                {customPresets.map((preset) => (
                  <RecipeCard
                    key={preset.id}
                    preset={preset}
                    channels={list.channels}
                    isEn={isEn}
                    isActive={isLive(preset)}
                    isLinkedBackup={preset.id === linkedFallbackId}
                    busy={busy}
                    allowManage
                    onApply={() => void applyPreset(preset)}
                    onEdit={() => requestEdit(preset)}
                    onCopy={() => openEditorFor(preset, true)}
                    onDelete={() => setConfirmAction({ action: 'delete', preset })}
                  />
                ))}
              </div>
            )}
          </section>

          <OfficialRecipesDisclosure
            presets={officialPresets}
            channels={list.channels}
            isEn={isEn}
            open={officialOpen}
            busy={busy}
            linkedFallbackId={linkedFallbackId}
            isLive={isLive}
            onToggle={() => setOfficialOpen((prev) => !prev)}
            onApply={(preset) => void applyPreset(preset)}
            onCopy={(preset) => openEditorFor(preset, true)}
          />

          {editor && (
            <CollaborationRecipeEditor
              client={client}
              list={list}
              isEn={isEn}
              device={device || undefined}
              draft={editor}
              mountExecutionPicker={mountExecutionPicker}
              onClose={() => setEditor(undefined)}
              onSaved={(_id, settings) => {
                finishAction(
                  settings
                    ? t('方案已保存并生效。', 'Recipe saved and activated.')
                    : t('方案已保存。', 'Recipe saved.'),
                  Boolean(settings),
                );
              }}
            />
          )}

          {confirmAction && (
            <LinkedRecipeConfirmDialog
              isEn={isEn}
              action={confirmAction.action}
              recipeName={presetName(confirmAction.preset, isEn)}
              isLinkedBackup={confirmAction.preset.id === linkedFallbackId}
              busy={busy}
              onCancel={() => setConfirmAction(undefined)}
              onConfirm={() => {
                const { action, preset } = confirmAction;
                if (action === 'edit') {
                  setConfirmAction(undefined);
                  openEditorFor(preset, false);
                } else {
                  void deletePreset(preset);
                }
              }}
            />
          )}
        </>
      )}
    </div>
  );
}

export function registerCollaborationRecipesQuickConfig(
  host: PierWebPluginHost,
  deps: {
    client: MattersClient;
    cache: QueryClient;
    refreshWorkspaceNow: () => Promise<void>;
  },
): (() => void) | undefined {
  return host.registerQuickConfigSection?.({
    id: 'collaboration-recipes',
    order: 200,
    icon: 'layers',
    title: { zh: '协作方案', en: 'Collaboration Recipes' },
    summary: {
      zh: '主控与干活 2 档极简搭配，一键切换与撤销',
      en: '2-tier Lead & Worker recipes with one-click switch and undo',
    },
    onOpenFullSettings: (ctx) => ctx.openPluginSettings('matters'),
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Plugin render failed', 'collaboration-recipes'),
      });
      function render(nextCtx: PierQuickConfigSectionContext) {
        root.render(
          <QueryClientProvider client={deps.cache}>
            <CollaborationRecipesSection
              client={deps.client}
              ctx={nextCtx}
              onWorkspaceChanged={() => void deps.refreshWorkspaceNow()}
            />
          </QueryClientProvider>,
        );
      }
      render(initialCtx);
      return {
        update: render,
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });
}
