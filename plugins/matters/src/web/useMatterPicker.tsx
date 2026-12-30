import { useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebSlotContexts } from '@ai-pier/core/plugin';
import { focusInputIfDesktop } from '../../../../packages/react/src/primitives/focus-guard.ts';
import type { Matter } from '../model.ts';
import { Icon } from './Icon.tsx';
import {
  STANDALONE_SCOPE,
  type MatterModel,
  findRootMatterId,
  type SubtreeStats,
  computeSubtreeStats,
} from './sidebar-model.ts';
type SidebarContext = PierWebSlotContexts['sidebar.top'];

export function useMatterPicker(
  { isEn, dismissals, grouped }: SidebarContext,
  {
    matterModel,
    allById,
    orderedRoots,
    selectedScope,
    selectedDrill,
    standaloneAllCount,
    onSelectScope,
    create,
    openImportGroups,
    openDirectory,
    openGlobalMemory,
    globalMemoryCount,
    showDirectory,
    nowMs = Date.now(),
  }: {
    matterModel: MatterModel;
    allById: ReadonlyMap<string, Session>;
    orderedRoots: Matter[];
    selectedScope: string;
    selectedDrill: string;
    standaloneAllCount: number;
    onSelectScope(rootId: string, drillId: string): void;
    create(): void;
    openImportGroups(): void;
    openDirectory(): void;
    openGlobalMemory(): void;
    globalMemoryCount: number;
    showDirectory: boolean;
    nowMs?: number;
  },
) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerActiveIndex, setPickerActiveIndex] = useState(0);
  const [pickerAnchor, setPickerAnchor] = useState<{ top: number; left: number; width: number }>({
    top: 140,
    left: 72,
    width: 300,
  });
  const scopeBarRef = useRef<HTMLDivElement>(null);
  const pickerInputRef = useRef<HTMLInputElement>(null);
  const pickerListRef = useRef<HTMLDivElement>(null);
  const openedByKeyboardRef = useRef(false);
  interface FlatPickerOption {
    key: string;
    kind: 'matter' | 'standalone';
    matter?: Matter;
    depth: number;
    rootId: string;
    drillId: string;
    stats?: SubtreeStats;
    isSelected: boolean;
  }

  const pickerOptions = useMemo<FlatPickerOption[]>(() => {
    const q = pickerSearch.trim().toLowerCase();
    const out: FlatPickerOption[] = [];
    const collectBranch = (m: Matter, depth: number): FlatPickerOption[] => {
      const children = matterModel.childrenByParent.get(m.id) ?? [];
      const childRows = children.flatMap((child) => collectBranch(child, depth + 1));
      const selfMatches = !q || m.title.toLowerCase().includes(q);
      if (!selfMatches && childRows.length === 0) return [];
      const st = computeSubtreeStats(matterModel, m.id, allById, dismissals, '', new Set(), nowMs);
      const rootId = findRootMatterId(matterModel, m.id) ?? m.id;
      const isSelected =
        Boolean(selectedScope) &&
        selectedScope !== STANDALONE_SCOPE &&
        ((depth === 0 && selectedScope === m.id && !selectedDrill) ||
          (depth > 0 && selectedDrill === m.id));
      return [
        {
          key: m.id,
          kind: 'matter',
          matter: m,
          depth,
          rootId,
          drillId: m.id === rootId ? '' : m.id,
          stats: st,
          isSelected,
        },
        ...childRows,
      ];
    };
    for (const root of orderedRoots) {
      out.push(...collectBranch(root, 0));
    }
    if (!q || '独立会话 standalone'.includes(q)) {
      out.push({
        key: STANDALONE_SCOPE,
        kind: 'standalone',
        depth: 0,
        rootId: STANDALONE_SCOPE,
        drillId: '',
        isSelected: selectedScope === STANDALONE_SCOPE,
      });
    }
    return out;
  }, [
    pickerSearch,
    orderedRoots,
    matterModel,
    allById,
    dismissals,
    selectedScope,
    selectedDrill,
    nowMs,
  ]);

  function togglePicker(byKeyboard: boolean) {
    const rect = scopeBarRef.current?.getBoundingClientRect();
    if (rect) {
      const vw = window.innerWidth;
      const width = Math.min(440, Math.max(264, rect.width));
      const left = Math.max(8, Math.min(rect.left, vw - width - 8));
      setPickerAnchor({ top: Math.min(rect.bottom + 4, window.innerHeight - 160), left, width });
    }
    setPickerSearch('');
    openedByKeyboardRef.current = byKeyboard;
    setPickerOpen((prev) => {
      if (!prev) {
        const curIdx = pickerOptions.findIndex((o) => o.kind === 'matter' && o.isSelected);
        setPickerActiveIndex(curIdx >= 0 ? curIdx : 0);
      }
      return !prev;
    });
  }

  function openPicker() {
    togglePicker(false);
  }

  function selectPickerOption(opt: FlatPickerOption) {
    onSelectScope(opt.rootId, opt.drillId);
    setPickerOpen(false);
  }

  // Global ⌘J / Ctrl+J shortcut to toggle the quick matter switcher safely (never hijacking active inputs).
  useEffect(() => {
    if (grouped || orderedRoots.length === 0) return;
    const onGlobalKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'j') return;
      const target = event.target as HTMLElement | null;
      const isPickerInput = target === pickerInputRef.current;
      const isEditable =
        !!target &&
        !isPickerInput &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (isEditable) return;
      event.preventDefault();
      togglePicker(true);
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [grouped, orderedRoots.length, pickerOptions]);

  // Auto-focus search input on desktop fine-pointer devices or explicit ⌘J / Ctrl+J shortcut,
  // never on mobile touch tap (which would immediately pop the soft keyboard over the sheet).
  useEffect(() => {
    if (!pickerOpen) return;
    focusInputIfDesktop(pickerInputRef.current, { force: openedByKeyboardRef.current });
  }, [pickerOpen]);

  // Keyboard navigation inside the open picker (↑ / ↓ / Enter / Escape).
  useEffect(() => {
    if (!pickerOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setPickerOpen(false);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        setPickerActiveIndex((prev) =>
          pickerOptions.length ? (prev + 1) % pickerOptions.length : 0,
        );
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setPickerActiveIndex((prev) =>
          pickerOptions.length ? (prev - 1 + pickerOptions.length) % pickerOptions.length : 0,
        );
      } else if (event.key === 'Enter') {
        const picked = pickerOptions[pickerActiveIndex];
        if (picked) {
          event.preventDefault();
          selectPickerOption(picked);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pickerOpen, pickerOptions, pickerActiveIndex]);

  useEffect(() => {
    if (!pickerOpen) return;
    if (pickerActiveIndex === 0 && pickerListRef.current) {
      pickerListRef.current.scrollTop = 0;
      return;
    }
    const el = pickerListRef.current?.querySelector<HTMLElement>(
      `[data-picker-index="${pickerActiveIndex}"]`,
    );
    el?.scrollIntoView({ block: 'nearest' });
  }, [pickerOpen, pickerActiveIndex]);

  // Render All-Matters Searchable Quick Picker Popover / Mobile Bottom Sheet
  function renderPickerOverlay() {
    if (!pickerOpen) return null;
    const matterOpts = pickerOptions.filter((o) => o.kind === 'matter');
    const standaloneOptIndex = pickerOptions.findIndex((o) => o.kind === 'standalone');
    const standaloneOpt = standaloneOptIndex >= 0 ? pickerOptions[standaloneOptIndex] : undefined;

    // Keep the fixed picker inside the slot so it inherits the embedding sidebar's theme.
    return (
      <div
        className="matter-picker-backdrop"
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) setPickerOpen(false);
        }}
      >
        <div
          className="matter-picker-popover"
          data-testid="matter-picker-popover"
          role="dialog"
          aria-label={isEn ? 'Switch matter' : '快速切换事项'}
          style={
            window.innerWidth > 760
              ? {
                  top: pickerAnchor.top,
                  left: pickerAnchor.left,
                  width: pickerAnchor.width,
                }
              : undefined
          }
        >
          <div className="matter-picker-handle" aria-hidden="true" />
          <div className="matter-picker-head">
            <span className="matter-picker-search-icon" aria-hidden="true">
              <Icon name="search" size={13} />
            </span>
            <input
              ref={pickerInputRef}
              type="search"
              data-testid="matter-picker-search"
              placeholder={isEn ? 'Filter matters or sub-matters…' : '搜索事项或子事项名称…'}
              aria-label={isEn ? 'Search matters' : '搜索事项'}
              value={pickerSearch}
              onChange={(e) => {
                setPickerSearch(e.target.value);
                setPickerActiveIndex(0);
              }}
            />
            <span className="matter-picker-kbd" aria-hidden="true">
              ⌘J
            </span>
            <button
              type="button"
              className="matter-picker-close"
              aria-label={isEn ? 'Close' : '关闭'}
              onClick={() => setPickerOpen(false)}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
          <div ref={pickerListRef} className="matter-picker-list">
            {matterOpts.length > 0 ? (
              matterOpts.map((opt, idx) => {
                const m = opt.matter!;
                const st = opt.stats!;
                const isHighlighted = idx === pickerActiveIndex;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    className={
                      'matter-picker-item' +
                      (opt.depth > 0 ? ' is-sub' : '') +
                      (opt.isSelected ? ' is-selected' : '') +
                      (isHighlighted ? ' is-highlighted' : '')
                    }
                    style={
                      opt.depth > 0 ? { paddingLeft: 10 + Math.min(opt.depth, 4) * 14 } : undefined
                    }
                    data-testid="matter-picker-item"
                    data-matter-id={m.id}
                    data-picker-index={idx}
                    onMouseEnter={() => setPickerActiveIndex(idx)}
                    onClick={() => selectPickerOption(opt)}
                  >
                    <Icon name="matter" size={13} />
                    <span className="matter-picker-item-title">{m.title}</span>
                    <span className="matter-picker-item-tail">
                      {st.needsHuman > 0 && (
                        <span className="matter-alert-pill">
                          {isEn ? `Alert ${st.needsHuman}` : `待介入 ${st.needsHuman}`}
                        </span>
                      )}
                      {st.running > 0 && (
                        <span className="matter-signal is-live">
                          <i aria-hidden="true" />
                          {st.running}
                        </span>
                      )}
                      <span className="matter-picker-ratio">
                        {st.active}/{st.sessions}
                      </span>
                      <span className="matter-picker-check" aria-hidden="true">
                        {opt.isSelected && <Icon name="check" size={12} />}
                      </span>
                    </span>
                  </button>
                );
              })
            ) : (
              <p className="matter-picker-empty">
                {isEn ? 'No matching matters.' : '没有匹配的事项'}
              </p>
            )}
          </div>
          {standaloneOpt && (
            <div className="matter-picker-pinned">
              <button
                type="button"
                className={
                  'matter-picker-item' +
                  (standaloneOpt.isSelected ? ' is-selected' : '') +
                  (standaloneOptIndex === pickerActiveIndex ? ' is-highlighted' : '')
                }
                data-testid="matter-picker-standalone"
                data-picker-index={standaloneOptIndex}
                onMouseEnter={() => setPickerActiveIndex(standaloneOptIndex)}
                onClick={() => selectPickerOption(standaloneOpt)}
              >
                <span className="matter-picker-item-title">
                  {isEn ? 'Standalone Sessions' : '独立会话（未归属事项）'}
                </span>
                <span className="matter-picker-item-tail">
                  <span className="matter-picker-ratio">{standaloneAllCount}</span>
                  <span className="matter-picker-check" aria-hidden="true">
                    {standaloneOpt.isSelected && <Icon name="check" size={12} />}
                  </span>
                </span>
              </button>
            </div>
          )}
          <div className="matter-picker-foot">
            <div className="matter-picker-foot-actions">
              <button
                type="button"
                className="matter-picker-create"
                data-testid="matter-picker-global-memory"
                onClick={() => {
                  setPickerOpen(false);
                  openGlobalMemory();
                }}
              >
                <Icon name="book" size={12} />
                <span>
                  {isEn
                    ? `Global Memory${globalMemoryCount ? ` (${globalMemoryCount})` : ''}`
                    : `全局记忆${globalMemoryCount ? ` (${globalMemoryCount})` : ''}`}
                </span>
              </button>
              {showDirectory && (
                <button
                  type="button"
                  className="matter-picker-create"
                  data-testid="matter-picker-directory"
                  onClick={() => {
                    setPickerOpen(false);
                    openDirectory();
                  }}
                >
                  <Icon name="send" size={12} />
                  <span>{isEn ? 'Directory' : '对外名录'}</span>
                </button>
              )}
              <button
                type="button"
                className="matter-picker-create"
                data-testid="matter-picker-import-groups"
                onClick={() => {
                  setPickerOpen(false);
                  openImportGroups();
                }}
              >
                <Icon name="layers" size={12} />
                <span>{isEn ? 'Import groups' : '导入本地分组'}</span>
              </button>
              <button
                type="button"
                className="matter-picker-create"
                onClick={() => {
                  setPickerOpen(false);
                  create();
                }}
              >
                <Icon name="plus" size={12} />
                <span>{isEn ? 'New Matter' : '新建事项分组'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return { scopeBarRef, openPicker, pickerOpen, renderPickerOverlay };
}
