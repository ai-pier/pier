import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  executionPresetKey,
  type ExecutionPreset,
  type ExecutionPresetSelection,
} from '@ai-pier/core';
import { AgentLogo } from './AgentLogo.tsx';
import { agentName, problem } from './environment.ts';
import { formatExecutionPresetDisplay } from './home-env-format.ts';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { permissionDisplayName } from './PermissionModePicker.tsx';
import type { ExecutionPresetState } from './useExecutionPresets.ts';

export interface PresetControls {
  state: ExecutionPresetState;
  current: ExecutionPresetSelection;
  filter?(preset: ExecutionPreset): boolean;
  unavailable?(preset: ExecutionPreset): string | undefined;
  apply(preset: ExecutionPreset): boolean | Promise<boolean>;
}

export function ExecutionPresetsBar({
  state,
  current,
  unavailable,
  apply,
  filter,
  canPin = false,
}: PresetControls & { filter?(preset: ExecutionPreset): boolean; canPin?: boolean }) {
  const { isEn } = useLocale();
  const prefix = useId();
  const [actions, setActions] = useState<string>();
  const [fade, setFade] = useState({ left: false, right: false });
  const trackRef = useRef<HTMLDivElement>(null);
  const held = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<unknown>();
  useEffect(() => () => clearTimeout(timer.current), []);

  const presets = filter ? state.presets.filter(filter) : state.presets;
  const currentKey = executionPresetKey(current);
  const currentPinned = state.presets.some(
    (preset) => preset.pinned && executionPresetKey(preset) === currentKey,
  );
  const hasVisibleBar = presets.length > 0 || canPin;

  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track || !hasVisibleBar) return;
    const measure = () => {
      const left = track.scrollLeft > 2;
      const right = track.scrollLeft + track.clientWidth < track.scrollWidth - 2;
      setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };
    measure();
    track.addEventListener('scroll', measure, { passive: true });
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined;
    observer?.observe(track);
    return () => {
      track.removeEventListener('scroll', measure);
      observer?.disconnect();
    };
  }, [hasVisibleBar, presets.length, actions, canPin, currentPinned]);

  if (!hasVisibleBar) return null;

  const clearTimer = () => clearTimeout(timer.current);
  async function select(preset: ExecutionPreset) {
    if (held.current || applying || unavailable?.(preset)) return;
    setApplying(true);
    setError(undefined);
    try {
      await apply(preset);
    } catch (cause) {
      setError(cause);
    } finally {
      setApplying(false);
    }
  }

  return (
    <div
      className="execution-presets"
      data-fade-left={fade.left ? 'true' : 'false'}
      data-fade-right={fade.right ? 'true' : 'false'}
    >
      <div
        ref={trackRef}
        className="execution-presets-track"
        role="group"
        aria-label={isEn ? 'Execution presets' : '常用执行配置'}
        data-testid="execution-presets"
      >
        {presets.map((preset) => {
          const active = executionPresetKey(preset) === currentKey;
          const why = unavailable?.(preset);
          const runtime = agentName(preset.agent, preset.agentLabel);
          const permission =
            preset.permissionMode &&
            permissionDisplayName(preset.permissionMode, undefined, isEn, preset.agent);
          const { summary, title } = formatExecutionPresetDisplay(preset, {
            runtime,
            permission,
            isEn,
            unavailableReason: why,
          });
          const actionId = prefix + '-' + preset.id;
          return (
            <div className="execution-preset" data-active={active} key={preset.id}>
              <button
                type="button"
                className="execution-preset-select"
                title={title}
                aria-pressed={active}
                aria-disabled={!!why || applying}
                onClick={() => void select(preset)}
                onPointerDown={(event) => {
                  held.current = false;
                  if (event.pointerType === 'touch') {
                    timer.current = setTimeout(() => {
                      held.current = true;
                      setActions(preset.id);
                    }, 450);
                  }
                }}
                onPointerUp={clearTimer}
                onPointerCancel={clearTimer}
                onPointerLeave={clearTimer}
                onKeyDown={() => {
                  held.current = false;
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setActions(preset.id);
                }}
              >
                <AgentLogo agent={preset.agent} label={runtime} size="sm" decorative />
                <span>{preset.label || summary}</span>
                {preset.pinned && (
                  <span
                    className="execution-preset-pin-dot"
                    aria-label={isEn ? 'Pinned' : '已置顶'}
                  />
                )}
              </button>
              {state.confirmed.has(preset.id) && (
                <>
                  <button
                    type="button"
                    className="execution-preset-more"
                    aria-expanded={actions === preset.id}
                    aria-label={isEn ? 'Preset actions' : '组合操作'}
                    aria-controls={actionId}
                    onClick={() => setActions(actions === preset.id ? undefined : preset.id)}
                  >
                    <Icon name="more" size={13} />
                  </button>
                  {actions === preset.id && (
                    <div className="execution-preset-actions" id={actionId}>
                      <button
                        type="button"
                        onClick={() => {
                          state.pin(preset);
                          setActions(undefined);
                        }}
                      >
                        {preset.pinned ? (isEn ? 'Unpin' : '取消置顶') : isEn ? 'Pin' : '置顶'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          state.remove(preset.id);
                          setActions(undefined);
                        }}
                      >
                        {isEn ? 'Remove' : '删除'}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
        {canPin && !currentPinned && (
          <button
            className="execution-preset-current"
            type="button"
            onClick={() => state.pinCurrent(current)}
          >
            {isEn ? 'Pin current' : '收藏当前'}
          </button>
        )}
      </div>
      {!!(error || state.error) && (
        <small role="alert" className="execution-preset-error">
          {problem(error || state.error)}
        </small>
      )}
    </div>
  );
}
