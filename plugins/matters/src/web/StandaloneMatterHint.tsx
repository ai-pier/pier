import { useEffect, useState } from 'react';
import { Icon } from './Icon.tsx';
import { subscribeStorageKey } from './sidebar-storage.ts';
import {
  STANDALONE_HINT_DISMISSED_KEY,
  formatStandaloneHintText,
  readStandaloneHintDismissed,
  shouldShowStandaloneMatterHint,
  writeStandaloneHintDismissed,
} from './standalone-hint.ts';

export {
  STANDALONE_HINT_DISMISSED_KEY,
  STANDALONE_HINT_MIN_SESSIONS,
  countActiveStandaloneSessions,
  formatStandaloneHintText,
  isActiveStandaloneSession,
  readStandaloneHintDismissed,
  shouldShowStandaloneMatterHint,
  writeStandaloneHintDismissed,
} from './standalone-hint.ts';

export interface StandaloneMatterHintProps {
  activeMattersCount: number;
  activeStandaloneCount: number;
  hasActiveFilter: boolean;
  isEn: boolean;
  onCreateMatter(): void;
}

export function StandaloneMatterHint({
  activeMattersCount,
  activeStandaloneCount,
  hasActiveFilter,
  isEn,
  onCreateMatter,
}: StandaloneMatterHintProps) {
  const [dismissed, setDismissed] = useState<boolean>(() => readStandaloneHintDismissed());

  useEffect(
    () =>
      subscribeStorageKey(STANDALONE_HINT_DISMISSED_KEY, () =>
        setDismissed(readStandaloneHintDismissed()),
      ),
    [],
  );

  if (
    !shouldShowStandaloneMatterHint({
      activeMattersCount,
      activeStandaloneCount,
      dismissed,
      hasActiveFilter,
    })
  ) {
    return null;
  }

  return (
    <aside
      className="matter-standalone-hint"
      data-testid="matter-standalone-hint"
      role="note"
      aria-label={isEn ? 'Matter suggestion' : '事项归拢建议'}
    >
      <p className="matter-standalone-hint-text" data-testid="matter-standalone-hint-text">
        {formatStandaloneHintText(activeStandaloneCount, isEn)}
      </p>
      <div className="matter-standalone-hint-actions">
        <button
          type="button"
          className="matter-standalone-hint-cta"
          data-testid="matter-standalone-hint-create"
          onClick={onCreateMatter}
        >
          <Icon name="plus" size={12} />
          <span>{isEn ? 'Create Matter' : '创建事项'}</span>
        </button>
        <button
          type="button"
          className="matter-standalone-hint-dismiss"
          data-testid="matter-standalone-hint-dismiss"
          onClick={() => {
            writeStandaloneHintDismissed(true);
            setDismissed(true);
          }}
        >
          <span>{isEn ? 'Dismiss' : '暂不需要'}</span>
        </button>
      </div>
    </aside>
  );
}
