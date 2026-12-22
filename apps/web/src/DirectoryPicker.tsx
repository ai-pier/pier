import { useEffect, useMemo, useRef, useState } from 'react';
import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  size,
  useDismiss,
  useFloating,
  useInteractions,
} from '@floating-ui/react';
import { useQuery } from '@tanstack/react-query';
import { focusInputIfDesktop } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import { formatCompactCwd } from './home-env-format.ts';
import { Icon } from './Icon.tsx';

export interface RecentDirectory {
  path: string;
  count: number;
  updatedAt: string;
}

function folderBasename(dirPath: string) {
  return dirPath.split(/[\\/]/).filter(Boolean).at(-1) || dirPath;
}

function compactPath(dirPath: string, home?: string) {
  if (home && dirPath.startsWith(home)) {
    const tail = dirPath.slice(home.length);
    return tail ? '~' + tail : '~';
  }
  return dirPath;
}

export function DirectoryPicker({
  client,
  value,
  onChange,
  recent,
  isRemote,
  ariaLabel,
  placeholder,
  disabled = false,
  compactDisplay = false,
}: {
  client: PierClient;
  value: string;
  onChange(next: string): void;
  recent: readonly RecentDirectory[];
  isRemote: boolean;
  ariaLabel: string;
  placeholder?: string;
  disabled?: boolean;
  compactDisplay?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [browsePath, setBrowsePath] = useState<string | undefined>(undefined);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setBrowsePath(undefined);
    setFiltering(false);
  }, [isRemote]);

  const queryPath = browsePath ?? (filtering && value.trim() && open ? value.trim() : undefined);

  const rootProbe = useQuery({
    queryKey: ['local-directories', ''],
    queryFn: ({ signal }) => client.directories({ signal }),
    enabled: !isRemote && open,
    staleTime: 30_000,
    retry: false,
  });

  const browseQuery = useQuery({
    queryKey: ['local-directories', queryPath ?? ''],
    queryFn: ({ signal }) => client.directories({ path: queryPath, signal }),
    enabled: !isRemote && open && !!queryPath,
    staleTime: 15_000,
    retry: false,
  });

  const home = rootProbe.data?.home ?? browseQuery.data?.home;
  const { refs, floatingStyles, context } = useFloating({
    open: open && !disabled,
    onOpenChange(next) {
      setOpen(next);
      if (!next) {
        setBrowsePath(undefined);
        setFiltering(false);
      }
    },
    strategy: 'fixed',
    placement: 'bottom-start',
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(6),
      flip({ padding: 12 }),
      shift({ padding: 12 }),
      size({
        padding: 12,
        apply({ rects, availableHeight, availableWidth, elements }) {
          elements.floating.style.width = `${Math.min(Math.max(rects.reference.width, 300), availableWidth)}px`;
          elements.floating.style.setProperty('--dir-max-h', `${availableHeight}px`);
        },
      }),
    ],
  });

  const dismiss = useDismiss(context);
  const { getReferenceProps, getFloatingProps } = useInteractions([dismiss]);

  const needle = filtering ? value.trim().toLocaleLowerCase() : '';
  const isBrowsing = !!browsePath;

  const filteredRecent = useMemo(() => {
    if (isBrowsing) return [];
    if (!needle) return recent.slice(0, 8);
    return recent.filter((item) => item.path.toLocaleLowerCase().includes(needle)).slice(0, 8);
  }, [recent, needle, isBrowsing]);

  const recentSet = useMemo(() => new Set(recent.map((item) => item.path)), [recent]);

  const detectedRepos = useMemo(() => {
    if (isRemote || isBrowsing) return [];
    const list = rootProbe.data?.suggested ?? [];
    return list
      .filter((entry) => {
        if (recentSet.has(entry.path)) return false;
        if (!needle) return true;
        return (
          entry.name.toLocaleLowerCase().includes(needle) ||
          entry.path.toLocaleLowerCase().includes(needle)
        );
      })
      .slice(0, 10);
  }, [isRemote, isBrowsing, rootProbe.data?.suggested, recentSet, needle]);

  const browseListing = isBrowsing ? browseQuery.data : (browseQuery.data ?? rootProbe.data);
  const browseEntries = useMemo(() => {
    if (isRemote) return [];
    const list = browseListing?.entries ?? [];
    if (isBrowsing) return list;
    // Show matching subdirectories when user is typing a path prefix
    if (needle && value.includes('/')) return list.slice(0, 12);
    return [];
  }, [isRemote, browseListing?.entries, isBrowsing, needle, value]);

  function pick(nextPath: string) {
    onChange(nextPath);
    setBrowsePath(undefined);
    setFiltering(false);
    setOpen(false);
  }

  const compactLabel = compactDisplay && value.trim() ? formatCompactCwd(value, home) : '';
  const showCompactOverlay = Boolean(compactLabel && !focused);

  return (
    <>
      <div
        ref={refs.setReference}
        className={'dir-picker-field' + (open && !disabled ? ' is-open' : '')}
        {...getReferenceProps()}
      >
        <Icon name="folder" size={14} />
        <div className="dir-picker-input-wrap" title={value.trim() || undefined}>
          <input
            ref={inputRef}
            type="text"
            aria-label={ariaLabel}
            data-testid="new-session-cwd-input"
            className={showCompactOverlay ? 'is-compact-masked' : undefined}
            title={value.trim() || undefined}
            value={value}
            disabled={disabled}
            placeholder={placeholder ?? '选择或输入项目目录…'}
            onFocus={() => {
              setFocused(true);
              if (!disabled) setOpen(true);
            }}
            onBlur={() => setFocused(false)}
            onClick={() => {
              if (!disabled) setOpen(true);
            }}
            onChange={(event) => {
              setBrowsePath(undefined);
              setFiltering(true);
              onChange(event.target.value);
              if (!open && !disabled) setOpen(true);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && open) {
                event.preventDefault();
                event.stopPropagation();
                setOpen(false);
              } else if (event.key === 'ArrowDown' && !open && !disabled) {
                setOpen(true);
              }
            }}
          />
          {showCompactOverlay && (
            <span
              className="dir-picker-compact-display"
              data-testid="dir-picker-compact-display"
              aria-hidden="true"
            >
              {compactLabel}
            </span>
          )}
        </div>
        <button
          type="button"
          className="dir-picker-toggle"
          aria-label="展开目录列表"
          tabIndex={-1}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (disabled) return;
            setOpen((prev) => !prev);
            focusInputIfDesktop(inputRef.current);
          }}
        >
          <Icon name="chevronDown" size={13} />
        </button>
      </div>

      {open && !disabled && (
        <FloatingPortal
          root={refs.domReference.current?.closest<HTMLElement>('[role="dialog"]') ?? undefined}
        >
          <div
            ref={refs.setFloating}
            style={floatingStyles}
            className="dir-popover"
            data-testid="dir-picker-popover"
            {...getFloatingProps({ 'aria-label': '目录建议' })}
            onMouseDown={(event) => {
              // Keep input focus stable while interacting with directory buttons
              event.preventDefault();
            }}
          >
            {!isRemote && (
              <div className="dir-popover-bar">
                {isBrowsing && browseListing ? (
                  <>
                    <button
                      type="button"
                      className="dir-nav-btn"
                      onClick={() => setBrowsePath(undefined)}
                    >
                      <Icon name="chevronLeft" size={12} />
                      <span>推荐</span>
                    </button>
                    {browseListing.parent && (
                      <button
                        type="button"
                        className="dir-nav-btn"
                        onClick={() => setBrowsePath(browseListing.parent)}
                      >
                        上级
                      </button>
                    )}
                    <span className="dir-nav-current" title={browseListing.current}>
                      {compactPath(browseListing.current, home)}
                    </span>
                    <button
                      type="button"
                      className="dir-use-btn"
                      onClick={() => pick(browseListing.current)}
                    >
                      选用此目录
                    </button>
                  </>
                ) : (
                  <>
                    <span className="dir-bar-hint">点选目录或直接输入</span>
                    <button
                      type="button"
                      className="dir-nav-btn"
                      data-testid="dir-browse-btn"
                      onClick={() => setBrowsePath(value.trim() || home || '/')}
                    >
                      <Icon name="folder" size={12} />
                      <span>浏览本机目录</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="dir-close-btn"
                  aria-label="收起目录列表"
                  onClick={() => setOpen(false)}
                >
                  <Icon name="close" size={13} />
                </button>
              </div>
            )}
            {isRemote && (
              <div className="dir-popover-bar">
                <span className="dir-bar-hint">选择该设备上的最近项目</span>
                <button
                  type="button"
                  className="dir-close-btn"
                  aria-label="收起目录列表"
                  onClick={() => setOpen(false)}
                >
                  <Icon name="close" size={13} />
                </button>
              </div>
            )}

            <div className="dir-popover-scroll">
              {filteredRecent.length > 0 && (
                <div className="dir-group">
                  <div className="dir-section">{isRemote ? '该设备最近项目' : '最近项目'}</div>
                  {filteredRecent.map((item) => {
                    const active = value.trim() === item.path;
                    return (
                      <button
                        key={item.path}
                        type="button"
                        className={'dir-row' + (active ? ' is-active' : '')}
                        onClick={() => pick(item.path)}
                      >
                        <Icon name="folder" size={13} />
                        <span className="dir-row-copy">
                          <strong>{folderBasename(item.path)}</strong>
                          <small title={item.path}>{compactPath(item.path, home)}</small>
                        </span>
                        <span className="dir-row-meta">
                          {active ? <Icon name="check" size={13} /> : <span>{item.count}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {detectedRepos.length > 0 && (
                <div className="dir-group">
                  <div className="dir-section">本机探测到的项目</div>
                  {detectedRepos.map((entry) => {
                    const active = value.trim() === entry.path;
                    return (
                      <div
                        key={entry.path}
                        className={'dir-row-wrap' + (active ? ' is-active' : '')}
                      >
                        <button type="button" className="dir-row" onClick={() => pick(entry.path)}>
                          <Icon name="gitBranch" size={13} />
                          <span className="dir-row-copy">
                            <span className="dir-row-title">
                              <strong>{entry.name}</strong>
                              {entry.isRepo && <span className="ctrl-micro-tag">Git</span>}
                            </span>
                            <small title={entry.path}>{compactPath(entry.path, home)}</small>
                          </span>
                          {active && (
                            <span className="dir-row-meta">
                              <Icon name="check" size={13} />
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          className="dir-drill-btn"
                          title="查看子目录"
                          aria-label={`浏览 ${entry.name} 的子目录`}
                          onClick={() => setBrowsePath(entry.path)}
                        >
                          <Icon name="chevronRight" size={13} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {browseEntries.length > 0 && (
                <div className="dir-group">
                  <div className="dir-section">{isBrowsing ? '子目录' : '匹配路径'}</div>
                  {browseEntries.map((entry) => {
                    const active = value.trim() === entry.path;
                    return (
                      <div
                        key={entry.path}
                        className={'dir-row-wrap' + (active ? ' is-active' : '')}
                      >
                        <button type="button" className="dir-row" onClick={() => pick(entry.path)}>
                          <Icon name={entry.isRepo ? 'gitBranch' : 'folder'} size={13} />
                          <span className="dir-row-copy">
                            <span className="dir-row-title">
                              <strong>{entry.name}</strong>
                              {entry.isRepo && <span className="ctrl-micro-tag">Git</span>}
                            </span>
                            <small title={entry.path}>{compactPath(entry.path, home)}</small>
                          </span>
                          {active && (
                            <span className="dir-row-meta">
                              <Icon name="check" size={13} />
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          className="dir-drill-btn"
                          title="进入子目录"
                          aria-label={`进入 ${entry.name}`}
                          onClick={() => setBrowsePath(entry.path)}
                        >
                          <Icon name="chevronRight" size={13} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {filteredRecent.length === 0 &&
                detectedRepos.length === 0 &&
                browseEntries.length === 0 && (
                  <p className="dir-empty">
                    {!isRemote && (rootProbe.isPending || browseQuery.isPending)
                      ? '正在探测本机目录…'
                      : isRemote
                        ? '可直接输入该设备上的绝对路径'
                        : '未找到匹配的子目录，可直接输入任意路径'}
                  </p>
                )}
            </div>
          </div>
        </FloatingPortal>
      )}
    </>
  );
}
