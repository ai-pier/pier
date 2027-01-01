import type {
  CaptainBootstrapDigest,
  CaptainChoiceRecord,
  CaptainDecisionCard,
  CaptainDecisionOption,
  CaptainRunningMatterSummary,
} from '../model.ts';
import { ChoicePills } from './ChoicePills.tsx';
import { DecisionCard } from './DecisionCard.tsx';
import {
  getDecisionSourceLabel,
  resolveDecisionIndex,
  type CaptainDockPanel,
} from './dock-state.ts';
import type { CaptainCopy } from './i18n.ts';
import { DigestTrayPanel, RunningTrayPanel } from './TrayPanels.tsx';

export interface CaptainReceiptNote {
  id: string;
  icon: '✓' | '↻' | '✦';
  text: string;
}

export interface CaptainComposerDockProps {
  copy: CaptainCopy;
  activePanel: CaptainDockPanel;
  selectedDecisionId: string | null;
  newArrivedCount: number;
  digestVisited: boolean;
  decisions: readonly CaptainDecisionCard[];
  managedMatterCount: number;
  runningMatters: readonly CaptainRunningMatterSummary[];
  digest: CaptainBootstrapDigest;
  choices: readonly CaptainChoiceRecord[];
  routeTarget: CaptainDecisionCard | null;
  receiptNotes: readonly CaptainReceiptNote[];
  onTogglePanel: (panel: Exclude<CaptainDockPanel, null>) => void;
  onClosePanels: () => void;
  onSelectDecisionId: (id: string) => void;
  onPreviewSession: (sessionId: string) => void;
  onChooseOption: (card: CaptainDecisionCard, option: CaptainDecisionOption) => Promise<void>;
  onDelegate: (card: CaptainDecisionCard) => Promise<void>;
  onLearnProgress: (card: CaptainDecisionCard) => Promise<void>;
  onReplyInComposer: (card: CaptainDecisionCard) => void;
  onClearRouteTarget: () => void;
  onResolveChoice: (choice: CaptainChoiceRecord, optionId: string) => Promise<void>;
  onDismissReceiptNote: (id: string) => void;
  onLoadMoreDigest?: () => void;
}

export function CaptainComposerDock({
  copy,
  activePanel,
  selectedDecisionId,
  newArrivedCount,
  digestVisited,
  decisions,
  managedMatterCount,
  runningMatters,
  digest,
  choices,
  routeTarget,
  receiptNotes,
  onTogglePanel,
  onClosePanels,
  onSelectDecisionId,
  onPreviewSession,
  onChooseOption,
  onDelegate,
  onLearnProgress,
  onReplyInComposer,
  onClearRouteTarget,
  onResolveChoice,
  onDismissReceiptNote,
  onLoadMoreDigest,
}: CaptainComposerDockProps) {
  const decisionIndex = resolveDecisionIndex(decisions, selectedDecisionId);
  const currentDecision = decisionIndex >= 0 ? decisions[decisionIndex] : undefined;

  const hasUrgent = decisions.some((d) => d.severity === 'urgent');
  const activeRunningCount = runningMatters.filter((m) => m.state === 'running').length;
  const runningBadgeCount = activeRunningCount;
  const digestCount = digest.todayCount ?? digest.entries.length;
  const showDigestBlueDot = digest.needsLook && !digestVisited;

  const handleStepDecision = (delta: -1 | 1) => {
    const nextIdx = decisionIndex + delta;
    if (nextIdx >= 0 && nextIdx < decisions.length) {
      onSelectDecisionId(decisions[nextIdx]!.id);
    }
  };

  return (
    <div className="pier-cap-dock" data-testid="captain-composer-dock">
      {receiptNotes.length > 0 ? (
        <div className="pier-cap-receipt-stack" data-testid="captain-receipt-stack">
          {receiptNotes.map((note) => (
            <div
              key={note.id}
              className="pier-cap-card-reply-note"
              role="status"
              data-testid="captain-card-reply-note"
            >
              <span className="pier-cap-note-icon" aria-hidden="true">
                {note.icon}
              </span>
              <span className="pier-cap-note-text">{note.text}</span>
              <button
                type="button"
                className="pier-cap-note-close"
                aria-label={copy.panelCollapse}
                onClick={() => onDismissReceiptNote(note.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {choices.length > 0 ? (
        <div className="pier-cap-choice-stack" data-testid="captain-choice-stack">
          {choices.map((choice) => (
            <ChoicePills key={choice.id} choice={choice} copy={copy} onResolve={onResolveChoice} />
          ))}
        </div>
      ) : null}

      {activePanel === 'decision' && currentDecision ? (
        <DecisionCard
          card={currentDecision}
          index={decisionIndex}
          total={decisions.length}
          copy={copy}
          onStep={handleStepDecision}
          onCollapse={onClosePanels}
          onPreviewSession={onPreviewSession}
          onChooseOption={onChooseOption}
          onDelegate={onDelegate}
          onLearnProgress={onLearnProgress}
          onReplyInComposer={onReplyInComposer}
        />
      ) : null}

      {activePanel === 'running' ? (
        <RunningTrayPanel
          matters={runningMatters}
          managedMatterCount={managedMatterCount}
          copy={copy}
          onCollapse={onClosePanels}
          onPreviewSession={onPreviewSession}
        />
      ) : null}

      {activePanel === 'digest' ? (
        <DigestTrayPanel
          digest={digest}
          copy={copy}
          onCollapse={onClosePanels}
          onPreviewSession={onPreviewSession}
          onLoadMore={onLoadMoreDigest}
        />
      ) : null}

      <div className="pier-cap-capsule-row" data-testid="captain-capsule-row">
        <div className="pier-cap-capsules-left">
          <button
            type="button"
            className={`pier-cap-capsule ${
              activePanel === 'decision' && decisions.length > 0 ? 'is-open' : ''
            } ${decisions.length === 0 ? 'is-quiet' : ''}`}
            data-testid="captain-capsule-decisions"
            data-count={decisions.length}
            aria-expanded={activePanel === 'decision' && decisions.length > 0}
            onClick={() => onTogglePanel('decision')}
          >
            <span
              className={`pier-cap-dot ${
                decisions.length === 0 ? 'is-muted' : hasUrgent ? 'is-red' : 'is-amber'
              }`}
            />
            <span>{copy.capsuleDecisions}</span>
            <span
              className={`pier-cap-capsule-count ${decisions.length > 0 ? 'is-needs' : ''}`}
              data-testid="captain-capsule-decisions-count"
            >
              {decisions.length}
            </span>
            {activePanel !== 'decision' && newArrivedCount > 0 ? (
              <span className="pier-cap-new-arrived-badge" data-testid="captain-new-arrived-badge">
                +{newArrivedCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            className={`pier-cap-capsule ${activePanel === 'running' ? 'is-open' : ''} ${
              runningBadgeCount === 0 ? 'is-quiet' : ''
            }`}
            data-testid="captain-capsule-running"
            data-count={runningBadgeCount}
            aria-expanded={activePanel === 'running'}
            onClick={() => onTogglePanel('running')}
          >
            <span
              className={runningBadgeCount > 0 ? 'pier-cap-pulse-dot' : 'pier-cap-dot is-muted'}
              data-testid="captain-running-dot"
            />
            <span>{copy.capsuleRunning}</span>
            <span className="pier-cap-capsule-count" data-testid="captain-capsule-running-count">
              {runningBadgeCount}
            </span>
          </button>

          <button
            type="button"
            className={`pier-cap-capsule ${activePanel === 'digest' ? 'is-open' : ''} ${
              digestCount === 0 ? 'is-quiet' : ''
            }`}
            data-testid="captain-capsule-digest"
            data-count={digestCount}
            data-needs-look={showDigestBlueDot ? 'true' : 'false'}
            aria-expanded={activePanel === 'digest'}
            onClick={() => onTogglePanel('digest')}
          >
            <span
              className={`pier-cap-dot ${showDigestBlueDot ? 'is-blue' : 'is-muted'}`}
              data-testid="captain-digest-dot"
            />
            <span>{copy.capsuleDigest}</span>
            <span className="pier-cap-capsule-count" data-testid="captain-capsule-digest-count">
              {digestCount}
            </span>
          </button>
        </div>
      </div>

      {routeTarget ? (
        <div
          className="pier-cap-route-chip"
          data-testid="captain-route-chip"
          data-target-id={routeTarget.id}
        >
          <span className="pier-cap-route-chip-text">
            {copy.routeChipPrefix}「{getDecisionSourceLabel(routeTarget)}」
          </span>
          <button
            type="button"
            className="pier-cap-route-chip-close"
            data-testid="captain-route-chip-close"
            aria-label={copy.routeChipClose}
            title={copy.routeChipClose}
            onClick={onClearRouteTarget}
          >
            ✕
          </button>
        </div>
      ) : null}
    </div>
  );
}
