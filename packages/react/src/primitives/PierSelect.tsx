import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  size,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import type { PierLocale, PierTheme } from './shared.ts';
import { focusInputIfDesktop } from './focus-guard.ts';
import {
  detectSelectTheme,
  makeSelectInstanceId,
  PierSelectList,
  resolveSelectLocale,
  SelectChevronIcon,
  SelectCloseIcon,
  useIsMobileViewport,
  type PierSelectOption,
} from './pier-select-list.tsx';

export type { PierSelectOption };

const AUTO_SEARCH_THRESHOLD = 6;

export interface PierSelectProps {
  value: string;
  options: readonly PierSelectOption[];
  onChange?: (nextValue: string) => void;
  /** Multi-select mode; reads `values` and invokes `onChangeMultiple`. */
  multiple?: boolean;
  values?: readonly string[];
  onChangeMultiple?: (nextValues: string[]) => void;
  id?: string;
  name?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  /** Sheet title on mobile and accessible listbox name; defaults to `ariaLabel`. */
  title?: string;
  placeholder?: string;
  /** Show search filter bar: `'auto'` (default) enables it when `options.length >= 6`. */
  searchable?: boolean | 'auto';
  searchPlaceholder?: string;
  emptyText?: string;
  variant?: 'field' | 'compact' | 'inline';
  leading?: ReactNode;
  align?: 'start' | 'end';
  disabled?: boolean;
  required?: boolean;
  locked?: boolean;
  locale?: PierLocale;
  theme?: PierTheme;
  className?: string;
  popoverClassName?: string;
  testId?: string;
  minMenuWidth?: number;
}

export function PierSelect({
  value,
  options,
  onChange,
  multiple = false,
  values,
  onChangeMultiple,
  id,
  name,
  ariaLabel,
  ariaLabelledBy,
  title,
  placeholder,
  searchable = 'auto',
  searchPlaceholder,
  emptyText,
  variant = 'field',
  leading,
  align = 'start',
  disabled = false,
  required = false,
  locked = false,
  locale,
  theme,
  className,
  popoverClassName,
  testId,
  minMenuWidth = 176,
}: PierSelectProps) {
  const isMobile = useIsMobileViewport();
  const isEn = resolveSelectLocale(locale) === 'en';
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlighted, setHighlighted] = useState(-1);
  const [resolvedTheme, setResolvedTheme] = useState<PierTheme | undefined>(theme);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);

  const triggerElRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pressStartedOnBackdrop = useRef(false);

  const [instanceId] = useState(makeSelectInstanceId);
  const listboxId = `${instanceId}-listbox`;
  const sheetTitleId = `${instanceId}-title`;

  const effectiveOpen = open && !disabled;
  const selectedValues = useMemo(
    () => (multiple ? (values ?? []) : value !== undefined ? [value] : []),
    [multiple, values, value],
  );
  const selectedSet = useMemo(() => new Set(selectedValues), [selectedValues]);
  const selectedOption = useMemo(
    () => (multiple ? undefined : options.find((opt) => opt.value === value)),
    [multiple, options, value],
  );

  const showSearch =
    searchable === true || (searchable !== false && options.length >= AUTO_SEARCH_THRESHOLD);

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((opt) => {
      const hay = [opt.label, opt.description, opt.badge, opt.group, opt.value]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [options, query]);

  const firstSelectableIndex = useCallback(
    (list: readonly PierSelectOption[]) => {
      const activeIdx = list.findIndex((opt) => !opt.disabled && selectedSet.has(opt.value));
      if (activeIdx >= 0) return activeIdx;
      return list.findIndex((opt) => !opt.disabled);
    },
    [selectedSet],
  );

  const openMenu = useCallback(() => {
    if (disabled) return;
    const triggerEl = triggerElRef.current;
    setResolvedTheme(detectSelectTheme(triggerEl, theme));
    setPortalRoot(triggerEl?.closest<HTMLDialogElement>('dialog[open]') ?? null);
    setQuery('');
    setHighlighted(firstSelectableIndex(options));
    setOpen(true);
  }, [disabled, firstSelectableIndex, options, theme]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    setQuery('');
    if (restoreFocus) {
      triggerElRef.current?.focus({ preventScroll: true });
    }
  }, []);

  // A plugin bundle may own a separate React root. Let the host stack its open selector.
  useEffect(() => {
    if (!effectiveOpen) return;
    const controller = new AbortController();
    triggerElRef.current?.dispatchEvent(
      new CustomEvent('pier:select-open', {
        bubbles: true,
        detail: { dismiss: () => closeMenu(true), signal: controller.signal },
      }),
    );
    return () => controller.abort();
  }, [effectiveOpen, closeMenu]);

  const handleFloatingOpenChange = useCallback(
    (next: boolean) => {
      if (next) openMenu();
      else closeMenu(false);
    },
    [openMenu, closeMenu],
  );

  const { refs, floatingStyles, context } = useFloating({
    open: effectiveOpen && !isMobile,
    onOpenChange: handleFloatingOpenChange,
    strategy: 'fixed',
    placement: align === 'end' ? 'bottom-end' : 'bottom-start',
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(6),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      size({
        padding: 8,
        apply({ rects, availableHeight, availableWidth, elements }) {
          const minW = Math.min(Math.max(rects.reference.width, minMenuWidth), availableWidth);
          const maxW = Math.min(Math.max(rects.reference.width, 340), availableWidth);
          const maxH = Math.max(120, Math.min(320, availableHeight));
          elements.floating.style.minWidth = `${minW}px`;
          elements.floating.style.maxWidth = `${maxW}px`;
          elements.floating.style.setProperty('--pier-select-max-h', `${maxH}px`);
        },
      }),
    ],
  });

  const setTriggerRef = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerElRef.current = node;
      refs.setReference(node);
    },
    [refs],
  );

  const click = useClick(context, { enabled: !disabled && !isMobile });
  const dismiss = useDismiss(context, { enabled: effectiveOpen && !isMobile });
  const role = useRole(context, { role: 'listbox' });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);

  useEffect(() => {
    if (!effectiveOpen) return;
    if (!filteredOptions[highlighted] || filteredOptions[highlighted].disabled) {
      setHighlighted(firstSelectableIndex(filteredOptions));
    }
  }, [effectiveOpen, filteredOptions, highlighted, firstSelectableIndex]);

  useEffect(() => {
    if (!effectiveOpen) return;
    if (!isMobile && showSearch) {
      focusInputIfDesktop(searchInputRef.current, { preventScroll: true });
    }
  }, [effectiveOpen, isMobile, showSearch]);

  useEffect(() => {
    if (!effectiveOpen || highlighted < 0) return;
    optionRefs.current[highlighted]?.scrollIntoView({ block: 'nearest' });
  }, [effectiveOpen, highlighted]);

  useEffect(() => {
    if (!effectiveOpen || !isMobile) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [effectiveOpen, isMobile, closeMenu]);

  const moveHighlight = useCallback(
    (delta: number) => {
      if (!filteredOptions.length) return;
      let next = highlighted >= 0 ? highlighted : 0;
      for (let step = 0; step < filteredOptions.length; step++) {
        next = (next + delta + filteredOptions.length) % filteredOptions.length;
        if (!filteredOptions[next]?.disabled) {
          setHighlighted(next);
          return;
        }
      }
    },
    [filteredOptions, highlighted],
  );

  const selectOption = useCallback(
    (option: PierSelectOption) => {
      if (option.disabled) return;
      if (multiple) {
        const next = selectedSet.has(option.value)
          ? selectedValues.filter((item) => item !== option.value)
          : [...selectedValues, option.value];
        onChangeMultiple?.(next);
        return;
      }
      if (option.value !== value) {
        onChange?.(option.value);
      }
      closeMenu(true);
    },
    [multiple, selectedSet, selectedValues, onChangeMultiple, value, onChange, closeMenu],
  );

  const handleNavigationKey = useCallback(
    (event: ReactKeyboardEvent, inSearchInput = false) => {
      if (disabled || event.defaultPrevented || event.nativeEvent.isComposing) return;
      if (!effectiveOpen) {
        if (
          event.key === 'ArrowDown' ||
          event.key === 'ArrowUp' ||
          event.key === ' ' ||
          event.key === 'Enter'
        ) {
          event.preventDefault();
          openMenu();
        }
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveHighlight(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveHighlight(-1);
      } else if (event.key === 'Home') {
        if (inSearchInput && query.length > 0) return;
        event.preventDefault();
        const first = filteredOptions.findIndex((o) => !o.disabled);
        if (first >= 0) setHighlighted(first);
      } else if (event.key === 'End') {
        if (inSearchInput && query.length > 0) return;
        event.preventDefault();
        for (let i = filteredOptions.length - 1; i >= 0; i--) {
          if (!filteredOptions[i]?.disabled) {
            setHighlighted(i);
            break;
          }
        }
      } else if (event.key === 'Enter' || (!inSearchInput && event.key === ' ')) {
        event.preventDefault();
        const target = filteredOptions[highlighted];
        if (target) selectOption(target);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      } else if (event.key === 'Tab') {
        closeMenu(false);
      }
    },
    [
      disabled,
      effectiveOpen,
      openMenu,
      moveHighlight,
      query.length,
      filteredOptions,
      highlighted,
      selectOption,
      closeMenu,
    ],
  );

  const defaultPlaceholder = placeholder ?? (isEn ? 'Select…' : '请选择…');
  const resolvedTitle = title ?? ariaLabel ?? (isEn ? 'Select an option' : '请选择');
  const resolvedSearchPlaceholder = searchPlaceholder ?? (isEn ? 'Search options…' : '搜索选项…');
  const resolvedEmptyText = emptyText ?? (isEn ? 'No matching options' : '没有匹配的选项');

  let displayLabel = defaultPlaceholder;
  let isPlaceholder = true;
  if (multiple) {
    if (selectedValues.length > 0) {
      const labels = selectedValues.map(
        (val) => options.find((opt) => opt.value === val)?.label ?? val,
      );
      displayLabel = labels.join(', ');
      isPlaceholder = false;
    }
  } else if (selectedOption) {
    displayLabel = selectedOption.triggerLabel ?? selectedOption.label;
    isPlaceholder = false;
  }

  const activeDescendantId =
    effectiveOpen && highlighted >= 0 && filteredOptions[highlighted]
      ? `${listboxId}-opt-${highlighted}`
      : undefined;

  const listContent = (
    <PierSelectList
      listboxId={listboxId}
      title={resolvedTitle}
      isEn={isEn}
      isMobile={isMobile}
      multiple={multiple}
      showSearch={showSearch}
      query={query}
      searchPlaceholder={resolvedSearchPlaceholder}
      emptyText={resolvedEmptyText}
      testId={testId}
      filteredOptions={filteredOptions}
      selectedSet={selectedSet}
      highlighted={highlighted}
      searchInputRef={searchInputRef}
      optionRefs={optionRefs}
      onQueryChange={setQuery}
      onHighlight={setHighlighted}
      onSelect={selectOption}
      onNavigationKey={handleNavigationKey}
    />
  );

  const triggerExtraProps = isMobile
    ? {
        onClick: () => {
          if (effectiveOpen) closeMenu(false);
          else openMenu();
        },
        onKeyDown: (event: ReactKeyboardEvent) => handleNavigationKey(event, false),
      }
    : getReferenceProps({
        onKeyDown: (event: ReactKeyboardEvent) => handleNavigationKey(event, false),
      });

  return (
    <>
      {name && (
        <input
          type="hidden"
          name={name}
          value={multiple ? JSON.stringify(selectedValues) : value}
        />
      )}
      <button
        ref={setTriggerRef}
        {...triggerExtraProps}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={effectiveOpen}
        aria-controls={effectiveOpen ? listboxId : undefined}
        aria-activedescendant={activeDescendantId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-required={required || undefined}
        data-pier-select-root=""
        data-pier-select-trigger=""
        data-pier-theme={theme}
        data-testid={testId}
        data-value={multiple ? selectedValues.join(',') : value}
        data-locked={locked ? 'true' : undefined}
        disabled={disabled}
        title={displayLabel}
        className={
          `pier-select-trigger is-${variant}` +
          (effectiveOpen ? ' is-open' : '') +
          (isPlaceholder ? ' is-placeholder' : '') +
          (locked ? ' is-locked' : '') +
          (className ? ` ${className}` : '')
        }
      >
        {leading && (
          <span className="pier-select-leading" aria-hidden="true">
            {leading}
          </span>
        )}
        <span className="pier-select-value">{displayLabel}</span>
        <span className="pier-select-chevron" aria-hidden="true">
          <SelectChevronIcon />
        </span>
      </button>

      {effectiveOpen && !isMobile && (
        <FloatingPortal root={portalRoot ?? undefined}>
          <div
            ref={refs.setFloating}
            style={floatingStyles}
            data-pier-select-root=""
            data-pier-ui=""
            data-pier-theme={resolvedTheme}
            data-pier-floating-overlay="popover"
            data-testid={testId ? `${testId}-popover` : 'pier-select-popover'}
            className={'pier-select-popover' + (popoverClassName ? ` ${popoverClassName}` : '')}
            {...getFloatingProps({
              id: undefined,
              role: 'presentation',
              onKeyDown: (event: ReactKeyboardEvent) => {
                if (event.target !== searchInputRef.current) handleNavigationKey(event, false);
              },
            })}
          >
            {listContent}
          </div>
        </FloatingPortal>
      )}

      {effectiveOpen && isMobile && (
        <FloatingPortal root={portalRoot ?? undefined}>
          <div
            className="pier-select-sheet-backdrop"
            data-pier-select-root=""
            data-pier-ui=""
            data-pier-theme={resolvedTheme}
            data-pier-floating-overlay="modal"
            data-testid={testId ? `${testId}-sheet-backdrop` : 'pier-select-sheet-backdrop'}
            onPointerDown={(event) => {
              pressStartedOnBackdrop.current = event.target === event.currentTarget;
            }}
            onClick={(event) => {
              const hitBackdrop =
                event.target === event.currentTarget && pressStartedOnBackdrop.current;
              pressStartedOnBackdrop.current = false;
              if (hitBackdrop) closeMenu(true);
            }}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby={sheetTitleId}
              onKeyDown={(event) => {
                if (
                  event.target !== searchInputRef.current &&
                  !(event.target as HTMLElement).closest('header')
                )
                  handleNavigationKey(event);
              }}
              className={'pier-select-sheet' + (popoverClassName ? ` ${popoverClassName}` : '')}
              data-testid={testId ? `${testId}-sheet` : 'pier-select-sheet'}
            >
              <div className="pier-select-sheet-handle" aria-hidden="true" />
              <header className="pier-select-sheet-header">
                <h2 id={sheetTitleId} className="pier-select-sheet-title">
                  {resolvedTitle}
                </h2>
                {multiple && (
                  <button
                    type="button"
                    className="pier-select-sheet-done"
                    onClick={() => closeMenu(true)}
                  >
                    {isEn ? 'Done' : '完成'}
                  </button>
                )}
                <button
                  type="button"
                  className="pier-select-sheet-close"
                  aria-label={isEn ? 'Close' : '关闭'}
                  data-testid="pier-select-sheet-close"
                  onClick={() => closeMenu(true)}
                >
                  <SelectCloseIcon />
                </button>
              </header>
              {listContent}
            </section>
          </div>
        </FloatingPortal>
      )}
    </>
  );
}
