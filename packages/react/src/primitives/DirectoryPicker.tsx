import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DirectoryListing } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { basenameOf, compactHomePath, type PierLocale } from './shared.ts';
import { useWorkspaceAccess } from './useWorkspaceAccess.ts';

export interface PierRecentDirectory {
  path: string;
  count: number;
  updatedAt?: string;
}

export interface PierDirectoryPickerProps {
  client: Pick<PierClient, 'directories'>;
  value: string;
  onChange: (nextPath: string) => void;
  recent?: readonly PierRecentDirectory[];
  isRemote?: boolean;
  disabled?: boolean;
  locale?: PierLocale;
  ariaLabel?: string;
  placeholder?: string;
  className?: string;
}

export function PierDirectoryPicker({
  client,
  value,
  onChange,
  recent = [],
  isRemote = false,
  disabled = false,
  locale = 'zh',
  ariaLabel,
  placeholder,
  className,
}: PierDirectoryPickerProps) {
  const isEn = locale === 'en';
  // Local directory listing is admin-only; remote browsing is path-entry only
  // (the server authorizes remote targets through the device owner contract).
  const access = useWorkspaceAccess(client);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [browsePath, setBrowsePath] = useState<string | undefined>(undefined);
  const [rootListing, setRootListing] = useState<DirectoryListing | null>(null);
  const [browseListing, setBrowseListing] = useState<DirectoryListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setBrowsePath(undefined);
    setFiltering(false);
    setBrowseListing(null);
  }, [isRemote]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
        setBrowsePath(undefined);
        setFiltering(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const fetchDirectories = useCallback(
    async (path: string | undefined, signal: AbortSignal, isRoot: boolean) => {
      setLoading(true);
      setError('');
      try {
        const result = await client.directories({ path, signal });
        if (signal.aborted) return;
        if (isRoot) setRootListing(result);
        else setBrowseListing(result);
      } catch (cause) {
        if (signal.aborted) return;
        setError(
          cause instanceof Error ? cause.message : isEn ? 'Failed to browse' : '读取目录失败',
        );
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [client, isEn],
  );

  useEffect(() => {
    if (!open || isRemote || !access.localAdminProbesAllowed) return;
    const controller = new AbortController();
    void fetchDirectories(undefined, controller.signal, true);
    return () => controller.abort();
  }, [open, isRemote, access.localAdminProbesAllowed, fetchDirectories]);

  const queryPath = browsePath ?? (filtering && value.trim() && open ? value.trim() : undefined);

  useEffect(() => {
    if (!open || isRemote || !access.localAdminProbesAllowed || !queryPath) return;
    const controller = new AbortController();
    void fetchDirectories(queryPath, controller.signal, false);
    return () => controller.abort();
  }, [open, isRemote, access.localAdminProbesAllowed, queryPath, fetchDirectories]);

  const home = rootListing?.home ?? browseListing?.home;
  const needle = filtering ? value.trim().toLowerCase() : '';
  const isBrowsing = !!browsePath;

  const filteredRecent = useMemo(() => {
    if (isBrowsing) return [];
    if (!needle) return recent.slice(0, 6);
    return recent.filter((item) => item.path.toLowerCase().includes(needle)).slice(0, 6);
  }, [recent, needle, isBrowsing]);

  const recentSet = useMemo(() => new Set(recent.map((item) => item.path)), [recent]);

  const suggestedRepos = useMemo(() => {
    if (isRemote || isBrowsing) return [];
    const list = rootListing?.suggested ?? [];
    return list
      .filter((entry) => {
        if (recentSet.has(entry.path)) return false;
        if (!needle) return true;
        return (
          entry.name.toLowerCase().includes(needle) || entry.path.toLowerCase().includes(needle)
        );
      })
      .slice(0, 8);
  }, [isRemote, isBrowsing, rootListing?.suggested, recentSet, needle]);

  const activeListing = isBrowsing ? browseListing : (browseListing ?? rootListing);
  const browseEntries = useMemo(() => {
    if (isRemote) return [];
    const entries = activeListing?.entries ?? [];
    if (isBrowsing) return entries;
    if (needle && (value.includes('/') || value.includes('\\'))) return entries.slice(0, 12);
    return [];
  }, [isRemote, activeListing?.entries, isBrowsing, needle, value]);

  const pick = (nextPath: string) => {
    onChange(nextPath);
    setOpen(false);
    setBrowsePath(undefined);
    setFiltering(false);
  };

  return (
    <div ref={wrapRef} className={className ? `pier-dir-picker ${className}` : 'pier-dir-picker'}>
      <div className={'pier-dir-input-wrap' + (open && !disabled ? ' is-open' : '')}>
        <input
          type="text"
          className="pier-dir-input"
          aria-label={ariaLabel ?? (isEn ? 'Working directory' : '工作目录')}
          data-testid="pier-dir-input"
          value={value}
          disabled={disabled}
          placeholder={
            placeholder ??
            (isRemote
              ? isEn
                ? 'Enter remote directory path…'
                : '输入远端设备目录路径…'
              : isEn
                ? 'Select or browse project directory…'
                : '选择或浏览本机项目目录…')
          }
          onFocus={() => {
            if (!disabled) setOpen(true);
          }}
          onChange={(e) => {
            setBrowsePath(undefined);
            setFiltering(true);
            onChange(e.target.value);
            if (!open && !disabled) setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && open) {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            } else if (e.key === 'ArrowDown' && !open && !disabled) {
              setOpen(true);
            }
          }}
        />
        <button
          type="button"
          className="pier-dir-toggle"
          disabled={disabled}
          data-testid="pier-dir-toggle"
          aria-label={isEn ? 'Browse directories' : '展开目录浏览'}
          onClick={() => setOpen((prev) => !prev)}
        >
          {open ? '▴' : '▾'}
        </button>
      </div>

      {open && !disabled && (
        <div
          className="pier-dir-popover"
          role="region"
          aria-label={isEn ? 'Directory browser' : '目录选择器'}
          data-testid="pier-dir-popover"
        >
          <div className="pier-dir-bar">
            {!isRemote && isBrowsing && activeListing ? (
              <>
                <button
                  type="button"
                  className="pier-btn is-subtle"
                  onClick={() => setBrowsePath(undefined)}
                >
                  {isEn ? 'Suggested' : '推荐'}
                </button>
                {activeListing.parent && (
                  <button
                    type="button"
                    className="pier-btn is-subtle"
                    data-testid="pier-dir-up"
                    onClick={() => setBrowsePath(activeListing.parent)}
                  >
                    {isEn ? 'Up' : '上级'}
                  </button>
                )}
                <span className="pier-dir-current" title={activeListing.current}>
                  {compactHomePath(activeListing.current, home)}
                </span>
                <button
                  type="button"
                  className="pier-btn is-primary"
                  data-testid="pier-dir-use-current"
                  onClick={() => pick(activeListing.current)}
                >
                  {isEn ? 'Select' : '选用此目录'}
                </button>
              </>
            ) : !isRemote ? (
              <>
                <span className="pier-muted-text">
                  {isEn ? 'Pick a folder or type path' : '点选目录或直接输入'}
                </span>
                <button
                  type="button"
                  className="pier-btn is-subtle"
                  data-testid="pier-dir-browse"
                  onClick={() => setBrowsePath(value.trim() || home || '/')}
                >
                  {isEn ? 'Browse local' : '浏览本机目录'}
                </button>
              </>
            ) : (
              <span className="pier-muted-text">
                {isEn ? 'Recent directories on remote device' : '该设备上的最近项目目录'}
              </span>
            )}
          </div>

          {error && <div className="pier-alert is-danger">{error}</div>}

          <div className="pier-dir-scroll">
            {filteredRecent.length > 0 && (
              <div className="pier-dir-group">
                <div className="pier-dir-group-title">{isEn ? 'Recent' : '最近目录'}</div>
                {filteredRecent.map((item) => (
                  <button
                    key={item.path}
                    type="button"
                    className={'pier-dir-row' + (value.trim() === item.path ? ' is-active' : '')}
                    onClick={() => pick(item.path)}
                  >
                    <span className="pier-dir-row-copy">
                      <strong>{basenameOf(item.path)}</strong>
                      <small title={item.path}>{compactHomePath(item.path, home)}</small>
                    </span>
                    <span className="pier-pill">{item.count}</span>
                  </button>
                ))}
              </div>
            )}

            {suggestedRepos.length > 0 && (
              <div className="pier-dir-group">
                <div className="pier-dir-group-title">
                  {isEn ? 'Detected Projects' : '探测到的项目'}
                </div>
                {suggestedRepos.map((entry) => (
                  <div key={entry.path} className="pier-dir-row-wrap">
                    <button
                      type="button"
                      className={'pier-dir-row' + (value.trim() === entry.path ? ' is-active' : '')}
                      onClick={() => pick(entry.path)}
                    >
                      <span className="pier-dir-row-copy">
                        <span className="pier-dir-row-title">
                          <strong>{entry.name}</strong>
                          {entry.isRepo && <span className="pier-pill">Git</span>}
                        </span>
                        <small title={entry.path}>{compactHomePath(entry.path, home)}</small>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="pier-dir-drill"
                      aria-label={isEn ? `Open ${entry.name}` : `进入 ${entry.name}`}
                      onClick={() => setBrowsePath(entry.path)}
                    >
                      ›
                    </button>
                  </div>
                ))}
              </div>
            )}

            {browseEntries.length > 0 && (
              <div className="pier-dir-group">
                <div className="pier-dir-group-title">
                  {isBrowsing
                    ? isEn
                      ? 'Subdirectories'
                      : '子目录'
                    : isEn
                      ? 'Matches'
                      : '匹配路径'}
                </div>
                {browseEntries.map((entry) => (
                  <div key={entry.path} className="pier-dir-row-wrap">
                    <button
                      type="button"
                      className={'pier-dir-row' + (value.trim() === entry.path ? ' is-active' : '')}
                      data-testid="pier-dir-entry"
                      onClick={() => pick(entry.path)}
                    >
                      <span className="pier-dir-row-copy">
                        <span className="pier-dir-row-title">
                          <strong>{entry.name}</strong>
                          {entry.isRepo && <span className="pier-pill">Git</span>}
                        </span>
                        <small title={entry.path}>{compactHomePath(entry.path, home)}</small>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="pier-dir-drill"
                      aria-label={isEn ? `Open ${entry.name}` : `进入 ${entry.name}`}
                      onClick={() => setBrowsePath(entry.path)}
                    >
                      ›
                    </button>
                  </div>
                ))}
              </div>
            )}

            {filteredRecent.length === 0 &&
              suggestedRepos.length === 0 &&
              browseEntries.length === 0 && (
                <div className="pier-empty-note">
                  {loading
                    ? isEn
                      ? 'Scanning directories…'
                      : '正在探测目录…'
                    : isEn
                      ? 'No matching subdirectories. Enter any absolute path directly.'
                      : '暂无匹配目录，可直接输入绝对路径。'}
                </div>
              )}
          </div>
        </div>
      )}
    </div>
  );
}
