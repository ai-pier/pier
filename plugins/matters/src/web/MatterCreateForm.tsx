import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  matterLimits,
  type BootstrapMatterResult,
  type Matter,
  type MatterDefaultPermissionMode,
} from '../model.ts';
import {
  COORDINATOR_COLDSTART_PREVIEW_EN,
  COORDINATOR_COLDSTART_PREVIEW_ZH,
} from '../cold-start.ts';
import { localizeText, type MatterStarterTemplate } from '../starter-templates.ts';
import type { MattersClient } from '../client.ts';
import { Icon } from './Icon.tsx';
import { MatterBootstrapSection } from './MatterBootstrapSection.tsx';
import { MatterCreateAdvancedSection } from './MatterCreateAdvancedSection.tsx';
import {
  MatterPermissionRecommendCallout,
  type WorkspaceJsonRequester,
} from './MatterPermissionRecommendCallout.tsx';
import { MatterQuickCreateAssist } from './MatterQuickCreateAssist.tsx';
import {
  MatterStarterPicker,
  toInitialMemoriesPayload,
  type EditableTemplateMemory,
} from './MatterStarterPicker.tsx';
import { deriveCreateLaunchDefaults, matterTitlePath } from './matter-create-helpers.ts';

export interface MatterCreateFormProps {
  client: MattersClient;
  matters: readonly Matter[];
  sessions: readonly Session[];
  selectedSessionId?: string;
  runtimes: readonly RuntimeSource[];
  coordinatorAgent?: string;
  isEn: boolean;
  isAdmin?: boolean;
  hostRequest?: WorkspaceJsonRequester;
  createParentId?: string | null;
  error: string;
  onError(message: string): void;
  onClose(): void;
  onCreated(matterId: string): void;
  onBootstrapped?(result: BootstrapMatterResult): void | Promise<void>;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onOpenImportGroups?(): void;
  onInvalidate(): void;
}

export function MatterCreateForm({
  client,
  matters,
  sessions,
  selectedSessionId,
  runtimes,
  coordinatorAgent,
  isEn,
  isAdmin,
  hostRequest,
  createParentId,
  error,
  onError,
  onClose,
  onCreated,
  onBootstrapped,
  onAssist,
  onOpenImportGroups,
  onInvalidate,
}: MatterCreateFormProps) {
  const manualFormId = useId();
  const { currentSession, agentOptions, defaultAgent, defaultCwd, recentCwds } = useMemo(
    () => deriveCreateLaunchDefaults(sessions, selectedSessionId, runtimes),
    [sessions, selectedSessionId, runtimes],
  );

  const [newTitle, setNewTitle] = useState('');
  const [newSummary, setNewSummary] = useState('');
  const [newParentId, setNewParentId] = useState<string>(createParentId ?? '');
  const [newMaxRounds, setNewMaxRounds] = useState<number>(matterLimits.defaultMaxAutoRounds);
  const [newAutoWake, setNewAutoWake] = useState(true);
  const [newPermissionMode, setNewPermissionMode] = useState<MatterDefaultPermissionMode | ''>('');
  const [newCallbackBatchWindowMs, setNewCallbackBatchWindowMs] = useState<number | undefined>(
    undefined,
  );
  const [newStallTimeoutMs, setNewStallTimeoutMs] = useState<number | undefined>(undefined);
  const [launchCoordinator, setLaunchCoordinator] = useState(false);
  const [launchPrompt, setLaunchPrompt] = useState('');
  const [launchAgent, setLaunchAgent] = useState('');
  const presetLabel = agentOptions.find((option) => option.id === coordinatorAgent)?.label;
  const showAutomatic = Boolean(coordinatorAgent) || !isAdmin;
  const automaticLabel = coordinatorAgent
    ? (isEn ? 'Lead preset · ' : '主控预设 · ') + (presetLabel ?? coordinatorAgent)
    : isEn
      ? 'Automatic'
      : '自动选择';
  const [launchCwd, setLaunchCwd] = useState(defaultCwd);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [templateMemories, setTemplateMemories] = useState<EditableTemplateMemory[]>([]);
  const lastTemplateSummaryRef = useRef<string | null>(null);
  const lastTemplatePromptRef = useRef<string | null>(null);

  const locale = isEn ? 'en' : 'zh';
  const templatesQuery = useQuery({
    queryKey: ['matters-starter-templates'],
    queryFn: ({ signal }) =>
      typeof client.listTemplates === 'function' ? client.listTemplates({ signal }) : [],
    staleTime: 60_000,
    retry: false,
  });
  const activePluginsQuery = useQuery({
    queryKey: ['matters-active-plugins'],
    queryFn: async ({ signal }): Promise<string[] | null> => {
      if (typeof client.listActivePluginIds !== 'function') return null;
      try {
        return await client.listActivePluginIds({ signal });
      } catch (err) {
        console.warn('[matters] failed to inspect active plugins for starter template badges', err);
        return null;
      }
    },
    staleTime: 60_000,
    retry: false,
  });
  useEffect(() => {
    if (templatesQuery.isError && templatesQuery.error) {
      console.warn('[matters] failed to load starter templates', templatesQuery.error);
    }
  }, [templatesQuery.isError, templatesQuery.error]);
  const templates = templatesQuery.data ?? [];
  const activePluginIds = useMemo(
    () => (Array.isArray(activePluginsQuery.data) ? new Set(activePluginsQuery.data) : undefined),
    [activePluginsQuery.data],
  );
  const selectedTemplate = useMemo(
    () => (selectedTemplateId ? templates.find((t) => t.id === selectedTemplateId) : undefined),
    [templates, selectedTemplateId],
  );

  function buildEditableMemories(tpl: MatterStarterTemplate): EditableTemplateMemory[] {
    return tpl.memorySkeletons.map((skeleton) => ({
      key: skeleton.key,
      title: localizeText(skeleton.title, locale),
      content: localizeText(skeleton.content, locale),
    }));
  }

  function handleSelectTemplate(next: MatterStarterTemplate | null) {
    if (!next) {
      setSelectedTemplateId(null);
      setTemplateMemories([]);
      if (
        lastTemplateSummaryRef.current !== null &&
        newSummary === lastTemplateSummaryRef.current
      ) {
        setNewSummary('');
      }
      if (
        lastTemplatePromptRef.current !== null &&
        launchPrompt === lastTemplatePromptRef.current
      ) {
        setLaunchPrompt('');
        setLaunchCoordinator(false);
      }
      lastTemplateSummaryRef.current = null;
      lastTemplatePromptRef.current = null;
      setNewMaxRounds(matterLimits.defaultMaxAutoRounds);
      setNewAutoWake(true);
      setNewPermissionMode('');
      setNewCallbackBatchWindowMs(undefined);
      setNewStallTimeoutMs(undefined);
      return;
    }

    const nextSummary = localizeText(next.subtitle, locale);
    const nextPrompt = localizeText(next.starterPrompt, locale);
    const shouldReplaceSummary =
      !newSummary.trim() ||
      (lastTemplateSummaryRef.current !== null && newSummary === lastTemplateSummaryRef.current);
    const shouldReplacePrompt =
      !launchPrompt.trim() ||
      (lastTemplatePromptRef.current !== null && launchPrompt === lastTemplatePromptRef.current);

    setSelectedTemplateId(next.id);
    setTemplateMemories(buildEditableMemories(next));
    if (shouldReplaceSummary) {
      setNewSummary(nextSummary);
    }
    if (shouldReplacePrompt) {
      setLaunchPrompt(nextPrompt);
    }
    lastTemplateSummaryRef.current = nextSummary;
    lastTemplatePromptRef.current = nextPrompt;
    setLaunchCoordinator(true);
    setNewMaxRounds(next.defaultPolicy.defaultMaxAutoRounds ?? matterLimits.defaultMaxAutoRounds);
    setNewAutoWake(next.defaultPolicy.autoWakeSupervisors ?? true);
    setNewPermissionMode(next.defaultPolicy.defaultPermissionMode ?? '');
    setNewCallbackBatchWindowMs(next.defaultPolicy.callbackBatchWindowMs ?? undefined);
    setNewStallTimeoutMs(next.defaultPolicy.defaultStallTimeoutMs ?? undefined);
  }

  useEffect(() => {
    if (!selectedTemplate) return;
    const nextSummary = localizeText(selectedTemplate.subtitle, locale);
    const nextPrompt = localizeText(selectedTemplate.starterPrompt, locale);
    if (lastTemplateSummaryRef.current !== null && newSummary === lastTemplateSummaryRef.current) {
      setNewSummary(nextSummary);
    }
    if (lastTemplatePromptRef.current !== null && launchPrompt === lastTemplatePromptRef.current) {
      setLaunchPrompt(nextPrompt);
    }
    lastTemplateSummaryRef.current = nextSummary;
    lastTemplatePromptRef.current = nextPrompt;
    setTemplateMemories((prev) =>
      prev.map((item) => {
        const skeleton = selectedTemplate.memorySkeletons.find((s) => s.key === item.key);
        if (!skeleton) return item;
        return {
          ...item,
          title: item.customTitle ? item.title : localizeText(skeleton.title, locale),
          content: item.customContent ? item.content : localizeText(skeleton.content, locale),
        };
      }),
    );
  }, [locale, selectedTemplate?.id]);

  useEffect(() => setNewParentId(createParentId ?? ''), [createParentId]);
  useEffect(() => {
    if (!launchCwd && defaultCwd) setLaunchCwd(defaultCwd);
  }, [defaultCwd, launchCwd]);

  const activeMatters = useMemo(() => matters.filter((m) => m.status === 'active'), [matters]);
  const selectedParent = useMemo(
    () => (newParentId ? matters.find((m) => m.id === newParentId) : undefined),
    [matters, newParentId],
  );
  // Only expose an explicitly selected session to quick-assist (never fall back to sessions[0]).
  const explicitSelectedSession = useMemo(
    () => (selectedSessionId ? sessions.find((s) => s.id === selectedSessionId) : undefined),
    [sessions, selectedSessionId],
  );

  const createMutation = useMutation({
    mutationFn: () => {
      const trimmedPrompt = launchPrompt.trim();
      const trimmedCwd = launchCwd.trim();
      const inheritedDeviceId =
        launchCoordinator &&
        currentSession?.device?.id &&
        (launchAgent || defaultAgent) === currentSession.agent &&
        trimmedCwd === (currentSession.cwd ?? '')
          ? currentSession.device.id
          : undefined;
      return client.bootstrapMatter({
        title: newTitle.trim(),
        ...(selectedTemplate && {
          templateId: selectedTemplate.id,
          locale,
          initialMemories: toInitialMemoriesPayload(templateMemories),
        }),
        parentId: newParentId || null,
        summary: newSummary.trim() || undefined,
        policy: {
          defaultMaxAutoRounds: newMaxRounds,
          autoWakeSupervisors: newAutoWake,
          ...(newPermissionMode && { defaultPermissionMode: newPermissionMode }),
          ...(newCallbackBatchWindowMs !== undefined && {
            callbackBatchWindowMs: newCallbackBatchWindowMs,
          }),
          ...(newStallTimeoutMs !== undefined && {
            defaultStallTimeoutMs: newStallTimeoutMs,
          }),
        },
        ...(launchCoordinator && {
          ...(trimmedPrompt ? { prompt: trimmedPrompt } : { launchCoordinator: true, locale }),
          ...(launchAgent
            ? { agent: launchAgent }
            : defaultAgent && { fallbackAgent: defaultAgent }),
          cwd: trimmedCwd,
          ...(inheritedDeviceId && { deviceId: inheritedDeviceId }),
        }),
      });
    },
    onSuccess: async (result) => {
      onError('');
      setNewTitle('');
      setNewSummary('');
      setNewPermissionMode('');
      setNewCallbackBatchWindowMs(undefined);
      setNewStallTimeoutMs(undefined);
      setLaunchCoordinator(false);
      setLaunchPrompt('');
      setLaunchAgent('');
      setSelectedTemplateId(null);
      setTemplateMemories([]);
      lastTemplateSummaryRef.current = null;
      lastTemplatePromptRef.current = null;
      onInvalidate();
      if (result.coordinatorSessionId && onBootstrapped) {
        await onBootstrapped(result);
      } else {
        onCreated(result.matter.id);
      }
    },
    onError: (err) =>
      onError(err instanceof Error ? err.message : isEn ? 'Operation failed' : '操作失败'),
  });

  const canSubmit = Boolean(
    newTitle.trim() && (!launchCoordinator || launchCwd.trim()) && !createMutation.isPending,
  );

  return (
    <div className="matter-create-form">
      <div className="matter-create-scroll">
        {onOpenImportGroups && (
          <div className="matter-create-import-entry">
            <span>
              {isEn
                ? 'Already organized sessions in Codex?'
                : '已在 Codex 等运行时按分组整理过会话？'}
            </span>
            <button
              type="button"
              className="matter-create-import-entry-btn"
              data-testid="matter-create-import-groups-btn"
              onClick={onOpenImportGroups}
            >
              <Icon name="layers" size={12} />
              <span>{isEn ? 'Import local groups' : '导入本地分组'}</span>
            </button>
          </div>
        )}
        {onAssist && (
          <>
            <MatterQuickCreateAssist
              isEn={isEn}
              selectedParentId={selectedParent?.id}
              selectedParentPath={
                selectedParent ? matterTitlePath(matters, selectedParent) : undefined
              }
              selectedSessionId={explicitSelectedSession?.id}
              selectedSessionTitle={
                explicitSelectedSession
                  ? explicitSelectedSession.customTitle || explicitSelectedSession.title
                  : undefined
              }
              onAssist={onAssist}
              onClose={onClose}
            />
            <div className="matter-create-divider" role="separator">
              <span>{isEn ? 'Or fill in matter details manually' : '或手动填写事项详情'}</span>
            </div>
          </>
        )}

        <form
          id={manualFormId}
          className="matter-create-manual-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit) createMutation.mutate();
          }}
        >
          {error && (
            <p role="alert" className="problem matter-create-alert">
              {error}
            </p>
          )}

          {selectedParent && (
            <div className="matter-create-parent-crumb" data-testid="matter-create-parent-crumb">
              <Icon name="folder" size={13} />
              <span className="matter-create-parent-crumb-label">
                {isEn ? 'Parent:' : '所属上级：'}
              </span>
              <strong title={matterTitlePath(matters, selectedParent)}>
                {matterTitlePath(matters, selectedParent)}
              </strong>
            </div>
          )}

          <MatterStarterPicker
            templates={templates}
            selectedTemplateId={selectedTemplateId}
            memories={templateMemories}
            activePluginIds={activePluginIds}
            loadError={templatesQuery.isError}
            onRetryLoad={() => void templatesQuery.refetch()}
            isEn={isEn}
            onSelectTemplate={handleSelectTemplate}
            onChangeMemory={(key, patch) =>
              setTemplateMemories((prev) =>
                prev.map((item) =>
                  item.key === key
                    ? {
                        ...item,
                        ...(patch.title !== undefined && {
                          title: patch.title,
                          customTitle: true,
                        }),
                        ...(patch.content !== undefined && {
                          content: patch.content,
                          customContent: true,
                        }),
                      }
                    : item,
                ),
              )
            }
            onRemoveMemory={(key) =>
              setTemplateMemories((prev) => prev.filter((item) => item.key !== key))
            }
            onResetMemories={() => {
              if (selectedTemplate) setTemplateMemories(buildEditableMemories(selectedTemplate));
            }}
          />

          <label className="matter-create-field">
            <span className="matter-create-label">{isEn ? 'Title' : '名称'}</span>
            <input
              type="text"
              required
              maxLength={120}
              className="matter-create-title-input"
              data-testid="matter-create-title"
              placeholder={
                selectedTemplate
                  ? isEn
                    ? `e.g. ${localizeText(selectedTemplate.title, 'en')}`
                    : `例如：${localizeText(selectedTemplate.title, 'zh')}`
                  : isEn
                    ? 'e.g. Release prep / Performance tuning'
                    : '例如：发布准备 / 性能优化'
              }
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
          </label>

          <label className="matter-create-field">
            <span className="matter-create-label">
              <span>{isEn ? 'Description' : '说明'}</span>
              <span className="matter-create-optional">{isEn ? 'Optional' : '选填'}</span>
            </span>
            <textarea
              rows={2}
              maxLength={2000}
              className="matter-create-summary-input"
              data-testid="matter-create-summary"
              placeholder={
                isEn
                  ? 'Briefly note the goal or repository (optional)'
                  : '一句话说明目标或仓库（可选）'
              }
              value={newSummary}
              onChange={(e) => setNewSummary(e.target.value)}
            />
          </label>

          <MatterBootstrapSection
            isEn={isEn}
            launchCoordinator={launchCoordinator}
            launchPrompt={launchPrompt}
            launchAgent={launchAgent || (showAutomatic ? '' : defaultAgent)}
            launchCwd={launchCwd}
            agentOptions={
              showAutomatic ? [{ id: '', label: automaticLabel }, ...agentOptions] : agentOptions
            }
            recentCwds={recentCwds}
            canQuickSubmit={Boolean(canSubmit && launchCoordinator)}
            onToggleLaunch={setLaunchCoordinator}
            onPromptChange={(next) => {
              setLaunchPrompt(next);
              if (next.trim()) setLaunchCoordinator(true);
            }}
            onFillTemplate={() => {
              setLaunchCoordinator(true);
              const filled = selectedTemplate
                ? localizeText(selectedTemplate.starterPrompt, locale)
                : isEn
                  ? COORDINATOR_COLDSTART_PREVIEW_EN
                  : COORDINATOR_COLDSTART_PREVIEW_ZH;
              setLaunchPrompt(filled);
              if (selectedTemplate) {
                lastTemplatePromptRef.current = filled;
              }
            }}
            onAgentChange={setLaunchAgent}
            onCwdChange={setLaunchCwd}
            onQuickSubmit={() => createMutation.mutate()}
          />

          <MatterPermissionRecommendCallout
            isEn={isEn}
            permissionMode={newPermissionMode}
            onPermissionChange={setNewPermissionMode}
            hostRequest={hostRequest}
            isAdmin={isAdmin}
          />

          <MatterCreateAdvancedSection
            isEn={isEn}
            matters={matters}
            activeMatters={activeMatters}
            parentId={newParentId}
            selectedParentTitle={selectedParent?.title}
            permissionMode={newPermissionMode}
            maxRounds={newMaxRounds}
            autoWake={newAutoWake}
            stallTimeoutMs={newStallTimeoutMs}
            onParentChange={setNewParentId}
            onPermissionChange={setNewPermissionMode}
            onMaxRoundsChange={setNewMaxRounds}
            onAutoWakeChange={setNewAutoWake}
            onStallTimeoutChange={setNewStallTimeoutMs}
          />
        </form>
      </div>

      <div className="matter-create-footer">
        <button type="button" className="matter-create-cancel" onClick={onClose}>
          {isEn ? 'Cancel' : '取消'}
        </button>
        <button
          type="submit"
          form={manualFormId}
          className="matter-create-submit"
          data-testid="matter-create-submit"
          disabled={!canSubmit}
        >
          {createMutation.isPending
            ? launchCoordinator
              ? isEn
                ? 'Launching…'
                : '创建并启动中…'
              : isEn
                ? 'Creating…'
                : '创建中…'
            : launchCoordinator
              ? isEn
                ? 'Create & Launch Lead'
                : '创建并启动主控'
              : isEn
                ? 'Create Matter'
                : '创建事项'}
        </button>
      </div>
    </div>
  );
}
