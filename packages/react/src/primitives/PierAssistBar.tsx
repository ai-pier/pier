import { useId, useState, type FormEvent, type ReactNode } from 'react';
import type {
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierWebPluginHost,
} from '@ai-pier/core/plugin';
import { detectSensitiveSecretInRequest } from '@ai-pier/sdk';
import type { PierLocale, PierTheme } from './shared.ts';

export type PierAssistPresetIcon =
  | 'sparkles'
  | 'bell'
  | 'sync'
  | 'clock'
  | 'shield'
  | 'sliders'
  | 'check'
  | 'compass'
  | 'bolt';

export interface PierAssistPreset {
  id: string;
  label: string;
  intent: string;
  description?: string;
  icon?: PierAssistPresetIcon | ReactNode;
  delivery?: PierCoordinatorAssistRequest['delivery'];
  targetScope?: PierCoordinatorAssistRequest['targetScope'];
  capability?: string;
  title?: string;
  stateSummary?: string;
  skillHint?: string;
}

export interface PierAssistBarProps {
  capability: string;
  pluginId?: string;
  title?: string;
  statusSummary?: string;
  stateSummary?: string;
  skillHint?: string;
  targetSessionId?: string;
  targetScope?: PierCoordinatorAssistRequest['targetScope'];
  presets?: readonly PierAssistPreset[];
  placeholder?: string;
  submitLabel?: string;
  inputDelivery?: PierCoordinatorAssistRequest['delivery'];
  manualLabel?: string;
  onManualAction?: () => void;
  manualExpanded?: boolean;
  manualAction?: ReactNode;
  onAssist?: (
    request: PierCoordinatorAssistRequest,
  ) => void | PierCoordinatorAssistResult | Promise<void | PierCoordinatorAssistResult>;
  host?: Pick<PierWebPluginHost, 'configureWithCoordinator'>;
  locale?: PierLocale;
  theme?: PierTheme;
  variant?: 'card' | 'compact';
  disabled?: boolean;
  className?: string;
  testId?: string;
}

function AssistGlyph({ name }: { name: PierAssistPresetIcon }) {
  switch (name) {
    case 'bell':
      return (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 5.75a4 4 0 1 0-8 0c0 3.25-1.5 4.5-1.5 4.5h11S12 9 12 5.75Z" />
          <path d="M6.7 12.75a1.5 1.5 0 0 0 2.6 0" />
        </svg>
      );
    case 'sync':
      return (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M13 4.5V2.25M13 4.5h-2.25M12.7 5A5 5 0 0 0 3.6 6" />
          <path d="M3 11.5v2.25M3 11.5h2.25M3.3 11a5 5 0 0 0 9.1-1" />
        </svg>
      );
    case 'clock':
      return (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3.2l2.1 1.2" />
        </svg>
      );
    case 'shield':
      return (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M8 2.25 13 4.2v3.55c0 2.95-2.1 5.05-5 6-2.9-.95-5-3.05-5-6V4.2L8 2.25Z" />
        </svg>
      );
    case 'sliders':
      return (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M2.5 4.5h3.25M8.25 4.5h5.25M2.5 11.5h6.25M11.25 11.5h2.25" />
          <circle cx="7" cy="4.5" r="1.4" />
          <circle cx="10" cy="11.5" r="1.4" />
        </svg>
      );
    case 'check':
      return (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m3.5 8.4 2.8 2.8 6.2-6.4" />
        </svg>
      );
    case 'compass':
      return (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="5.5" />
          <path d="m10.3 5.7-1.35 3.65-3.65 1.35 1.35-3.65 3.65-1.35Z" />
        </svg>
      );
    case 'bolt':
      return (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M8.8 2 3.8 8.7h4l-.6 5.3 5-6.7h-4l.6-5.3Z" />
        </svg>
      );
    case 'sparkles':
    default:
      return (
        <svg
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
      );
  }
}

const KNOWN_GLYPHS = new Set<string>([
  'sparkles',
  'bell',
  'sync',
  'clock',
  'shield',
  'sliders',
  'check',
  'compass',
  'bolt',
]);

function renderPresetIcon(icon: PierAssistPreset['icon']): ReactNode {
  if (icon === undefined || icon === null) return null;
  if (typeof icon === 'string' && KNOWN_GLYPHS.has(icon)) {
    return <AssistGlyph name={icon as PierAssistPresetIcon} />;
  }
  return <span aria-hidden="true">{icon}</span>;
}

function errorMessageOf(error: unknown, isEn: boolean): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    const raw = (error as { message: unknown }).message;
    if (typeof raw === 'string' && raw.trim()) return raw;
  }
  return isEn
    ? 'Could not open an Agent setup session right now.'
    : '暂时无法打开 Agent 配置会话，请稍后再试。';
}

export function PierAssistBar({
  capability,
  pluginId,
  title,
  statusSummary,
  stateSummary,
  skillHint,
  targetSessionId,
  targetScope,
  presets,
  placeholder,
  submitLabel,
  inputDelivery = 'send-if-ready',
  manualLabel,
  onManualAction,
  manualExpanded,
  manualAction,
  onAssist,
  host,
  locale = 'zh',
  theme,
  variant = 'card',
  disabled = false,
  className,
  testId = 'pier-assist-bar',
}: PierAssistBarProps) {
  const isEn = locale === 'en';
  const headingId = useId();
  const inputId = useId();
  const [inputText, setInputText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  const resolvedTitle =
    title?.trim() ||
    (isEn ? 'Configure with a new Agent session' : '用独立会话让 Agent 帮你配置，无需手填表单');
  const resolvedPlaceholder =
    placeholder?.trim() ||
    (isEn
      ? 'Describe what you want set up in plain language…'
      : '直接说想怎么配，例如：帮我检查并调整这里的默认设置…');
  const resolvedSubmitLabel = submitLabel?.trim() || (isEn ? 'Ask Agent' : '让 Agent 帮我配');
  const effectiveStateSummary = stateSummary ?? statusSummary;
  const controlsDisabled = disabled || pending;
  const invokeAssist =
    onAssist ??
    (host?.configureWithCoordinator
      ? (payload: PierCoordinatorAssistRequest) => host.configureWithCoordinator!(payload)
      : undefined);
  const canInvoke = Boolean(invokeAssist);

  const secretBlockedMessage = isEn
    ? 'Detected a possible secret, App Secret, or API token — blocked from sending. Please remove sensitive credentials or enter them in the local secure form.'
    : '检测到疑似密钥/App Secret/Token，已拦截发送。请删除敏感信息或在本地安全表单填写。';

  const dispatchAssist = async (
    request: PierCoordinatorAssistRequest,
    clearInputOnSuccess: boolean,
  ) => {
    if (controlsDisabled || !invokeAssist) return;
    const trimmedIntent = request.intent.trim();
    if (!trimmedIntent) return;
    if (detectSensitiveSecretInRequest({ ...request, intent: trimmedIntent }).matched) {
      setError(secretBlockedMessage);
      return;
    }
    setPending(true);
    setError('');
    try {
      const payload: PierCoordinatorAssistRequest = {
        ...request,
        intent: trimmedIntent,
      };
      const result = await invokeAssist(payload);
      if (result?.outcome === 'cancelled') {
        if (result.reason === 'secret-blocked') {
          setError(secretBlockedMessage);
        } else if (result.reason === 'unavailable') {
          setError(
            isEn
              ? 'Agent setup assist is unavailable in this host. Please use the manual controls.'
              : '当前宿主暂不支持 Agent 协助配置，请使用手动配置。',
          );
        }
        return;
      }
      if (clearInputOnSuccess) {
        setInputText('');
      }
    } catch (err) {
      setError(errorMessageOf(err, isEn));
    } finally {
      setPending(false);
    }
  };

  const handlePresetClick = (preset: PierAssistPreset) => {
    const effectiveScope = preset.targetScope ?? targetScope;
    void dispatchAssist(
      {
        capability: preset.capability ?? capability,
        ...(pluginId !== undefined && { pluginId }),
        title: preset.title ?? resolvedTitle,
        intent: preset.intent,
        ...((preset.stateSummary ?? effectiveStateSummary)
          ? { stateSummary: preset.stateSummary ?? effectiveStateSummary }
          : {}),
        ...(targetSessionId !== undefined && { targetSessionId }),
        ...(effectiveScope !== undefined && { targetScope: effectiveScope }),
        ...((preset.skillHint ?? skillHint) ? { skillHint: preset.skillHint ?? skillHint } : {}),
        delivery: preset.delivery ?? 'draft',
      },
      false,
    );
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = inputText.trim();
    if (!trimmed) return;
    void dispatchAssist(
      {
        capability,
        ...(pluginId !== undefined && { pluginId }),
        title: resolvedTitle,
        intent: trimmed,
        ...(effectiveStateSummary ? { stateSummary: effectiveStateSummary } : {}),
        ...(targetSessionId !== undefined && { targetSessionId }),
        ...(targetScope !== undefined && { targetScope }),
        ...(skillHint ? { skillHint } : {}),
        delivery: inputDelivery,
      },
      true,
    );
  };

  const hasManualCorner = Boolean(manualAction || (manualLabel && onManualAction));
  const visiblePresets = presets?.filter((item) => item.label.trim() && item.intent.trim()) ?? [];

  return (
    <section
      data-pier-ui=""
      data-pier-assist-bar=""
      data-pier-theme={theme}
      data-variant={variant}
      data-testid={testId}
      aria-labelledby={headingId}
      aria-busy={pending || undefined}
      className={
        'pier-assist-bar' +
        (variant === 'compact' ? ' is-compact' : '') +
        (className ? ` ${className}` : '')
      }
    >
      <div className="pier-assist-head">
        <div className="pier-assist-copy">
          <div className="pier-assist-title-row">
            <span className="pier-assist-badge" aria-hidden="true">
              <AssistGlyph name="sparkles" />
            </span>
            <h2 id={headingId} className="pier-assist-title">
              {resolvedTitle}
            </h2>
          </div>
          {statusSummary && (
            <p className="pier-assist-summary" data-testid={`${testId}-summary`}>
              {statusSummary}
            </p>
          )}
        </div>
        {hasManualCorner && (
          <div className="pier-assist-manual">
            {manualAction ?? (
              <button
                type="button"
                className="pier-assist-manual-btn"
                disabled={controlsDisabled}
                aria-expanded={manualExpanded}
                onClick={onManualAction}
              >
                <AssistGlyph name="sliders" />
                <span>{manualLabel}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {visiblePresets.length > 0 && (
        <div
          className="pier-assist-presets"
          role="group"
          aria-label={isEn ? 'Quick setup options' : '常用配置快捷项'}
        >
          {visiblePresets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="pier-assist-preset"
              data-preset-id={preset.id}
              title={preset.description ?? preset.intent}
              disabled={controlsDisabled || !canInvoke}
              onClick={() => handlePresetClick(preset)}
            >
              {preset.icon !== undefined && (
                <span className="pier-assist-preset-icon">{renderPresetIcon(preset.icon)}</span>
              )}
              <span className="pier-assist-preset-label">{preset.label}</span>
            </button>
          ))}
        </div>
      )}

      <form className="pier-assist-form" onSubmit={handleSubmit}>
        <label className="pier-assist-sr-only" htmlFor={inputId}>
          {isEn
            ? 'Describe what you want the Agent to configure'
            : '用自然语言描述你想让 Agent 怎么配置'}
        </label>
        <input
          id={inputId}
          type="text"
          className="pier-assist-input"
          value={inputText}
          placeholder={resolvedPlaceholder}
          disabled={controlsDisabled || !canInvoke}
          autoComplete="off"
          onChange={(event) => {
            setInputText(event.currentTarget.value);
            if (error) setError('');
          }}
        />
        <button
          type="submit"
          className="pier-assist-submit"
          disabled={controlsDisabled || !canInvoke || !inputText.trim()}
        >
          <AssistGlyph name="sparkles" />
          <span>
            {pending ? (isEn ? 'Opening session…' : '正在打开会话…') : resolvedSubmitLabel}
          </span>
        </button>
      </form>

      {error && (
        <p className="pier-assist-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
