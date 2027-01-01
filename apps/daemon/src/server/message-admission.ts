import type { Receipt, ReplySettings, TurnDelivery } from '@ai-pier/core';
import type { PreparedReplyImages } from '../reply-images.ts';
import type { resolveJournalInputBindings } from '../storage/input-binding/index.ts';
import type { SendPreflightTimings } from '../input-delivery/preflight.ts';
import {
  attachReceiptAssetIds,
  commitControlledSendAssets,
  stageOperationInputBinding,
} from '../input-delivery/binding-lifecycle.ts';
import type {
  DeliveryAdmissionHandle,
  SessionGroupService,
} from '../session-groups/logical-target.ts';
import { sessionStream } from '../stream-callback.ts';
import type { EventStorage } from '../storage/event-types.ts';
import type { JournalStorage } from '../storage/types.ts';

export const MAX_LOGICAL_DELIVERY_REROUTES = 3;

export class LogicalDeliveryRerouteError extends Error {
  readonly nextSessionId: string;

  constructor(nextSessionId: string) {
    super(`Logical target rerouted to ${nextSessionId}`);
    this.name = 'LogicalDeliveryRerouteError';
    this.nextSessionId = nextSessionId;
  }
}

export async function acquireAdmittedDeliveryGate(
  sessionGroups: SessionGroupService,
  input: {
    readonly rawTarget: string;
    readonly candidateSessionId: string;
    readonly knownGroupId?: string;
    readonly isLogicalTarget: boolean;
    readonly skipGroupActiveCheck?: boolean;
  },
): Promise<() => void> {
  const admission: DeliveryAdmissionHandle = await sessionGroups.acquireDeliveryAdmission(input);
  if (admission.status === 'reroute') {
    throw new LogicalDeliveryRerouteError(admission.nextSessionId);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    admission.release();
  };
}

export async function executeAdmittedLocalSend(input: {
  acquireDeliveryGate(): Promise<() => void>;
  dispatch(send: (begin: () => void) => Promise<Receipt>): Promise<Receipt>;
  journal: JournalStorage;
  events: EventStorage;
  inputBindings: ReturnType<typeof resolveJournalInputBindings>;
  targetSessionId: string;
  requestedSessionId: string;
  redirectedTarget: boolean;
  cwd: string;
  agent: string;
  text: string;
  envelopeText: string;
  requestId: string;
  preparedImages?: PreparedReplyImages;
  settings?: ReplySettings;
  effectiveSettings?: ReplySettings;
  delivery?: TurnDelivery;
  activeDelivery?: TurnDelivery;
  permissionRevision?: number;
  callerAccess: { principalId?: string; isAdmin: boolean; isShareGrant: boolean };
  isHumanSend: boolean;
  hasHumanSendLifecycleListeners: boolean;
  principalId?: string;
  preflightTimings: SendPreflightTimings;
  logInfo(fields: Record<string, unknown>, msg: string): void;
  deliver(
    stream: ReturnType<typeof sessionStream>,
    controlledAssets: Awaited<ReturnType<typeof commitControlledSendAssets>>,
  ): Promise<Receipt>;
  allowAutoQueue: boolean;
  isBusyContention(error: unknown): boolean;
  enqueueToDaemon(): Promise<Receipt>;
}): Promise<{ receipt: Receipt; executed: boolean; queued: boolean }> {
  let localExecuted = false;
  const releaseLocalGate = await input.acquireDeliveryGate();
  try {
    const receipt = await input.dispatch((begin) =>
      input.journal.dispatch(
        input.targetSessionId,
        input.text,
        input.requestId,
        async () => {
          localExecuted = true;
          begin();
          const controlledAssets = await commitControlledSendAssets({
            store: input.inputBindings,
            sessionId: input.targetSessionId,
            operationId: input.requestId,
            preparedImages: input.preparedImages,
          });
          await stageOperationInputBinding({
            store: input.inputBindings,
            sessionId: input.targetSessionId,
            operationId: input.requestId,
            assets: controlledAssets,
            state: 'submitted',
          });
          if (input.isHumanSend && input.hasHumanSendLifecycleListeners) {
            await input.journal.savePendingOperationSecurity(input.requestId, {
              humanSend: {
                delivery: input.activeDelivery?.mode ?? 'start',
                submissionId: input.requestId,
                ...(input.principalId && { principalId: input.principalId }),
              },
            });
          }
          input.logInfo(
            {
              session: input.targetSessionId,
              ...(input.redirectedTarget && { redirectedFromSessionId: input.requestedSessionId }),
              operationId: input.requestId,
              ...input.preflightTimings,
            },
            'pier.send.dispatch',
          );
          const deliverPromise = input.deliver(
            sessionStream(
              input.events,
              { id: input.targetSessionId, cwd: input.cwd, agent: input.agent },
              input.requestId,
            ),
            controlledAssets,
          );
          releaseLocalGate();
          return attachReceiptAssetIds(await deliverPromise, controlledAssets);
        },
        {
          cwd: input.cwd,
          kind: 'message',
          identityText: input.envelopeText,
          images: input.preparedImages?.fingerprints,
          settings: input.effectiveSettings,
          identitySettings: input.settings ?? null,
          delivery: input.activeDelivery,
          identityDelivery: input.delivery ?? null,
          ...input.callerAccess,
          ...(input.permissionRevision !== undefined && {
            permissionRevision: input.permissionRevision,
          }),
        },
      ),
    );
    return { receipt, executed: localExecuted, queued: false };
  } catch (error) {
    releaseLocalGate();
    if (input.allowAutoQueue && input.isBusyContention(error)) {
      return { receipt: await input.enqueueToDaemon(), executed: false, queued: true };
    }
    throw error;
  } finally {
    releaseLocalGate();
  }
}
