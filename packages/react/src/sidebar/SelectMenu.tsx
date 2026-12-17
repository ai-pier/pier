import { useEffect, useId, useMemo, useRef, useState } from 'react';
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
import { Icon, type IconName } from './Icon.tsx';

export interface SelectMenuOption {
  value: string;
  label: string;
  description?: string;
  badge?: string;
  icon?: IconName;
  dot?: 'online' | 'offline';
  disabled?: boolean;
}

export function SelectMenu({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder = '请选择…',
  variant = 'field',
  align = 'start',
  leadingIcon,
  disabled = false,
  className,
  testId,
  sidebar,
  theme,
  minMenuWidth = 156,
}: {
  value: string;
  options: readonly SelectMenuOption[];
  onChange(nextValue: string): void;
  ariaLabel: string;
  placeholder?: string;
  variant?: 'quiet' | 'pill' | 'field';
  align?: 'start' | 'end';
  leadingIcon?: IconName;
  disabled?: boolean;
  className?: string;
  testId?: string;
  sidebar?: boolean;
  theme?: 'light' | 'dark';
  minMenuWidth?: number;
}) {
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(-1);
  const listId = useId();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectedIndex = useMemo(
    () => options.findIndex((item) => item.value === value),
    [options, value],
  );
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;

  const { refs, floatingStyles, context } = useFloating({
    open: open && !disabled,
    onOpenChange(next) {
      setOpen(next);
      if (next) {
        setHighlighted(selectedIndex >= 0 ? selectedIndex : 0);
      }
    },
    strategy: 'fixed',
    placement: align === 'end' ? 'bottom-end' : 'bottom-start',
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(6),
      flip({ padding: 12 }),
      shift({ padding: 12 }),
      size({
        padding: 12,
        apply({ rects, availableHeight, availableWidth, elements }) {
          const targetMin = Math.max(rects.reference.width, minMenuWidth);
          elements.floating.style.minWidth = `${Math.min(targetMin, availableWidth)}px`;
          elements.floating.style.maxWidth = `${Math.min(Math.max(rects.reference.width, 320), availableWidth)}px`;
          elements.floating.style.setProperty('--select-max-h', `${availableHeight}px`);
        },
      }),
    ],
  });

  const click = useClick(context, { enabled: !disabled });
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: 'listbox' });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);

  useEffect(() => {
    if (!open) return;
    const idx = highlighted >= 0 ? highlighted : Math.max(0, selectedIndex);
    optionRefs.current[idx]?.scrollIntoView({ block: 'nearest' });
  }, [open, highlighted, selectedIndex]);

  function moveHighlight(delta: number) {
    if (!options.length) return;
    let next = highlighted >= 0 ? highlighted : Math.max(0, selectedIndex);
    for (let step = 0; step < options.length; step++) {
      next = (next + delta + options.length) % options.length;
      if (!options[next]?.disabled) {
        setHighlighted(next);
        return;
      }
    }
  }

  function pick(option: SelectMenuOption) {
    if (option.disabled) return;
    if (option.value !== value) onChange(option.value);
    setOpen(false);
    (refs.domReference.current as HTMLElement | null)?.focus();
  }

  function handleKeyDown(event: React.KeyboardEvent) {
    if (disabled) return;
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === ' ') {
        event.preventDefault();
        setOpen(true);
        setHighlighted(selectedIndex >= 0 ? selectedIndex : 0);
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
      event.preventDefault();
      const first = options.findIndex((o) => !o.disabled);
      if (first >= 0) setHighlighted(first);
    } else if (event.key === 'End') {
      event.preventDefault();
      for (let i = options.length - 1; i >= 0; i--) {
        if (!options[i]?.disabled) {
          setHighlighted(i);
          break;
        }
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const target = options[highlighted];
      if (target) pick(target);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  }

  const triggerIcon = leadingIcon ?? selected?.icon;

  return (
    <>
      <button
        ref={refs.setReference}
        data-pier-select=""
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open && !disabled}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        data-testid={testId}
        data-value={value}
        disabled={disabled}
        className={
          `select-menu-trigger is-${variant}` +
          (open && !disabled ? ' is-open' : '') +
          (className ? ` ${className}` : '')
        }
        title={selected?.label ?? placeholder}
        {...getReferenceProps({ onKeyDown: handleKeyDown })}
      >
        {triggerIcon && (
          <span className="select-menu-lead-icon" aria-hidden="true">
            <Icon name={triggerIcon} size={variant === 'quiet' ? 12 : 13} />
          </span>
        )}
        <span className="select-menu-value">{selected?.label ?? placeholder}</span>
        <span className="select-menu-chevron" aria-hidden="true">
          <Icon name="chevronDown" size={variant === 'quiet' ? 11 : 13} />
        </span>
      </button>

      {open && !disabled && (
        <FloatingPortal
          root={refs.domReference.current?.closest<HTMLElement>('[role="dialog"]') ?? undefined}
        >
          <div
            ref={refs.setFloating}
            data-pier-select=""
            id={listId}
            style={floatingStyles}
            className="select-menu-popover"
            data-pier-sidebar={sidebar ? '' : undefined}
            data-pier-ui={sidebar ? '' : undefined}
            data-pier-theme={theme}
            data-testid={testId ? `${testId}-listbox` : undefined}
            {...getFloatingProps({
              'aria-label': ariaLabel,
              onKeyDown: handleKeyDown,
            })}
          >
            <div className="select-menu-list">
              {options.map((option, index) => {
                const isSelected = option.value === value;
                const isHighlighted = index === highlighted;
                return (
                  <button
                    key={option.value}
                    ref={(el) => {
                      optionRefs.current[index] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-value={option.value}
                    disabled={option.disabled}
                    className={
                      'select-menu-option' +
                      (isSelected ? ' is-selected' : '') +
                      (isHighlighted ? ' is-highlighted' : '')
                    }
                    onMouseEnter={() => {
                      if (!option.disabled) setHighlighted(index);
                    }}
                    onClick={() => pick(option)}
                  >
                    <span className="select-menu-option-main">
                      {option.dot && (
                        <span className={'select-menu-dot is-' + option.dot} aria-hidden="true" />
                      )}
                      {option.icon && !option.dot && <Icon name={option.icon} size={13} />}
                      <span className="select-menu-option-copy">
                        <span className="select-menu-option-label">{option.label}</span>
                        {option.description && (
                          <small className="select-menu-option-desc">{option.description}</small>
                        )}
                      </span>
                    </span>
                    <span className="select-menu-option-tail">
                      {option.badge && <span className="ctrl-micro-tag">{option.badge}</span>}
                      {isSelected && <Icon name="check" size={13} />}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </FloatingPortal>
      )}
    </>
  );
}
