import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { agentName, type Session, type SessionGroup } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { PierSelect, PierSheet, type PierSelectOption } from '@ai-pier/react';
import { useLocale } from '../i18n.tsx';
import { usePlugins } from '../plugin-host.ts';
import { useMobileViewport } from '../thread-header/useHeaderDensity.ts';
import { pierKeys } from '../pier-cache.ts';
import { problem } from '../environment.ts';
import { SESSION_GROUPS_QUERY_KEY } from './useSessionGroups.ts';

export interface AddGroupMemberDialogProps {
  open: boolean;
  client: PierClient;
  sourceSession: Session;
  group?: SessionGroup;
  allSessions: readonly Session[];
  groupedSessionIds: ReadonlySet<string>;
  onClose(): void;
  onCompleted(nextSessionId: string): void;
}

export function AddGroupMemberDialog({
  open,
  client,
  sourceSession,
  group,
  allSessions,
  groupedSessionIds,
  onClose,
  onCompleted,
}: AddGroupMemberDialogProps) {
  const { locale, isEn } = useLocale();
  const mobile = useMobileViewport();
  const cache = useQueryClient();
  const plugins = usePlugins();

  const [mode, setMode] = useState<'spawn' | 'link'>('spawn');
  const [selectedAgent, setSelectedAgent] = useState('');
  const [selectedProvider, setSelectedProvider] = useState('');
  const [modelInput, setModelInput] = useState('');
  const [selectedLinkId, setSelectedLinkId] = useState('');
  const [activate, setActivate] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState('');

  const runtimesQuery = useQuery({
    queryKey: ['runtimes', sourceSession.device?.id ?? ''],
    enabled: open,
    queryFn: ({ signal }) =>
      client.runtimes({
        ...(sourceSession.device?.id && { deviceId: sourceSession.device.id }),
        signal,
      }),
    staleTime: 30_000,
    retry: false,
  });

  const providersQuery = useQuery({
    queryKey: ['providers'],
    enabled: open,
    queryFn: ({ signal }) => client.providers({ signal }),
    staleTime: 30_000,
    retry: false,
  });

  const creatableRuntimes = useMemo(
    () => (runtimesQuery.data ?? []).filter((rt) => rt.canCreate),
    [runtimesQuery.data],
  );

  const linkableSessions = useMemo(
    () =>
      allSessions.filter(
        (item) => item.id !== sourceSession.id && !item.archived && !groupedSessionIds.has(item.id),
      ),
    [allSessions, sourceSession.id, groupedSessionIds],
  );

  const quickOptions = useMemo(
    () =>
      open
        ? (plugins.sessionGroupQuickAddOptions?.({
            groupId: group?.groupId,
            sessionId: sourceSession.id,
            isEn,
          }) ?? [])
        : [],
    [open, plugins, group?.groupId, sourceSession.id, isEn],
  );

  useEffect(() => {
    if (!open) return;
    setErrorText('');
    setSubmitting(false);
    setActivate(true);
    setModelInput('');
    setSelectedProvider('');
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (creatableRuntimes.length > 0 && !creatableRuntimes.some((rt) => rt.id === selectedAgent)) {
      const alt =
        creatableRuntimes.find((rt) => rt.id !== sourceSession.agent) ?? creatableRuntimes[0];
      setSelectedAgent(alt?.id ?? '');
    } else if (!selectedAgent) {
      setSelectedAgent(sourceSession.agent);
    }
  }, [open, creatableRuntimes, sourceSession.agent, selectedAgent]);

  useEffect(() => {
    if (!open) return;
    if (!selectedLinkId || !linkableSessions.some((item) => item.id === selectedLinkId)) {
      setSelectedLinkId(linkableSessions[0]?.id ?? '');
    }
  }, [open, linkableSessions, selectedLinkId]);

  const agentOptions = useMemo<PierSelectOption[]>(() => {
    if (creatableRuntimes.length > 0) {
      return creatableRuntimes.map((rt) => ({
        value: rt.id,
        label: rt.label || agentName(rt.id),
      }));
    }
    return [
      {
        value: sourceSession.agent,
        label: agentName(sourceSession.agent, sourceSession.agentLabel),
      },
    ];
  }, [creatableRuntimes, sourceSession.agent, sourceSession.agentLabel]);

  const providerOptions = useMemo<PierSelectOption[]>(
    () => [
      { value: '', label: isEn ? 'Default / Native' : '默认 / 原生' },
      ...(providersQuery.data ?? []).map((provider) => ({
        value: provider.id,
        label: provider.label,
      })),
    ],
    [isEn, providersQuery.data],
  );

  if (!open) return null;

  const title = isEn ? 'Add another Harness / model session' : '添加其他 Harness / 模型会话';

  async function handleSubmit() {
    if (submitting) return;
    setErrorText('');
    setSubmitting(true);
    try {
      let addedSessionId: string;
      let updatedGroup: SessionGroup;
      if (mode === 'link') {
        if (!selectedLinkId) {
          setErrorText(isEn ? 'Select a session to link.' : '请选择要关联的独立会话。');
          setSubmitting(false);
          return;
        }
        if (group) {
          const res = await client.addSessionGroupMember(group.groupId, {
            mode: 'link',
            sessionId: selectedLinkId,
            activate,
            reason: 'user_link_member',
          });
          addedSessionId = res.addedSessionId;
          updatedGroup = res.group;
        } else {
          const res = await client.createSessionGroup({
            mode: 'link',
            sourceSessionId: sourceSession.id,
            targetSessionId: selectedLinkId,
            activate,
            reason: 'user_create_group',
          });
          addedSessionId = res.addedSessionId;
          updatedGroup = res.group;
        }
      } else {
        const agent = selectedAgent.trim() || sourceSession.agent;
        const spawn = {
          agent,
          ...(selectedProvider.trim() ? { provider: selectedProvider.trim() } : {}),
          ...(modelInput.trim() ? { model: modelInput.trim() } : {}),
          requestId: crypto.randomUUID(),
        };
        if (group) {
          const res = await client.addSessionGroupMember(group.groupId, {
            mode: 'spawn',
            sourceSessionId: group.activeSessionId,
            activate,
            reason: 'user_spawn_member',
            spawn,
          });
          addedSessionId = res.addedSessionId;
          updatedGroup = res.group;
        } else {
          const res = await client.createSessionGroup({
            mode: 'spawn',
            sourceSessionId: sourceSession.id,
            activate,
            reason: 'user_create_group',
            spawn,
          });
          addedSessionId = res.addedSessionId;
          updatedGroup = res.group;
        }
      }
      cache.setQueryData<{ groups: SessionGroup[] }>(SESSION_GROUPS_QUERY_KEY, (prev) => {
        const existing = prev?.groups ?? [];
        const rest = existing.filter((item) => item.groupId !== updatedGroup.groupId);
        return { groups: [updatedGroup, ...rest] };
      });
      await Promise.all([
        cache.invalidateQueries({ queryKey: SESSION_GROUPS_QUERY_KEY }),
        cache.invalidateQueries({ queryKey: pierKeys.catalog }),
      ]);
      onClose();
      onCompleted(activate ? addedSessionId : sourceSession.id);
    } catch (error) {
      setErrorText(problem(error, isEn ? 'en' : 'zh'));
    } finally {
      setSubmitting(false);
    }
  }

  const content = (
    <div className="sg-add-form" data-testid="session-group-add-dialog">
      <div className="sg-add-tabs" role="tablist">
        <button
          type="button"
          className="sg-add-tab"
          aria-pressed={mode === 'spawn'}
          data-testid="sg-add-mode-spawn"
          onClick={() => setMode('spawn')}
        >
          {isEn ? 'Spawn new session' : '新建并加入'}
        </button>
        <button
          type="button"
          className="sg-add-tab"
          aria-pressed={mode === 'link'}
          data-testid="sg-add-mode-link"
          onClick={() => setMode('link')}
        >
          {isEn ? 'Link existing session' : '关联已有会话'}
        </button>
      </div>

      {errorText && (
        <p className="sg-error" role="alert">
          {errorText}
        </p>
      )}

      {mode === 'spawn' ? (
        <>
          {quickOptions.length > 0 && (
            <div className="sg-add-quick-list">
              {quickOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="sg-add-quick-chip"
                  data-testid={`sg-quick-add-${opt.id}`}
                  onClick={() => {
                    setSelectedAgent(opt.agent);
                    setSelectedProvider(opt.provider ?? '');
                    setModelInput(opt.model ?? '');
                    if (opt.activate !== undefined) setActivate(opt.activate);
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          <div className="sg-add-field">
            <span>{isEn ? 'Runtime (Harness)' : '目标 Harness'}</span>
            <PierSelect
              value={selectedAgent}
              options={agentOptions}
              onChange={setSelectedAgent}
              locale={locale}
              ariaLabel={isEn ? 'Runtime (Harness)' : '目标 Harness'}
              title={isEn ? 'Runtime (Harness)' : '目标 Harness'}
              testId="sg-add-agent-select"
              disabled={submitting}
            />
          </div>

          <div className="sg-add-field">
            <span>{isEn ? 'Provider channel (optional)' : '模型通道（可选）'}</span>
            <PierSelect
              value={selectedProvider}
              options={providerOptions}
              onChange={setSelectedProvider}
              locale={locale}
              ariaLabel={isEn ? 'Provider channel (optional)' : '模型通道（可选）'}
              title={isEn ? 'Provider channel (optional)' : '模型通道（可选）'}
              testId="sg-add-provider-select"
              disabled={submitting}
            />
          </div>

          <label className="sg-add-field">
            <span>{isEn ? 'Model (optional)' : '模型（可选）'}</span>
            <input
              type="text"
              value={modelInput}
              data-testid="sg-add-model-input"
              placeholder={isEn ? 'Default model' : '留空使用默认模型'}
              onChange={(e) => setModelInput(e.target.value)}
            />
          </label>
        </>
      ) : (
        <div className="sg-link-list" data-testid="sg-link-session-list">
          {linkableSessions.length === 0 ? (
            <p className="sg-menu-sub">
              {isEn
                ? 'No standalone sessions available to link.'
                : '当前没有可关联的其他独立会话。'}
            </p>
          ) : (
            linkableSessions.map((item) => (
              <button
                key={item.id}
                type="button"
                className="sg-link-item"
                aria-pressed={selectedLinkId === item.id}
                data-testid={`sg-link-option-${item.id}`}
                onClick={() => setSelectedLinkId(item.id)}
              >
                <span className="sg-link-item-title">
                  {item.title || (isEn ? 'Untitled session' : '未命名会话')}
                </span>
                <span className="sg-link-item-meta">
                  {agentName(item.agent, item.agentLabel)}
                  {item.model ? ` · ${item.model}` : ''}
                </span>
              </button>
            ))
          )}
        </div>
      )}

      <label className="sg-add-check">
        <input
          type="checkbox"
          checked={activate}
          data-testid="sg-add-activate-checkbox"
          onChange={(e) => setActivate(e.target.checked)}
        />
        <span>
          {isEn
            ? 'Hand off and switch to this session immediately'
            : '加入后立即无损交接并切换为当前活跃'}
        </span>
      </label>

      <div className="sg-add-footer">
        <button type="button" className="sg-btn" disabled={submitting} onClick={onClose}>
          {isEn ? 'Cancel' : '取消'}
        </button>
        <button
          type="button"
          className="sg-btn sg-btn-primary"
          disabled={submitting || (mode === 'link' && !selectedLinkId)}
          data-testid="sg-add-submit"
          onClick={() => void handleSubmit()}
        >
          {submitting ? (isEn ? 'Adding…' : '加入中…') : isEn ? 'Add to group' : '加入逻辑会话组'}
        </button>
      </div>
    </div>
  );

  if (mobile) {
    return (
      <PierSheet
        open={open}
        title={title}
        locale={locale}
        testId="session-group-add-sheet"
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
      >
        {content}
      </PierSheet>
    );
  }

  return (
    <div
      className="modal-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose();
      }}
    >
      <div className="modal-card" role="dialog" aria-modal="true" aria-label={title}>
        <header>
          <h2>{title}</h2>
          <button type="button" aria-label={isEn ? 'Close' : '关闭'} onClick={onClose}>
            ×
          </button>
        </header>
        {content}
      </div>
    </div>
  );
}
