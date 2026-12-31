import {
  PierError,
  type Activity,
  type Adapter,
  type ControlledAssetRef,
  type InputBindingProofKind,
  type InputIdentityCapability,
  type Message,
  type NativeChange,
  type NativeSession,
  type ReplyImage,
} from '../../../packages/core/src/index.ts';

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface RecordedSendCall {
  nativeId: string;
  text: string;
  requestId: string;
  images: readonly ReplyImage[];
  assets: readonly ControlledAssetRef[];
  turnId: string;
  nativeGroupId?: string;
}

export interface Wave8AdapterOptions {
  nativeId?: string;
  title?: string;
  cwd: string;
  capability?: InputIdentityCapability;
  initialMessages?: Message[];
  initialActivity?: Activity;
  initialSteerableTurnId?: string;
}

export interface SendBehaviorPlan {
  /** Emit adapter provisional user input (text + attachments) before HTTP ACK resolves. */
  provisionalBeforeAck?: boolean;
  /** When emitting provisional attachments, omit server key to test staged local handoff. */
  provisionalOmitAssetKey?: boolean;
  /** Emit committed native input BEFORE HTTP ACK resolves. */
  commitBeforeAck?: boolean;
  /** Do not automatically emit committed native input during send(); test calls commitPending(). */
  deferCommit?: boolean;
  /** Hold HTTP ACK until released via `releaseAck()`. */
  holdAck?: boolean;
  /** Emit native input WITHOUT operationId/sourceMessageId (simulates non-proving legacy runtime). */
  unprovenNative?: boolean;
  /** Delay (ms) before emitting attachment rows after text row. */
  delayAttachmentsMs?: number;
  /** Reuse a specific turnId (e.g. inline steer on an active turn). */
  turnId?: string;
  /** Return nativeGroupId & proofKind in receipt. */
  includeReceiptBinding?: boolean;
  /** Explicit attachment display names for deterministic browser verification. */
  imageNames?: readonly string[];
}

export interface PendingSendControl {
  call: RecordedSendCall;
  releaseAck(): void;
  emitProvisional(options?: { omitAssetKey?: boolean }): void;
  emitNative(options?: { unproven?: boolean; omitAttachments?: boolean; turnId?: string }): void;
  emitNativeAttachments(options?: { unproven?: boolean; turnId?: string }): void;
}

export function createWave8SendAdapter(options: Wave8AdapterOptions) {
  const nativeId = options.nativeId ?? 'wave8-s1';
  const capability: InputIdentityCapability = options.capability ?? 'native-echo';
  let activity: Activity = options.initialActivity ?? { state: 'idle' };
  let steerableTurnId = options.initialSteerableTurnId;
  let turnSeq = 1;
  let msgSeq = 10;
  const messages: Message[] = options.initialMessages
    ? options.initialMessages.map((m) => ({ ...m }))
    : [
        {
          id: 'm-init-u',
          role: 'user',
          turnId: 'turn-0',
          text: 'Initial seed prompt',
          at: new Date(Date.now() - 120_000).toISOString(),
        },
        {
          id: 'm-init-a',
          role: 'assistant',
          turnId: 'turn-0',
          text: 'Ready for Wave 8 send verification.',
          at: new Date(Date.now() - 115_000).toISOString(),
        },
      ];
  const listeners = new Set<(change: NativeChange) => void>();
  const sendCalls: RecordedSendCall[] = [];
  const readImageKeys: string[] = [];
  const nativeImages = new Map<string, Uint8Array>();
  let nextPlan: SendBehaviorPlan = {};
  let pendingControl: PendingSendControl | undefined;
  let onSendEntered: ((control: PendingSendControl) => void) | undefined;

  const emit = (scope: 'session' | 'messages' = 'messages') => {
    for (const listener of listeners) listener({ nativeId, scope });
  };

  const buildSession = (): NativeSession => ({
    nativeId,
    title: options.title ?? 'Wave 8 Send Session',
    cwd: options.cwd,
    updatedAt: new Date().toISOString(),
    activity,
  });

  const appendUserGroup = (
    call: RecordedSendCall,
    opts: {
      provisional: boolean;
      unproven?: boolean;
      omitAssetKey?: boolean;
      includeText?: boolean;
      includeAttachments?: boolean;
      turnId?: string;
      imageNames?: readonly string[];
    },
  ) => {
    const now = new Date().toISOString();
    const effectiveTurnId = opts.turnId ?? call.turnId;
    const identity = opts.unproven
      ? {}
      : {
          sourceMessageId: call.requestId,
          operationId: call.requestId,
          ...(call.nativeGroupId ? { nativeGroupId: call.nativeGroupId } : {}),
        };
    if (opts.includeText !== false && call.text.trim().length > 0) {
      msgSeq += 1;
      messages.push({
        id: `${opts.provisional ? 'prov' : 'nat'}-txt-${msgSeq}`,
        role: 'user',
        turnId: effectiveTurnId,
        text: call.text,
        at: now,
        ...(opts.provisional ? { provisional: true } : {}),
        ...identity,
      });
    }
    if (opts.includeAttachments !== false) {
      const count = Math.max(call.images.length, call.assets.length);
      for (let i = 0; i < count; i += 1) {
        msgSeq += 1;
        const asset = call.assets[i];
        const key = opts.omitAssetKey || opts.unproven ? undefined : asset?.assetId;
        const name = opts.imageNames?.[i] ?? `image-${i + 1}.png`;
        messages.push({
          id: `${opts.provisional ? 'prov' : 'nat'}-img-${msgSeq}`,
          role: 'user',
          turnId: effectiveTurnId,
          text: name,
          at: now,
          ...(opts.provisional ? { provisional: true } : {}),
          ...identity,
          presentation: {
            kind: 'attachment',
            imageSource: 'input',
            name,
            mediaType: call.images[i]?.mediaType ?? asset?.mediaType ?? 'image/png',
            ...(key ? { assetId: key, imageKey: key } : {}),
          },
        });
      }
    }
    emit('messages');
  };

  const adapter: Adapter = {
    agent: 'codex',
    supportsImageInput: true,
    inputIdentityCapability: capability,
    async list() {
      return [buildSession()];
    },
    async lookup(id) {
      if (id !== nativeId) {
        throw new PierError('session_not_found', `Session not found: ${id}`, 404);
      }
      return buildSession();
    },
    async read(id) {
      if (id !== nativeId) {
        throw new PierError('session_not_found', `Session not found: ${id}`, 404);
      }
      return {
        session: buildSession(),
        access: { mode: 'reply' },
        messages: messages.map((m) => ({ ...m })),
        ...(steerableTurnId ? { steerableTurnId, interruptibleTurnId: steerableTurnId } : {}),
      };
    },
    async send(id, text, images, _settings, context) {
      const plan = nextPlan;
      nextPlan = {};
      const requestId = context?.requestId ?? `req-${turnSeq}`;
      const turnId = plan.turnId ?? steerableTurnId ?? `turn-${++turnSeq}`;
      const nativeGroupId =
        capability !== 'unsupported' && !plan.unprovenNative
          ? `ng-${turnSeq}-${requestId.slice(0, 8)}`
          : undefined;
      const call: RecordedSendCall = {
        nativeId: id,
        text,
        requestId,
        images: images ?? [],
        assets: context?.assets ?? [],
        turnId,
        nativeGroupId,
      };
      sendCalls.push(call);

      const ackBarrier = plan.holdAck ? createDeferred<void>() : undefined;
      const control: PendingSendControl = {
        call,
        releaseAck() {
          ackBarrier?.resolve();
        },
        emitProvisional(pOpts) {
          appendUserGroup(call, {
            provisional: true,
            omitAssetKey: pOpts?.omitAssetKey,
            imageNames: plan.imageNames,
          });
        },
        emitNative(nOpts) {
          appendUserGroup(call, {
            provisional: false,
            unproven: nOpts?.unproven ?? plan.unprovenNative,
            includeAttachments: !nOpts?.omitAttachments,
            turnId: nOpts?.turnId,
            imageNames: plan.imageNames,
          });
        },
        emitNativeAttachments(aOpts) {
          appendUserGroup(call, {
            provisional: false,
            unproven: aOpts?.unproven ?? plan.unprovenNative,
            includeText: false,
            includeAttachments: true,
            turnId: aOpts?.turnId,
            imageNames: plan.imageNames,
          });
        },
      };
      pendingControl = control;

      if (plan.provisionalBeforeAck) {
        control.emitProvisional({ omitAssetKey: plan.provisionalOmitAssetKey });
      }
      if (plan.commitBeforeAck) {
        control.emitNative();
      }
      onSendEntered?.(control);

      if (ackBarrier) {
        await ackBarrier.promise;
      }

      if (!plan.commitBeforeAck && !plan.deferCommit) {
        if (plan.delayAttachmentsMs && call.images.length > 0) {
          control.emitNative({ omitAttachments: true });
          setTimeout(() => control.emitNativeAttachments(), plan.delayAttachmentsMs);
        } else {
          control.emitNative();
        }
      }

      const proofKind: InputBindingProofKind | undefined =
        plan.includeReceiptBinding !== false && nativeGroupId
          ? capability === 'stable-binding'
            ? 'stable-binding'
            : 'native-echo'
          : undefined;
      return {
        nativeId: id,
        turnId,
        clientMessageId: requestId,
        ...(nativeGroupId && proofKind ? { nativeGroupId, inputProofKind: proofKind } : {}),
        ...(call.assets.length ? { assetIds: call.assets.map((a) => a.assetId) } : {}),
      };
    },
    async readImage(id, key) {
      if (id !== nativeId) {
        throw new PierError('image_unavailable', 'Image unavailable', 404);
      }
      readImageKeys.push(key);
      const found = nativeImages.get(key);
      if (!found) {
        throw new PierError('image_unavailable', 'Image unavailable', 404);
      }
      return found;
    },
    async observe(listener: (change: NativeChange) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    nativeId,
    adapter,
    messages,
    sendCalls,
    readImageKeys,
    nativeImages,
    setNextPlan(plan: SendBehaviorPlan) {
      nextPlan = plan;
    },
    setOnSendEntered(cb: ((control: PendingSendControl) => void) | undefined) {
      onSendEntered = cb;
    },
    getPendingControl() {
      return pendingControl;
    },
    setActivity(next: Activity, nextSteerableTurnId?: string) {
      activity = next;
      steerableTurnId = nextSteerableTurnId;
      emit('session');
    },
    pushExternalUserMessage(text: string, turnId = `turn-ext-${++turnSeq}`) {
      msgSeq += 1;
      messages.push({
        id: `ext-u-${msgSeq}`,
        role: 'user',
        turnId,
        text,
        at: new Date().toISOString(),
      });
      emit('messages');
    },
    publish(scope: 'session' | 'messages' = 'messages') {
      emit(scope);
    },
  };
}
