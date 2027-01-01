import {
  formatPeerMessageEnvelope,
  parsePeerMessageEnvelope,
  type PeerMessageReplyMode,
  type PierMcpAccess,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { parseRemote } from '../device-hub.ts';
import { resolveAndFormatMentions } from '../mentions.ts';
import type { SessionDirectory } from '../session-directory.ts';
import { prependSessionRedirectNotice } from '../session-target-redirect.ts';

export type PeerMessageContributor = (input: {
  sessionId: string;
  fromSessionId: string;
  requestId: string;
  replyMode: PeerMessageReplyMode;
  text: string;
}) => { text: string; onAccepted?: () => void };

export async function prepareMessageEnvelope(input: {
  forwardedText: string;
  peer: boolean;
  fromSessionId?: string;
  replyMode?: PeerMessageReplyMode;
  redirected: boolean;
  mentions?: readonly SessionMention[];
  sessions: readonly Session[];
  receiver?: Session;
  receiverPierMcp?: PierMcpAccess;
  targetSessionId: string;
  requestId: string;
  localDeviceName: string;
  isShareGrant: boolean;
  isRemoteMessage: boolean;
  isRestrictedSession: boolean;
  service: PierService;
  directory: SessionDirectory;
  authorizeMention?: (targetId: string) => Promise<void>;
  resolveMentionTarget?: (targetId: string) => Promise<{ resolvedSessionId: string }>;
  peerMessageContributors: readonly PeerMessageContributor[];
}): Promise<{
  envelopeText: string;
  preparedText: string;
  onPeerAccepted: Array<() => void>;
}> {
  const {
    forwardedText,
    peer,
    fromSessionId,
    replyMode,
    redirected,
    mentions,
    sessions,
    receiver,
    receiverPierMcp,
    targetSessionId,
    requestId,
    localDeviceName,
    isShareGrant,
    isRemoteMessage,
    isRestrictedSession,
    service,
    directory,
    authorizeMention,
    resolveMentionTarget,
    peerMessageContributors,
  } = input;

  // Rebuild a forwarded header from authorized fields. Never reuse a supplied display title.
  let envelopeText = forwardedText;
  if (peer) {
    const sender = fromSessionId ? sessions.find((s) => s.id === fromSessionId) : undefined;
    envelopeText = formatPeerMessageEnvelope(envelopeText, {
      fromSessionId,
      replyMode,
      ...(sender && {
        fromTitle: sender.title,
        fromAgent: sender.agent,
        fromDevice: sender.device?.name ?? localDeviceName,
      }),
    });
  }
  if (redirected) {
    envelopeText = prependSessionRedirectNotice(envelopeText);
  }
  if (mentions?.length) {
    const resolved = await resolveAndFormatMentions({
      text: envelopeText,
      catalog: sessions,
      mentions,
      receiverSessionId: targetSessionId,
      receiverDeviceId: parseRemote(targetSessionId)?.device ?? receiver?.device?.id,
      receiverHasMcp: !!receiverPierMcp && !isRestrictedSession,
      service,
      directory,
      authorizeMention,
      resolveMentionTarget,
    });
    envelopeText = resolved.text;
  }

  let preparedText = envelopeText;
  const onPeerAccepted: Array<() => void> = [];
  if (
    fromSessionId &&
    !isShareGrant &&
    !redirected &&
    !isRemoteMessage &&
    peerMessageContributors.length
  ) {
    const original = parsePeerMessageEnvelope(envelopeText);
    if (original.meta?.fromSessionId === fromSessionId) {
      let body = forwardedText;
      for (const contributePeer of peerMessageContributors) {
        const result = contributePeer({
          sessionId: targetSessionId,
          fromSessionId,
          requestId,
          replyMode: replyMode ?? 'caller-waits',
          text: body,
        });
        body = result.text;
        if (result.onAccepted) onPeerAccepted.push(result.onAccepted);
      }
      if (body !== forwardedText) {
        const mentionsSuffix = original.text.slice(forwardedText.length);
        preparedText = formatPeerMessageEnvelope(body + mentionsSuffix, original.meta);
      }
    }
  }

  return { envelopeText, preparedText, onPeerAccepted };
}
