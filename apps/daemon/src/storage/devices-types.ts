import type { Session, SessionList } from '@ai-pier/core';
import type { MaybePromise } from './types.ts';
import type { UplinkStorageAsync, UplinkStorageInput } from './uplink-types.ts';

export interface VerifiedDeviceEndpoint {
  origin?: string | null;
  pin?: string | null;
}

export interface DeviceMetaSummary {
  id: string;
  name: string;
  lastSeen?: string;
  maintenance?: import('@ai-pier/core').DeviceMaintenance;
  sessionCount: number;
  issueCount: number;
  issues: SessionList['issues'];
}

export interface PairedDevice {
  id: string;
  name: string;
  ownerId?: string;
  platform?: string;
  nodeVersion?: string;
  lastVerifiedOrigin?: string;
  lastVerifiedPin?: string;
  maintenance?: import('@ai-pier/core').DeviceMaintenance;
  lastSeen?: string;
  sessions: Session[];
  issues: SessionList['issues'];
}

export interface JoinedHub {
  id: string;
  origin: string;
  token: string;
  pin?: string;
  consoleUrl?: string;
}

export interface PendingPair extends JoinedHub {
  code: string;
}

export interface RemoteOperationRoute {
  device: string;
  session: string;
  digest: string;
  recordedAt: string;
}

export interface RegisterOperationOptions {
  /**
   * Mark a newly inserted route as provisional (`confirmed=false, active_claims=1`)
   * or increment `active_claims` when joining an existing route. Provisional routes
   * may only be removed via `settleOperationRoute(..., 'release_transient')` when
   * unconfirmed and no other concurrent claimant holds the route.
   */
  provisional?: boolean;
}

export type RemoteOperationRouteOutcome = 'confirm' | 'release_transient';

/**
 * Narrow async storage contract for Hub device identity, pairing invitations,
 * enrolled devices, snapshots, and remote operation routing.
 */
export interface DevicesStorage extends UplinkStorageAsync {
  readonly id: string;
  readonly name: string;
  issueInvitation(
    ownerId?: string,
    consoleUrl?: string,
    endpoint?: VerifiedDeviceEndpoint,
  ): Promise<string>;
  redeem(
    code: string,
    id: string,
    name: string,
    token: string,
    endpoint?: VerifiedDeviceEndpoint,
  ): Promise<{ hubId: string; consoleUrl?: string }>;
  enroll(
    id: string,
    name: string,
    token: string,
    ownerId?: string,
    endpoint?: VerifiedDeviceEndpoint,
  ): Promise<{ hubId: string; ownerId?: string }>;
  authorized(id: string, token: string): Promise<boolean>;
  snapshot(id: string, sessions: Session[], issues: SessionList['issues']): Promise<void>;
  upsertSession(
    id: string,
    session: Session,
  ): Promise<{ previous?: Session; ownerId?: string } | undefined>;
  setMaintenance(id: string, value?: PairedDevice['maintenance']): Promise<void>;
  updateMetadata(id: string, meta: { platform?: string; nodeVersion?: string }): Promise<void>;
  setLastVerifiedPin?(id: string, pin: string | null, origin?: string | null): Promise<void>;
  pruneOffline(
    maxAgeMs: number,
    isOnline: (id: string) => boolean,
  ): Promise<Array<{ id: string; ownerId?: string; sessions: Session[] }>>;
  list(ownerId?: string): Promise<PairedDevice[]>;
  get(id: string): Promise<PairedDevice | undefined>;
  /** Fast O(1)/SQL check whether a paired device currently holds `(sessionId, cwd)`. */
  hasSessionRecord?(deviceId: string, sessionId: string, cwd: string): Promise<boolean>;
  /** Lightweight device summary metadata without cloning/parsing full session arrays. */
  listMeta?(): Promise<readonly DeviceMetaSummary[]>;
  /** Monotonic cache revision bumped on device mutations when backed by an in-memory cache. */
  cacheRevision?(): number;
  /** Synchronously peek the locally tracked ownerId snapshot for a device without triggering I/O. */
  peekOwner?(id: string): { readonly known: boolean; readonly ownerId?: string };
  rename(id: string, label: string): Promise<string>;
  revoke(id: string): Promise<boolean>;
  operationRoute(id: string): Promise<RemoteOperationRoute | undefined>;
  registerOperation(
    id: string,
    device: string,
    session: string,
    kind: string,
    payload: unknown,
    options?: RegisterOperationOptions,
  ): Promise<void>;
  settleOperationRoute?(
    id: string,
    device: string,
    session: string,
    outcome: RemoteOperationRouteOutcome,
  ): Promise<boolean>;
  joined(): Promise<JoinedHub | undefined>;
  beginPair(origin: string, id: string, code: string, pin?: string): Promise<PendingPair>;
  clearRejectedPair(pending: PendingPair): Promise<void>;
  join(hub: JoinedHub): Promise<void>;
  eventCursor(hubId: string, epoch: string, initial: number): Promise<number>;
  saveEventCursor(hubId: string, epoch: string, cursor: number): Promise<void>;
  leave(): Promise<void>;
  onJoinChange?(listener: (joined: JoinedHub | undefined) => void): () => void;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/** Any synchronous or asynchronous device store accepted at daemon constructor boundaries. */
export type DevicesStoreInput =
  | DevicesStorage
  | ({
      readonly id: string;
      readonly name: string;
      issueInvitation(
        ownerId?: string,
        consoleUrl?: string,
        endpoint?: VerifiedDeviceEndpoint,
      ): MaybePromise<string>;
      redeem(
        code: string,
        id: string,
        name: string,
        token: string,
        endpoint?: VerifiedDeviceEndpoint,
      ): MaybePromise<{ hubId: string; consoleUrl?: string }>;
      enroll(
        id: string,
        name: string,
        token: string,
        ownerId?: string,
        endpoint?: VerifiedDeviceEndpoint,
      ): MaybePromise<{ hubId: string; ownerId?: string }>;
      authorized(id: string, token: string): MaybePromise<boolean>;
      snapshot(id: string, sessions: Session[], issues: SessionList['issues']): MaybePromise<void>;
      upsertSession(
        id: string,
        session: Session,
      ): MaybePromise<{ previous?: Session; ownerId?: string } | undefined>;
      setMaintenance(id: string, value?: PairedDevice['maintenance']): MaybePromise<void>;
      updateMetadata(
        id: string,
        meta: { platform?: string; nodeVersion?: string },
      ): MaybePromise<void>;
      setLastVerifiedPin?(
        id: string,
        pin: string | null,
        origin?: string | null,
      ): MaybePromise<void>;
      pruneOffline(
        maxAgeMs: number,
        isOnline: (id: string) => boolean,
      ): MaybePromise<Array<{ id: string; ownerId?: string; sessions: Session[] }>>;
      list(ownerId?: string): MaybePromise<PairedDevice[]>;
      get(id: string): MaybePromise<PairedDevice | undefined>;
      hasSessionRecord?(deviceId: string, sessionId: string, cwd: string): MaybePromise<boolean>;
      listMeta?(): MaybePromise<readonly DeviceMetaSummary[]>;
      cacheRevision?(): number;
      peekOwner?(id: string): { readonly known: boolean; readonly ownerId?: string };
      rename(id: string, label: string): MaybePromise<string>;
      revoke(id: string): MaybePromise<boolean>;
      operationRoute(id: string): MaybePromise<RemoteOperationRoute | undefined>;
      registerOperation(
        id: string,
        device: string,
        session: string,
        kind: string,
        payload: unknown,
        options?: RegisterOperationOptions,
      ): MaybePromise<void>;
      settleOperationRoute?(
        id: string,
        device: string,
        session: string,
        outcome: RemoteOperationRouteOutcome,
      ): MaybePromise<boolean>;
      joined(): MaybePromise<JoinedHub | undefined>;
      beginPair(origin: string, id: string, code: string, pin?: string): MaybePromise<PendingPair>;
      clearRejectedPair(pending: PendingPair): MaybePromise<void>;
      join(hub: JoinedHub): MaybePromise<void>;
      eventCursor(hubId: string, epoch: string, initial: number): MaybePromise<number>;
      saveEventCursor(hubId: string, epoch: string, cursor: number): MaybePromise<void>;
      leave(): MaybePromise<void>;
      onJoinChange?(listener: (joined: JoinedHub | undefined) => void): () => void;
      ping(): MaybePromise<boolean>;
      close(): MaybePromise<void>;
    } & UplinkStorageInput);
