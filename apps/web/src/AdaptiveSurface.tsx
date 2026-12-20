import {
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  size,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import { PierSheet } from '@ai-pier/react';
import { type ReactNode } from 'react';
import { useLocale } from './i18n.tsx';
import { useMobileOverlay } from './mobile/useMobileNavStack.ts';
import { useMobileViewport } from './thread-header/useHeaderDensity.ts';

interface SurfaceProps {
  anchor: HTMLElement | null;
  title: string;
  testId: string;
  onClose(): void;
  children: ReactNode;
}

export function AdaptiveSurface(props: SurfaceProps) {
  const { anchor, title, testId, onClose, children } = props;
  const mobile = useMobileViewport();
  const { locale } = useLocale();
  useMobileOverlay(mobile && !!anchor, testId, onClose);
  if (mobile) {
    return (
      <PierSheet
        open={!!anchor}
        title={title}
        locale={locale}
        className="thread-sheet"
        testId={testId}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        {anchor && children}
      </PierSheet>
    );
  }
  return anchor && <DesktopSurface {...props} />;
}

function DesktopSurface({ anchor, title, testId, onClose, children }: SurfaceProps) {
  const { refs, context, floatingStyles } = useFloating({
    elements: { reference: anchor },
    open: true,
    onOpenChange(open) {
      if (!open) onClose();
    },
    placement: 'bottom-end',
    strategy: 'fixed',
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(8),
      flip({ padding: 10 }),
      shift({ padding: 10 }),
      size({
        padding: 10,
        apply({ availableHeight, availableWidth, elements }) {
          Object.assign(elements.floating.style, {
            maxHeight: Math.max(0, availableHeight) + 'px',
            maxWidth: Math.max(0, availableWidth) + 'px',
          });
        },
      }),
    ],
  });
  const dismiss = useDismiss(context);
  const role = useRole(context);
  const { getFloatingProps } = useInteractions([dismiss, role]);
  return (
    <FloatingPortal>
      <FloatingFocusManager context={context} modal={false}>
        <div
          {...getFloatingProps()}
          ref={refs.setFloating}
          style={floatingStyles}
          className="thread-popover"
          aria-label={title}
          data-testid={testId}
        >
          {children}
        </div>
      </FloatingFocusManager>
    </FloatingPortal>
  );
}
