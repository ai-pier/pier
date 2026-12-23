import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import type { Session } from '@ai-pier/core';
import type { PierRegisteredCommand } from '@ai-pier/core/plugin';
import { focusInputIfDesktop } from '@ai-pier/react/shell';
import type { RegisteredWorkspaceView } from '@ai-pier/sdk/plugins';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { afterMobileTraversal, pushOverlay } from './mobile/useMobileNavStack.ts';
import { usePlugins } from './plugin-host.ts';
import { localizedText } from './useWorkspaceViewPartition.ts';

/** Imperative open control so any navigation surface can launch the palette. */
export interface CommandPaletteHandle {
  open(): void;
}

// Only the current navigation surface mounts a palette. Publish its action to
// the workspace while the dialog exists, including mobile's empty search.
export function useWorkspacePalette(): WorkspacePalette {
  const [handle, register] = useState<CommandPaletteHandle | null>(null);
  return { register, open: handle?.open };
}

export interface WorkspacePalette {
  register: Ref<CommandPaletteHandle>;
  open?: () => void;
}

/**
 * Host session entries for the mobile search palette. They are derived from
 * the local catalog only (no requests); title and id both participate in the
 * palette's existing substring filter.
 */
export function useSessionCommands(
  sessions: readonly Session[],
  onOpenSession: (sessionId: string) => void,
): readonly PierRegisteredCommand[] {
  const { isEn } = useLocale();
  return useMemo<PierRegisteredCommand[]>(
    () =>
      sessions.map((session) => {
        const title = session.title || (isEn ? 'Untitled session' : '未命名会话');
        return {
          id: `open-session:${session.id}`,
          key: `host:open-session:${session.id}`,
          pluginId: 'host',
          title,
          subtitle: session.id,
          group: isEn ? 'Sessions' : '会话',
          run: () => onOpenSession(session.id),
        };
      }),
    [sessions, onOpenSession, isEn],
  );
}

/** Registered plugin commands plus "open view" commands for secondary views. */
export function usePaletteCommands(
  secondaryPluginViews: readonly RegisteredWorkspaceView[],
  onChangeView: (view: string) => void,
): readonly PierRegisteredCommand[] {
  const { isEn } = useLocale();
  const registeredCommands = usePlugins().getRegisteredCommands();
  return useMemo<readonly PierRegisteredCommand[]>(() => {
    if (!secondaryPluginViews.length) return registeredCommands;
    const existingKeys = new Set(registeredCommands.map((cmd) => cmd.key));
    const viewCommands: PierRegisteredCommand[] = [];
    for (const entry of secondaryPluginViews) {
      const key = `${entry.pluginId}:open-workspace-view:${entry.view.id}`;
      if (existingKeys.has(key)) continue;
      const title = localizedText(entry.view.title, isEn);
      const desc = entry.view.description ? localizedText(entry.view.description, isEn) : undefined;
      viewCommands.push({
        id: `open-workspace-view:${entry.view.id}`,
        key,
        pluginId: entry.pluginId,
        title,
        subtitle: desc && desc !== title ? desc : undefined,
        group: isEn ? 'Views' : '工作区',
        run: () => onChangeView(entry.key),
      });
    }
    return [...registeredCommands, ...viewCommands];
  }, [registeredCommands, secondaryPluginViews, isEn, onChangeView]);
}

export function CommandPalette({
  ref,
  commands,
  onBeforeOpen,
  allowEmpty = false,
  placeholder,
}: {
  ref?: Ref<CommandPaletteHandle>;
  commands: readonly PierRegisteredCommand[];
  /** Called before the palette opens, e.g. to dismiss competing popovers. */
  onBeforeOpen?(): void;
  /** Keep the dialog mounted with an empty result list (mobile search). */
  allowEmpty?: boolean;
  placeholder?: string;
}) {
  const { isEn } = useLocale();
  const palette = useRef<HTMLDialogElement>(null);
  const releaseOverlay = useRef<() => void>(undefined);
  const paletteInput = useRef<HTMLInputElement>(null);
  const forceFocusRef = useRef(false);
  const [isOpen, setIsOpen] = useState(false);
  const [openSeq, setOpenSeq] = useState(0);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [paletteIndex, setPaletteIndex] = useState(0);
  const hasCommands = commands.length > 0;
  const dialogMounted = hasCommands || allowEmpty;
  const beforeOpen = useRef(onBeforeOpen);
  useLayoutEffect(() => {
    beforeOpen.current = onBeforeOpen;
  }, [onBeforeOpen]);

  const filteredCommands = useMemo(() => {
    if (!isOpen) return [] as readonly PierRegisteredCommand[];
    const q = paletteQuery.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (cmd) =>
        cmd.title.toLowerCase().includes(q) ||
        (cmd.subtitle?.toLowerCase().includes(q) ?? false) ||
        (cmd.group?.toLowerCase().includes(q) ?? false) ||
        cmd.id.toLowerCase().includes(q) ||
        cmd.pluginId.toLowerCase().includes(q),
    );
  }, [commands, isOpen, paletteQuery]);

  const releaseOverlayIfNeeded = useCallback(() => {
    releaseOverlay.current?.();
    releaseOverlay.current = undefined;
  }, []);

  const closePalette = useCallback(() => {
    if (palette.current?.open) palette.current.close();
    setIsOpen(false);
    releaseOverlayIfNeeded();
  }, [releaseOverlayIfNeeded]);
  useLayoutEffect(() => closePalette, [dialogMounted, closePalette]);

  const openPalette = useCallback((options?: { byKeyboard?: boolean }) => {
    beforeOpen.current?.();
    forceFocusRef.current = Boolean(options?.byKeyboard);
    setPaletteQuery('');
    setPaletteIndex(0);
    setIsOpen(true);
    setOpenSeq((seq) => seq + 1);
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    const dialog = palette.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
      releaseOverlay.current = pushOverlay('command-palette', closePalette);
    }
    focusInputIfDesktop(paletteInput.current, { force: forceFocusRef.current });
  }, [isOpen, openSeq, closePalette]);
  useImperativeHandle(dialogMounted ? ref : null, () => ({ open: () => openPalette() }), [
    openPalette,
  ]);

  const runCommand = (cmd: PierRegisteredCommand) => {
    closePalette();
    setPaletteQuery('');
    afterMobileTraversal(() => void cmd.run());
  };

  useEffect(() => {
    if (!dialogMounted) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const isPaletteShortcut =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        ((event.shiftKey && event.key.toLowerCase() === 'p') ||
          (!event.shiftKey && event.key.toLowerCase() === 'k'));
      if (isPaletteShortcut) {
        event.preventDefault();
        if (palette.current?.open) {
          closePalette();
        } else {
          openPalette({ byKeyboard: true });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dialogMounted, openPalette, closePalette]);

  if (!dialogMounted) return null;
  return (
    <dialog
      className="modal-card command-palette-dialog"
      aria-label={isEn ? 'Workspace Commands' : '工作区命令面板'}
      data-testid="command-palette-dialog"
      ref={palette}
      onClose={() => {
        if (palette.current?.open) return;
        setIsOpen(false);
        releaseOverlayIfNeeded();
      }}
      onCancel={(e) => {
        e.preventDefault();
        closePalette();
      }}
      onClick={(e) => {
        if (e.target === palette.current) closePalette();
      }}
    >
      {isOpen && (
        <>
          <header>
            <h2>{isEn ? 'Commands' : '命令面板'}</h2>
            <button
              type="button"
              aria-label={isEn ? 'Close commands' : '关闭命令面板'}
              onClick={closePalette}
            >
              <Icon name="close" size={16} />
            </button>
          </header>
          <div className="command-palette-search">
            <Icon name="search" size={14} />
            <input
              ref={paletteInput}
              type="search"
              data-testid="command-palette-search"
              value={paletteQuery}
              placeholder={placeholder ?? (isEn ? 'Filter commands…' : '筛选已注册命令…')}
              onChange={(e) => {
                setPaletteQuery(e.target.value);
                setPaletteIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' && filteredCommands.length) {
                  e.preventDefault();
                  setPaletteIndex((prev) => (prev + 1) % filteredCommands.length);
                } else if (e.key === 'ArrowUp' && filteredCommands.length) {
                  e.preventDefault();
                  setPaletteIndex(
                    (prev) => (prev - 1 + filteredCommands.length) % filteredCommands.length,
                  );
                } else if (e.key === 'Enter' && filteredCommands.length) {
                  e.preventDefault();
                  const picked =
                    filteredCommands[Math.min(paletteIndex, filteredCommands.length - 1)];
                  if (picked) runCommand(picked);
                }
              }}
            />
          </div>
          <div className="command-palette-list" role="listbox">
            {filteredCommands.length === 0 ? (
              <p className="command-palette-empty">
                {isEn ? 'No matching commands' : '没有匹配的命令'}
              </p>
            ) : (
              filteredCommands.map((cmd, idx) => (
                <button
                  key={cmd.key}
                  type="button"
                  role="option"
                  aria-selected={idx === paletteIndex}
                  className={
                    'command-palette-item' + (idx === paletteIndex ? ' is-highlighted' : '')
                  }
                  data-testid="plugin-command-item"
                  data-command-id={cmd.id}
                  data-plugin={cmd.pluginId}
                  onMouseEnter={() => setPaletteIndex(idx)}
                  onClick={() => runCommand(cmd)}
                >
                  <span className="command-palette-copy">
                    <span className="command-palette-title">
                      {cmd.group && <span className="command-palette-group">{cmd.group}</span>}
                      <span>{cmd.title}</span>
                    </span>
                    {cmd.subtitle && (
                      <span className="command-palette-subtitle">{cmd.subtitle}</span>
                    )}
                  </span>
                  {cmd.shortcut && <kbd className="command-palette-kbd">{cmd.shortcut}</kbd>}
                </button>
              ))
            )}
          </div>
        </>
      )}
    </dialog>
  );
}
