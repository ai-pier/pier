import { Fragment, useId, useMemo, useState, type FormEvent } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierCoordinatorAssistRequest, PierWebPluginHost } from '@ai-pier/core/plugin';
import { formatCoordinatorAssistPrompt } from '@ai-pier/sdk';
import type { BriefingAssistPreset } from './briefing-assist-presets.ts';
import { detectBriefingSensitiveSecret } from './briefing-secret-guard.ts';
import { BriefingMenu } from './BriefingMenu.tsx';
import { pick } from './types.ts';

type OpenNewSessionOptions = NonNullable<
  Parameters<NonNullable<PierWebPluginHost['openNewSession']>>[0]
> & {
  standalone?: boolean;
};

export interface BriefingCommandBarProps {
  locale: 'zh' | 'en';
  surface: 'top' | 'drawer';
  stateSummary: string;
  placeholder: string;
  submitLabel?: string;
  helperText?: string;
  presets?: readonly BriefingAssistPreset[];
  sessions?: readonly Session[];
  boundSessionId?: string;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onOpenNewSession?: PierWebPluginHost['openNewSession'];
  onAfterRouted?(): void;
  testId?: string;
}

function sessionLabel(session: Session): string {
  return session.customTitle?.trim() || session.title?.trim() || session.id;
}

/**
 * Borderless, shadow-free minimalist command bar for Agent-assisted configuration.
 * Defaults to opening a dedicated MCP-enabled session via host.openNewSession, and
 * routes to an explicitly chosen local session via host.configureWithCoordinator.
 */
export function BriefingCommandBar({
  locale,
  surface,
  stateSummary,
  placeholder,
  submitLabel,
  helperText,
  presets = [],
  sessions,
  boundSessionId,
  onAssist,
  onOpenNewSession,
  onAfterRouted,
  testId = 'briefing-command-bar',
}: BriefingCommandBarProps) {
  const isEn = locale === 'en';
  const inputId = useId();
  const [inputText, setInputText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [targetSessionId, setTargetSessionId] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [targetQuery, setTargetQuery] = useState('');

  const localCandidates = useMemo(() => {
    if (!onAssist || !sessions || sessions.length === 0) return [];
    return sessions.filter((s) => !s.archived && s.visibility !== 'hidden' && !s.device);
  }, [onAssist, sessions]);

  const effectiveTargetId =
    targetSessionId && localCandidates.some((s) => s.id === targetSessionId) ? targetSessionId : '';

  const selectedSession = effectiveTargetId
    ? localCandidates.find((s) => s.id === effectiveTargetId)
    : undefined;

  const boundLocalSession = boundSessionId
    ? localCandidates.find((s) => s.id === boundSessionId)
    : undefined;

  const filteredCandidates = useMemo(() => {
    const needle = targetQuery.trim().toLowerCase();
    const pinnedIds = new Set<string>();
    const pinned: Session[] = [];
    if (selectedSession) {
      pinnedIds.add(selectedSession.id);
      pinned.push(selectedSession);
    }
    if (boundLocalSession && !pinnedIds.has(boundLocalSession.id)) {
      pinnedIds.add(boundLocalSession.id);
      pinned.push(boundLocalSession);
    }
    const rest = localCandidates.filter((s) => !pinnedIds.has(s.id));
    const ordered = [...pinned, ...rest];
    if (!needle) return ordered;
    return ordered.filter((s) => {
      const hay = `${sessionLabel(s)} ${s.id} ${s.cwd ?? ''}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [localCandidates, selectedSession, boundLocalSession, targetQuery]);

  const needsManualTarget = !effectiveTargetId && !onOpenNewSession;
  const manualTargetRequiredMsg = pick(
    isEn,
    '当前宿主不支持新建独立会话，请先在右侧下拉菜单中手动选择一个已有会话。',
    'This host cannot open a new session. Pick an existing session from the target menu first.',
  );

  const secretBlockedMsg = pick(
    isEn,
    '检测到疑似密钥或 Token，已拦截发送。请删除敏感信息后再试。',
    'Possible secret or API token detected and blocked. Remove sensitive credentials and try again.',
  );

  const dispatchAssist = async (
    intent: string,
    delivery: PierCoordinatorAssistRequest['delivery'],
    clearOnSuccess: boolean,
  ) => {
    const trimmed = intent.trim();
    if (!trimmed || pending || (!onOpenNewSession && !onAssist)) return;
    const request: PierCoordinatorAssistRequest = {
      capability: 'briefing.inbox',
      pluginId: 'briefing',
      skillHint: 'pier-briefing',
      targetScope: 'hub-local',
      stateSummary,
      intent: trimmed,
      ...(effectiveTargetId ? { targetSessionId: effectiveTargetId } : {}),
      delivery,
    };
    const promptText = formatCoordinatorAssistPrompt(request, { locale });
    if (detectBriefingSensitiveSecret(request, promptText).matched) {
      setError(secretBlockedMsg);
      return;
    }

    if (!effectiveTargetId) {
      if (!onOpenNewSession) {
        setError(manualTargetRequiredMsg);
        return;
      }
      setError('');
      const openOpts: OpenNewSessionOptions = {
        titleHint: pick(isEn, '总览配置助手', 'Briefing Setup'),
        initialText: promptText,
        enableMcp: true,
        deviceId: '',
        standalone: true,
      };
      onOpenNewSession(openOpts);
      if (clearOnSuccess) setInputText('');
      onAfterRouted?.();
      return;
    }

    if (!onAssist) return;
    setPending(true);
    setError('');
    try {
      const result = await onAssist(request);
      if (result?.outcome === 'cancelled') {
        if (result.reason === 'secret-blocked') {
          setError(secretBlockedMsg);
        } else if (result.reason === 'unavailable') {
          setError(
            pick(
              isEn,
              '当前宿主暂不支持对话代配，请使用下方手动设置。',
              'Agent-assisted setup is unavailable in this host. Use manual controls below.',
            ),
          );
        }
        return;
      }
      if (clearOnSuccess) setInputText('');
      if (result?.outcome === 'routed' || result?.outcome === 'opened-new-session') {
        onAfterRouted?.();
      }
    } catch (err) {
      setError(
        err instanceof Error && err.message.trim()
          ? err.message
          : pick(isEn, '暂时无法交给 Agent 处理，请稍后重试。', 'Unable to reach agent right now.'),
      );
    } finally {
      setPending(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!inputText.trim()) return;
    void dispatchAssist(inputText, 'send-if-ready', true);
  };

  if (!onOpenNewSession && !onAssist) {
    return (
      <div className={`pier-cmdbar is-${surface} is-fallback`} data-testid={`${testId}-fallback`}>
        <span className="pier-cmdbar-helper">
          {pick(
            isEn,
            '当前宿主暂不支持一键交给 Agent 代配，可在下方手动配置或使用 pier briefing CLI。',
            'Agent handoff is unavailable in this host. Configure manually below or via pier briefing CLI.',
          )}
        </span>
      </div>
    );
  }

  const visiblePresets = presets.slice(0, 3);
  const resolvedSubmit =
    submitLabel ??
    (surface === 'top' ? pick(isEn, '发送', 'Send') : pick(isEn, '交给 Agent', 'Ask Agent'));

  return (
    <div className={`pier-cmdbar is-${surface}`} data-testid={testId}>
      <form className="pier-cmdbar-form" onSubmit={handleSubmit}>
        <label className="pier-briefing-sr-only" htmlFor={inputId}>
          {placeholder}
        </label>
        <div className="pier-cmdbar-input-wrap">
          <svg
            className="pier-cmdbar-input-icon"
            viewBox="0 0 16 16"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M8 2.25 9.2 5.8 12.75 7 9.2 8.2 8 11.75 6.8 8.2 3.25 7 6.8 5.8 8 2.25Z" />
            <path d="M12.5 10.6 13 12l1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5.5-1.4Z" />
          </svg>
          <input
            id={inputId}
            type="text"
            className="pier-cmdbar-input"
            data-testid={`${testId}-input`}
            value={inputText}
            placeholder={placeholder}
            disabled={pending}
            autoComplete="off"
            onChange={(e) => {
              setInputText(e.currentTarget.value);
              if (error) setError('');
            }}
          />
        </div>
        <button
          type="submit"
          className="pier-cmdbar-submit"
          data-testid={`${testId}-submit`}
          disabled={pending || !inputText.trim() || needsManualTarget}
        >
          {pending ? pick(isEn, '发送中…', 'Sending…') : resolvedSubmit}
        </button>
      </form>

      {surface === 'drawer' && visiblePresets.length > 0 && (
        <div className="pier-cmdbar-links" data-testid={`${testId}-presets`}>
          {visiblePresets.map((preset, idx) => (
            <Fragment key={preset.id}>
              {idx > 0 && (
                <span className="pier-cmdbar-sep" aria-hidden="true">
                  ·
                </span>
              )}
              <button
                type="button"
                className="pier-cmdbar-link"
                data-preset-id={preset.id}
                disabled={pending || needsManualTarget}
                onClick={() =>
                  void dispatchAssist(preset.intent, preset.delivery ?? 'draft', false)
                }
              >
                {preset.label}
              </button>
            </Fragment>
          ))}
        </div>
      )}

      <div className="pier-cmdbar-foot">
        <div className="pier-cmdbar-foot-left">
          {surface === 'top' && visiblePresets.length > 0 ? (
            <div className="pier-cmdbar-links" data-testid={`${testId}-presets`}>
              {visiblePresets.map((preset, idx) => (
                <Fragment key={preset.id}>
                  {idx > 0 && (
                    <span className="pier-cmdbar-sep" aria-hidden="true">
                      ·
                    </span>
                  )}
                  <button
                    type="button"
                    className="pier-cmdbar-link"
                    data-preset-id={preset.id}
                    disabled={pending || needsManualTarget}
                    onClick={() =>
                      void dispatchAssist(preset.intent, preset.delivery ?? 'draft', false)
                    }
                  >
                    {preset.label}
                  </button>
                </Fragment>
              ))}
            </div>
          ) : (
            helperText && (
              <span className="pier-cmdbar-helper" data-testid={`${testId}-helper`}>
                {helperText}
              </span>
            )
          )}
        </div>

        <div className="pier-briefing-menu-anchor">
          <button
            type="button"
            className="pier-cmdbar-target-btn"
            data-testid={`${testId}-target-toggle`}
            aria-expanded={pickerOpen}
            onClick={() => setPickerOpen((v) => !v)}
          >
            <span>
              {selectedSession
                ? pick(
                    isEn,
                    `代配：${sessionLabel(selectedSession)}`,
                    `Via: ${sessionLabel(selectedSession)}`,
                  )
                : onOpenNewSession
                  ? pick(isEn, '代配：新建独立会话', 'Via: New session')
                  : pick(isEn, '代配：请选择会话', 'Via: Select session')}
            </span>
            <span aria-hidden="true">▾</span>
          </button>

          <BriefingMenu
            open={pickerOpen}
            onClose={() => {
              setPickerOpen(false);
              setTargetQuery('');
            }}
            align="right"
            testId={`${testId}-target-picker`}
          >
            {localCandidates.length > 6 && (
              <div className="pier-cmdbar-target-search-wrap">
                <input
                  type="text"
                  className="pier-cmdbar-target-search"
                  data-testid={`${testId}-target-search`}
                  value={targetQuery}
                  onChange={(e) => setTargetQuery(e.currentTarget.value)}
                  placeholder={pick(isEn, '筛选会话…', 'Filter sessions…')}
                  aria-label={pick(isEn, '筛选代配会话', 'Filter target sessions')}
                />
              </div>
            )}
            <div className="pier-cmdbar-target-scroll">
              {!targetQuery.trim() && onOpenNewSession && (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={!effectiveTargetId}
                  className={`pier-briefing-popover-item${!effectiveTargetId ? ' is-selected' : ''}`}
                  data-testid={`${testId}-target-new`}
                  onClick={() => {
                    setTargetSessionId('');
                    setPickerOpen(false);
                    setTargetQuery('');
                  }}
                >
                  <span>{pick(isEn, '新建独立会话', 'New session')}</span>
                  {!effectiveTargetId && <span className="pier-briefing-check-mark">✓</span>}
                </button>
              )}
              {filteredCandidates.map((s) => {
                const isBound = boundLocalSession?.id === s.id;
                const isSelected = effectiveTargetId === s.id;
                const label = isBound
                  ? pick(isEn, `当前分拣：${sessionLabel(s)}`, `Bound: ${sessionLabel(s)}`)
                  : sessionLabel(s);
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    className={`pier-briefing-popover-item${isSelected ? ' is-selected' : ''}`}
                    data-testid={isBound ? `${testId}-target-bound` : `${testId}-target-${s.id}`}
                    data-session-id={s.id}
                    onClick={() => {
                      setTargetSessionId(s.id);
                      setPickerOpen(false);
                      setTargetQuery('');
                    }}
                  >
                    <span className="pier-briefing-popover-ellipsis">{label}</span>
                    {isSelected && <span className="pier-briefing-check-mark">✓</span>}
                  </button>
                );
              })}
              {filteredCandidates.length === 0 && (
                <div className="pier-briefing-popover-label">
                  {pick(isEn, '无匹配会话', 'No matching sessions')}
                </div>
              )}
            </div>
          </BriefingMenu>
        </div>
      </div>

      {needsManualTarget && !error && (
        <p className="pier-cmdbar-helper" data-testid={`${testId}-target-required`} role="status">
          {manualTargetRequiredMsg}
        </p>
      )}

      {error && (
        <p className="pier-briefing-form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
