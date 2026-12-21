import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  autoUpdate,
  flip,
  offset,
  shift,
  size,
  useDismiss,
  useFloating,
  useInteractions,
} from '@floating-ui/react';
import { formatMatterSummaryLabel } from './home-env-format.ts';
import { useMobileOverlay } from './mobile/useMobileNavStack.ts';
import { useMobileViewport } from './thread-header/useHeaderDensity.ts';

export interface MatterSummaryState {
  hasPlugin: boolean;
  label: string;
  tone: 'bound' | 'auto' | 'standalone';
}

const EMPTY_MATTER_SUMMARY: MatterSummaryState = {
  hasPlugin: false,
  label: '',
  tone: 'standalone',
};

const CHILD_POPOVER_SELECTOR =
  '[data-testid="dir-picker-popover"], .select-menu-popover, [data-testid="mn-home-scope-popover"]';
const BLOCKING_DIALOG_SELECTOR =
  '[data-testid="mn-drawer"], [data-testid="permission-confirm-dialog"]';
const NESTED_SURFACE_SELECTOR =
  '.dir-popover, .select-menu-popover, [data-testid="mn-home-scope-popover"], [data-testid="mn-drawer"], [data-testid="permission-confirm-dialog"]';

function isInsideNestedSurface(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(NESTED_SURFACE_SELECTOR));
}

function readMatterSummary(container: HTMLElement | null, isEn: boolean): MatterSummaryState {
  if (!container) return EMPTY_MATTER_SUMMARY;

  const mnPill = container.querySelector<HTMLElement>('[data-testid="mn-home-scope-pill"]');
  if (mnPill) {
    const label =
      mnPill.querySelector('.mn-ctx-pill-label')?.textContent?.trim() ||
      mnPill.textContent?.trim() ||
      '';
    const isBound = mnPill.classList.contains('is-bound');
    const isAuto = !isBound && (label === '自动归组' || label === 'Auto-group');
    return {
      hasPlugin: true,
      label,
      tone: isBound ? 'bound' : isAuto ? 'auto' : 'standalone',
    };
  }

  const matterSelect = container.querySelector<HTMLSelectElement>(
    '[data-testid="new-session-matter-row"] select[aria-label="所属事项"]',
  );
  if (matterSelect) {
    const rawLabel =
      matterSelect.selectedOptions[0]?.textContent?.trim() || (isEn ? 'Standalone' : '独立会话');
    const isBound = Boolean(matterSelect.value);
    return {
      hasPlugin: true,
      label: isBound ? formatMatterSummaryLabel(rawLabel) : rawLabel,
      tone: isBound ? 'bound' : 'standalone',
    };
  }

  return container.querySelector('button, select, input, a')
    ? { hasPlugin: true, label: '', tone: 'standalone' }
    : EMPTY_MATTER_SUMMARY;
}

export function useNewSessionEnvironment({
  pluginData,
  isEn,
  seedNonce = 0,
}: {
  pluginData: Record<string, unknown>;
  isEn: boolean;
  seedNonce?: number;
}) {
  const [open, setOpen] = useState(false);
  const [matterSummary, setMatterSummary] = useState<MatterSummaryState>(EMPTY_MATTER_SUMMARY);
  const mobile = useMobileViewport();
  const summaryBtnRef = useRef<HTMLButtonElement | null>(null);
  const matterSlotRef = useRef<HTMLDivElement | null>(null);
  const prevSeedRef = useRef(seedNonce);

  useEffect(() => {
    if (prevSeedRef.current === seedNonce) return;
    prevSeedRef.current = seedNonce;
    setOpen(false);
  }, [seedNonce]);

  const close = useCallback(() => setOpen(false), []);
  const toggle = useCallback(() => setOpen((prev) => !prev), []);
  useMobileOverlay(mobile && open, 'home-env-panel', close);

  const { refs, floatingStyles, context, update } = useFloating({
    open: open && !mobile,
    onOpenChange: setOpen,
    strategy: 'fixed',
    placement: 'top-start',
    whileElementsMounted: open && !mobile ? autoUpdate : undefined,
    middleware: [
      offset(8),
      flip({ padding: 12, fallbackStrategy: 'bestFit' }),
      shift({ padding: 12 }),
      size({
        padding: 12,
        apply({ availableHeight, elements }) {
          elements.floating.style.setProperty('--home-env-max-h', `${availableHeight}px`);
        },
      }),
    ],
  });

  const dismiss = useDismiss(context, {
    enabled: open && !mobile,
    escapeKey: false,
    outsidePress: (event) => !isInsideNestedSurface(event.target),
  });
  const { getFloatingProps } = useInteractions([dismiss]);

  useLayoutEffect(() => {
    if (open && !mobile) update();
  }, [open, mobile, update]);

  // Layered Escape: nested pickers dismiss first; Escape closes the panel only when none are open.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (
        document.querySelector(CHILD_POPOVER_SELECTOR) ||
        document.querySelector(BLOCKING_DIALOG_SELECTOR)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      summaryBtnRef.current?.focus();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open]);

  // Keep summary bar synchronized with plugin-rendered matter state (single source of truth).
  useEffect(() => {
    const node = matterSlotRef.current;
    if (!node) return;
    const sync = () => {
      const next = readMatterSummary(node, isEn);
      setMatterSummary((prev) =>
        prev.hasPlugin === next.hasPlugin && prev.label === next.label && prev.tone === next.tone
          ? prev
          : next,
      );
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(node, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'value', 'selected'],
    });
    node.addEventListener('change', sync);
    return () => {
      observer.disconnect();
      node.removeEventListener('change', sync);
    };
  }, [pluginData, isEn]);

  const setSummaryRef = useCallback(
    (node: HTMLButtonElement | null) => {
      summaryBtnRef.current = node;
      refs.setReference(node);
    },
    [refs],
  );

  return {
    open,
    mobile,
    close,
    toggle,
    matterSummary,
    matterSlotRef: matterSlotRef as RefObject<HTMLDivElement | null>,
    setSummaryRef,
    setFloatingRef: refs.setFloating,
    floatingStyles,
    getFloatingProps,
  };
}
