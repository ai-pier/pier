import {
  useCallback,
  useDeferredValue,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import type { Session, SessionContentMatch } from '@ai-pier/core';
import type { PierRegisteredCommand } from '@ai-pier/core/plugin';
import { focusInputIfDesktop, HighlightedSnippet } from '@ai-pier/react/shell';
import type { RegisteredWorkspaceView } from '@ai-pier/sdk/plugins';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { afterMobileTraversal, pushOverlay } from './mobile/useMobileNavStack.ts';
import { usePlugins } from './plugin-host.ts';
import {
  PALETTE_CONTENT_SEARCH_LIMIT,
  useCommandPaletteContentSearch,
  type CommandPaletteSearchClient,
} from './useCommandPaletteContentSearch.ts';
import { localizedText } from './useWorkspaceViewPartition.ts';

const MAX_VISIBLE_PALETTE_COMMANDS = 60;
const paletteCommandTextCache = new WeakMap<PierRegisteredCommand, string>();

function getPaletteCommandSearchText(cmd: PierRegisteredCommand): string {
  const cached = paletteCommandTextCache.get(cmd);
  if (cached !== undefined) return cached;
  const text = [cmd.title, cmd.subtitle ?? '', cmd.group ?? '', cmd.id, cmd.pluginId]
    .join('\0')
    .toLowerCase();
  paletteCommandTextCache.set(cmd, text);
  return text;
}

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
    const quickConfigCommand: PierRegisteredCommand = {
      id: 'open-quick-config',
      key: 'host:open-quick-config',
      pluginId: 'host',
      title: isEn ? 'Quick Config' : '常用配置',
      subtitle: isEn
        ? 'Default channels for new sessions and frequent plugin controls'
        : '新建会话默认通道与已装插件的高频开关',
      group: isEn ? 'Views' : '工作区',
      run: () => onChangeView('quick-config'),
    };
    const existingKeys = new Set(registeredCommands.map((cmd) => cmd.key));
    const viewCommands: PierRegisteredCommand[] = [quickConfigCommand];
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
  client,
  onSelectContentMatch,
  onBeforeOpen,
  allowEmpty = false,
  placeholder,
}: {
  ref?: Ref<CommandPaletteHandle>;
  commands: readonly PierRegisteredCommand[];
  client?: CommandPaletteSearchClient;
  onSelectContentMatch?(sessionId: string, messageId: string): void;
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
  const deferredQueryRaw = useDeferredValue(paletteQuery);
  const deferredQuery = paletteQuery.trim() ? deferredQueryRaw : '';
  const [paletteIndex, setPaletteIndex] = useState(0);
  const hasCommands = commands.length > 0;
  const dialogMounted = hasCommands || allowEmpty;
  const beforeOpen = useRef(onBeforeOpen);
  useLayoutEffect(() => {
    beforeOpen.current = onBeforeOpen;
  }, [onBeforeOpen]);

  const filteredCommands = useMemo(() => {
    if (!isOpen) return [] as readonly PierRegisteredCommand[];
    const q = deferredQuery.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((cmd) => getPaletteCommandSearchText(cmd).includes(q));
  }, [commands, isOpen, deferredQuery]);

  const visibleCommands = useMemo(
    () =>
      filteredCommands.length > MAX_VISIBLE_PALETTE_COMMANDS
        ? filteredCommands.slice(0, MAX_VISIBLE_PALETTE_COMMANDS)
        : filteredCommands,
    [filteredCommands],
  );
  const truncatedCommandsCount = filteredCommands.length - visibleCommands.length;

  const contentSearch = useCommandPaletteContentSearch({
    client,
    isOpen,
    query: paletteQuery,
  });
  const normalizedLiveQuery = paletteQuery.trim().toLowerCase();
  const commandsFresh = normalizedLiveQuery === deferredQuery.trim().toLowerCase();
  const contentFresh =
    !contentSearch.loading &&
    !contentSearch.isStale &&
    contentSearch.resultsQuery === normalizedLiveQuery;
  const visibleContentMatches = useMemo(() => {
    if (!contentFresh) return [] as readonly SessionContentMatch[];
    return contentSearch.matches.length > PALETTE_CONTENT_SEARCH_LIMIT
      ? contentSearch.matches.slice(0, PALETTE_CONTENT_SEARCH_LIMIT)
      : contentSearch.matches;
  }, [contentFresh, contentSearch.matches]);
  const totalResults = visibleCommands.length + visibleContentMatches.length;
  const activeIndex = totalResults > 0 ? Math.min(paletteIndex, totalResults - 1) : 0;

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
    if (!commandsFresh) return;
    closePalette();
    setPaletteQuery('');
    afterMobileTraversal(() => void cmd.run());
  };

  const openContentMatch = (match: SessionContentMatch) => {
    if (!contentFresh) return;
    closePalette();
    setPaletteQuery('');
    afterMobileTraversal(() => onSelectContentMatch?.(match.sessionId, match.messageId));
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
                // Guard IME composition (e.g. Chinese/Japanese candidate confirmation Enter).
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'ArrowDown' && totalResults) {
                  e.preventDefault();
                  setPaletteIndex((prev) => {
                    const clamped = Math.max(0, Math.min(prev, totalResults - 1));
                    return (clamped + 1) % totalResults;
                  });
                } else if (e.key === 'ArrowUp' && totalResults) {
                  e.preventDefault();
                  setPaletteIndex((prev) => {
                    const clamped = Math.max(0, Math.min(prev, totalResults - 1));
                    return (clamped - 1 + totalResults) % totalResults;
                  });
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  if (!totalResults || !commandsFresh) return;
                  if (activeIndex < visibleCommands.length) {
                    const picked = visibleCommands[activeIndex];
                    if (picked) runCommand(picked);
                  } else if (contentFresh) {
                    const pickedMatch = visibleContentMatches[activeIndex - visibleCommands.length];
                    if (pickedMatch) openContentMatch(pickedMatch);
                  }
                }
              }}
            />
          </div>
          <div className="command-palette-list" role="listbox">
            {totalResults === 0 && !contentSearch.loading ? (
              <p className="command-palette-empty">
                {isEn ? 'No matching commands or messages' : '没有匹配的命令或聊天内容'}
              </p>
            ) : (
              <>
                {visibleCommands.map((cmd, idx) => (
                  <button
                    key={cmd.key}
                    type="button"
                    role="option"
                    disabled={!commandsFresh}
                    aria-selected={idx === activeIndex}
                    className={
                      'command-palette-item' + (idx === activeIndex ? ' is-highlighted' : '')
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
                ))}
                {truncatedCommandsCount > 0 && (
                  <p
                    className="command-palette-truncated-note"
                    data-testid="command-palette-truncated-note"
                  >
                    {isEn
                      ? `Showing first ${visibleCommands.length} of ${filteredCommands.length} items, keep typing to narrow down`
                      : `仅展示前 ${visibleCommands.length} 条（共 ${filteredCommands.length} 条），继续输入以精确筛选`}
                  </p>
                )}
                {(visibleContentMatches.length > 0 ||
                  contentSearch.loading ||
                  contentSearch.indexStatus?.indexing) && (
                  <div
                    className="command-palette-section"
                    data-testid="command-palette-content-matches"
                  >
                    <div className="command-palette-section-head">
                      <span>{isEn ? 'Messages' : '聊天内容'}</span>
                      {contentSearch.indexStatus?.indexing && (
                        <span className="command-palette-section-note">
                          {isEn
                            ? `Indexing ${contentSearch.indexStatus.indexedSessions}/${contentSearch.indexStatus.totalSessions}…`
                            : `正在索引 ${contentSearch.indexStatus.indexedSessions}/${contentSearch.indexStatus.totalSessions}…`}
                        </span>
                      )}
                    </div>
                    {contentSearch.loading && visibleContentMatches.length === 0 ? (
                      <p className="command-palette-empty">
                        {isEn ? 'Searching messages…' : '正在检索对话内容…'}
                      </p>
                    ) : (
                      visibleContentMatches.map((match, offset) => {
                        const idx = visibleCommands.length + offset;
                        const roleLabel =
                          match.role === 'user' ? (isEn ? 'You' : '输入') : isEn ? 'Reply' : '输出';
                        return (
                          <button
                            key={`content:${match.sessionId}:${match.messageId}`}
                            type="button"
                            role="option"
                            aria-selected={idx === activeIndex}
                            className={
                              'command-palette-item command-palette-content-item' +
                              (idx === activeIndex ? ' is-highlighted' : '')
                            }
                            data-testid="command-palette-content-match"
                            data-match-session-id={match.sessionId}
                            data-match-message-id={match.messageId}
                            onMouseEnter={() => setPaletteIndex(idx)}
                            onClick={() => openContentMatch(match)}
                          >
                            <span className="command-palette-copy">
                              <span className="command-palette-title">
                                <span
                                  className="command-palette-group command-palette-role"
                                  data-role={match.role}
                                >
                                  {roleLabel}
                                </span>
                                <span className="command-palette-title-text">
                                  {match.sessionTitle || (isEn ? 'Untitled session' : '未命名会话')}
                                </span>
                              </span>
                              <span className="command-palette-snippet">
                                <HighlightedSnippet
                                  snippet={match.snippet}
                                  matchRanges={match.matchRanges}
                                />
                              </span>
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}
    </dialog>
  );
}
