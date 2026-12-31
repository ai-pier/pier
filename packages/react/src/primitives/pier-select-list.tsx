import {
  useEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type RefObject,
} from 'react';
import type { PierLocale, PierTheme } from './shared.ts';
import { focusInputIfDesktop } from './focus-guard.ts';

const MOBILE_MEDIA_QUERY = '(max-width: 760px)';
let nextSelectInstanceSeq = 0;

export interface PierSelectOption {
  value: string;
  label: string;
  /** Optional concise label shown inside the closed trigger instead of `label`. */
  triggerLabel?: string;
  description?: string;
  badge?: string;
  group?: string;
  disabled?: boolean;
}

export function makeSelectInstanceId(): string {
  nextSelectInstanceSeq += 1;
  const nonce = Math.random().toString(36).slice(2, 7);
  return `pier-select-${nextSelectInstanceSeq}-${nonce}`;
}

export function useIsMobileViewport(): boolean {
  const [mobile, setMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(MOBILE_MEDIA_QUERY);
    const onChange = () => setMobile(media.matches);
    onChange();
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onChange);
      return () => media.removeEventListener('change', onChange);
    }
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }, []);

  return mobile;
}

export function resolveSelectLocale(explicit?: PierLocale): PierLocale {
  if (explicit) return explicit;
  if (typeof document !== 'undefined') {
    const lang = document.documentElement?.lang?.trim() ?? '';
    if (/^en\b/i.test(lang)) return 'en';
  }
  return 'zh';
}

export function detectSelectTheme(
  el: HTMLElement | null,
  explicit?: PierTheme,
): PierTheme | undefined {
  if (explicit) return explicit;
  if (!el) return undefined;
  const scoped = el.closest<HTMLElement>('[data-pier-theme]');
  const scopedTheme = scoped?.getAttribute('data-pier-theme');
  if (scopedTheme === 'dark' || scopedTheme === 'light') return scopedTheme;
  const host = el.closest<HTMLElement>('[data-theme]') ?? document.documentElement;
  const hostTheme = host?.getAttribute('data-theme');
  if (hostTheme === 'dark' || hostTheme === 'light') return hostTheme;
  return undefined;
}

export function SelectChevronIcon() {
  return (
    <svg
      aria-hidden="true"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function SelectCloseIcon() {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    >
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 13l4 4L19 7" />
    </svg>
  );
}

export interface PierSelectListProps {
  listboxId: string;
  title: string;
  isEn: boolean;
  isMobile: boolean;
  multiple: boolean;
  showSearch: boolean;
  query: string;
  searchPlaceholder: string;
  emptyText: string;
  testId?: string;
  filteredOptions: readonly PierSelectOption[];
  selectedSet: ReadonlySet<string>;
  highlighted: number;
  searchInputRef: RefObject<HTMLInputElement | null>;
  optionRefs: MutableRefObject<Array<HTMLButtonElement | null>>;
  onQueryChange(next: string): void;
  onHighlight(index: number): void;
  onSelect(option: PierSelectOption): void;
  onNavigationKey(event: ReactKeyboardEvent, inSearchInput: boolean): void;
}

export function PierSelectList({
  listboxId,
  title,
  isEn,
  isMobile,
  multiple,
  showSearch,
  query,
  searchPlaceholder,
  emptyText,
  testId,
  filteredOptions,
  selectedSet,
  highlighted,
  searchInputRef,
  optionRefs,
  onQueryChange,
  onHighlight,
  onSelect,
  onNavigationKey,
}: PierSelectListProps) {
  return (
    <>
      {showSearch && (
        <div className="pier-select-search">
          <span className="pier-select-search-icon" aria-hidden="true">
            <SearchIcon />
          </span>
          <input
            ref={searchInputRef}
            type="search"
            className="pier-select-search-input"
            value={query}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            aria-controls={listboxId}
            aria-activedescendant={
              filteredOptions[highlighted] ? listboxId + '-opt-' + highlighted : undefined
            }
            data-testid={testId ? `${testId}-search` : undefined}
            onChange={(event) => {
              onQueryChange(event.target.value);
              onHighlight(0);
            }}
            onKeyDown={(event) => onNavigationKey(event, true)}
          />
          {query && (
            <button
              type="button"
              className="pier-select-search-clear"
              aria-label={isEn ? 'Clear search' : '清空搜索'}
              onClick={() => {
                onQueryChange('');
                onHighlight(0);
                focusInputIfDesktop(searchInputRef.current, { preventScroll: true });
              }}
            >
              ×
            </button>
          )}
        </div>
      )}

      <div
        id={listboxId}
        role="listbox"
        aria-label={title}
        aria-multiselectable={multiple || undefined}
        data-testid={testId ? `${testId}-listbox` : undefined}
        className="pier-select-list"
      >
        {filteredOptions.length === 0 ? (
          <div className="pier-select-empty" role="status">
            {emptyText}
          </div>
        ) : (
          filteredOptions.map((option, index) => {
            const prevGroup = index > 0 ? filteredOptions[index - 1]?.group : undefined;
            const showGroupHeader = Boolean(option.group && option.group !== prevGroup);
            const isSelected = selectedSet.has(option.value);
            const isHighlighted = index === highlighted;
            return (
              <div key={`${option.group ?? ''}\u0000${option.value}`} role="none">
                {showGroupHeader && (
                  <div className="pier-select-group-label" role="presentation">
                    {option.group}
                  </div>
                )}
                <button
                  id={`${listboxId}-opt-${index}`}
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={option.disabled || undefined}
                  data-value={option.value}
                  disabled={option.disabled}
                  className={
                    'pier-select-option' +
                    (isSelected ? ' is-selected' : '') +
                    (isHighlighted ? ' is-highlighted' : '')
                  }
                  onMouseMove={() => {
                    if (!isMobile && !option.disabled && !isHighlighted) onHighlight(index);
                  }}
                  onClick={() => onSelect(option)}
                >
                  <span className="pier-select-option-copy">
                    <span className="pier-select-option-label">{option.label}</span>
                    {option.description && (
                      <small className="pier-select-option-desc">{option.description}</small>
                    )}
                  </span>
                  <span className="pier-select-option-tail">
                    {option.badge && (
                      <span className="pier-select-option-badge">{option.badge}</span>
                    )}
                    {isSelected && (
                      <span className="pier-select-option-check" aria-hidden="true">
                        <CheckIcon />
                      </span>
                    )}
                  </span>
                </button>
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
