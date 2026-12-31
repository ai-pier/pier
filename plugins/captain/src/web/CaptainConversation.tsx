import { useMemo } from 'react';
import type { PierComposerEditor } from '@ai-pier/core/plugin';
import type { CaptainChoiceRecord, CaptainInstance, CaptainRouteRecord } from '../model.ts';
import { ChoicePills } from './ChoicePills.tsx';
import type { CaptainCopy, CaptainLocale } from './i18n.ts';
import {
  PierSessionEmbed,
  type MessageRenderers,
  type PierSessionEmbedClient,
} from './pier-react.ts';
import { RouteReceiptCard } from './RouteReceiptCard.tsx';

export interface CaptainConversationProps {
  captain: CaptainInstance;
  sdkClient?: PierSessionEmbedClient;
  composerEditor?: PierComposerEditor;
  locale: CaptainLocale;
  copy: CaptainCopy;
  routes: readonly CaptainRouteRecord[];
  choices: readonly CaptainChoiceRecord[];
  onResolveChoice: (choice: CaptainChoiceRecord, optionId: string) => Promise<void>;
  onPreviewSession: (sessionId: string) => void;
  onMessageSent?: () => void;
}

export function CaptainConversation({
  captain,
  sdkClient,
  composerEditor,
  locale,
  copy,
  routes,
  choices,
  onResolveChoice,
  onPreviewSession,
  onMessageSent,
}: CaptainConversationProps) {
  const routesByTurn = useMemo(() => {
    const map = new Map<string, CaptainRouteRecord[]>();
    for (const r of routes) {
      if (r.state === 'waiting_user_confirmation') continue;
      const list = map.get(r.sourceTurnId);
      if (list) list.push(r);
      else map.set(r.sourceTurnId, [r]);
    }
    return map;
  }, [routes]);

  const pendingChoices = useMemo(() => choices.filter((c) => c.state === 'pending'), [choices]);

  const recentDeliveredRoutes = useMemo(
    () => routes.filter((r) => r.state === 'delivered' && r.receipt).slice(0, 3),
    [routes],
  );

  const renderers = useMemo<MessageRenderers>(
    () => ({
      answer: ({ message, preset }) => {
        const turnId = message.turnId;
        const matchedRoutes = turnId ? (routesByTurn.get(turnId) ?? []) : [];
        if (matchedRoutes.length === 0) return preset;
        return (
          <div className="pier-cap-answer-wrap">
            {preset}
            <div className="pier-cap-inline-routes">
              {matchedRoutes.map((route) => (
                <RouteReceiptCard
                  key={route.id}
                  route={route}
                  copy={copy}
                  onPreviewSession={onPreviewSession}
                />
              ))}
            </div>
          </div>
        );
      },
    }),
    [copy, onPreviewSession, routesByTurn],
  );

  if (!captain.sessionId) {
    return (
      <div className="pier-cap-chat-stage" data-testid="captain-conversation-empty">
        <div className="pier-cap-empty-pane-note">{copy.onboardingStarting}</div>
      </div>
    );
  }

  return (
    <div className="pier-cap-chat-stage" data-testid="captain-conversation">
      {pendingChoices.length > 0 ? (
        <div className="pier-cap-choice-dock" data-testid="captain-choice-dock">
          {pendingChoices.map((choice) => (
            <ChoicePills key={choice.id} choice={choice} copy={copy} onResolve={onResolveChoice} />
          ))}
        </div>
      ) : null}

      {recentDeliveredRoutes.length > 0 ? (
        <div className="pier-cap-recent-routes-strip" data-testid="captain-recent-routes">
          {recentDeliveredRoutes.map((route) => (
            <RouteReceiptCard
              key={route.id}
              route={route}
              copy={copy}
              onPreviewSession={onPreviewSession}
            />
          ))}
        </div>
      ) : null}

      <div className="pier-cap-embed-host">
        <PierSessionEmbed
          key={captain.sessionId}
          client={sdkClient}
          sessionId={captain.sessionId}
          mode="reply"
          showHeader={false}
          composerEditor={composerEditor}
          enableImages
          enableReplyControls
          enableDeliveryControls
          enableQuestions
          locale={locale}
          renderers={renderers}
          onPreviewSession={onPreviewSession}
          onSent={() => onMessageSent?.()}
          className="pier-cap-session-embed"
        />
      </div>
    </div>
  );
}
