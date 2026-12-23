import { useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import { LIVE_MATTERS } from './live-workbench-data.ts';
import {
  OVERVIEW_COPY,
  OVERVIEW_EMPTY_DECISIONS,
  OVERVIEW_LEAD_UPDATES,
  overviewMatterBadge,
  pendingOverviewCount,
  type OverviewDecisions,
} from './live-workbench-overview-data.ts';
import { OverviewDecisionBoard, OverviewHint } from './showcase/OverviewDecisionBoard.tsx';

/**
 * Homepage Stage ⑥ — the Overview is invisible until two Matters both have a
 * pending decision; then a single light hint offers to open it. State is local
 * to this stage and resets whenever the stage is (re)entered.
 */
export function LiveWorkbenchOverviewStage({ locale }: { readonly locale: UiLocale }) {
  const [opened, setOpened] = useState(false);
  const [decisions, setDecisions] = useState<OverviewDecisions>(OVERVIEW_EMPTY_DECISIONS);
  const pending = pendingOverviewCount(decisions);

  const restoreHidden = () => {
    setOpened(false);
    setDecisions(OVERVIEW_EMPTY_DECISIONS);
  };

  return (
    <div
      className="lw-body lw-ov-body"
      data-testid="lw-ov-stage"
      data-overview={opened ? 'open' : 'hidden'}
    >
      <aside className="lw-rail lw-ov-rail" data-testid="lw-ov-rail">
        {opened ? (
          <div className="lw-ov-entry is-active" data-testid="lw-ov-rail-entry" aria-current="page">
            <Icon name="layers" size={13} />
            <span>{OVERVIEW_COPY.title[locale]}</span>
            {pending > 0 && <span className="lw-ov-entry-badge">{pending}</span>}
          </div>
        ) : (
          <OverviewHint
            locale={locale}
            pending={pending}
            placement="rail"
            onOpen={() => setOpened(true)}
          />
        )}

        <div className="lw-rail-block">
          <div className="lw-rail-heading">
            <span>{locale === 'en' ? 'Matters' : '事项'}</span>
            <span className="lw-rail-count">{LIVE_MATTERS.length}</span>
          </div>
          {LIVE_MATTERS.map((matter) => {
            const isPending = decisions[matter.id] === null;
            return (
              <div
                key={matter.id}
                className="lw-ov-matter-row"
                data-testid={`lw-ov-matter-${matter.id}`}
              >
                <Icon name="folder" size={13} />
                <span className="lw-ov-matter-name">{matter.title[locale]}</span>
                {isPending ? (
                  <span className="lw-ov-badge" data-testid={`lw-ov-badge-${matter.id}`}>
                    {overviewMatterBadge(locale)}
                  </span>
                ) : (
                  <span className="lw-ov-badge is-synced">{OVERVIEW_COPY.synced[locale]}</span>
                )}
              </div>
            );
          })}
        </div>
      </aside>

      <div className="lw-chat-pane lw-ov-main" data-testid="lw-ov-main">
        {opened ? (
          <div className="lw-ov-board-wrap">
            <OverviewDecisionBoard
              locale={locale}
              decisions={decisions}
              onDecisionsChange={setDecisions}
              onReplay={() => setDecisions(OVERVIEW_EMPTY_DECISIONS)}
              onRestore={restoreHidden}
            />
          </div>
        ) : (
          <div className="lw-ov-quiet">
            <OverviewHint
              locale={locale}
              pending={pending}
              placement="main"
              onOpen={() => setOpened(true)}
            />
            {OVERVIEW_LEAD_UPDATES.map((update) => {
              const matter = LIVE_MATTERS.find((m) => m.id === update.matterId);
              return (
                <div
                  key={update.matterId}
                  className="lw-ov-lead-note"
                  data-testid={`lw-ov-lead-${update.matterId}`}
                >
                  <span className="lw-ov-lead-label">
                    {matter ? matter.shortTitle[locale] : ''} · {OVERVIEW_COPY.lead[locale]}
                  </span>
                  <span className="lw-ov-lead-text">{update.text[locale]}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
