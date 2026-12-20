import { useState } from 'react';
import { AdaptiveSurface } from './AdaptiveSurface.tsx';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { OutlineList, type OutlineProps } from './thread-header/OutlineList.tsx';
import { useMobileViewport } from './thread-header/useHeaderDensity.ts';

export function OutlineFab(props: OutlineProps) {
  const mobile = useMobileViewport();
  return mobile && props.prompts.length >= 3 ? <MobileOutline {...props} /> : null;
}

function MobileOutline({ prompts, onJump }: OutlineProps) {
  const { isEn } = useLocale();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const title = isEn ? 'Turn outline' : '对话目录';
  return (
    <>
      <button
        type="button"
        className="outline-fab"
        data-testid="outline-fab"
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(event) => setAnchor(event.currentTarget)}
      >
        <Icon name="list" size={16} />
        {isEn ? 'Outline' : '目录'}
      </button>
      <AdaptiveSurface
        anchor={anchor}
        title={title}
        testId="turn-outline"
        onClose={() => setAnchor(null)}
      >
        <OutlineList
          prompts={prompts}
          onJump={(id) => {
            setAnchor(null);
            onJump(id);
          }}
        />
      </AdaptiveSurface>
    </>
  );
}
