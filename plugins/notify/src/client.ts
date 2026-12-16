import type {
  FeishuAppConfigPublic,
  FeishuBindingPublic,
  FeishuConfigPatch,
  NotifyPreferences,
  NotifyPreferencesPatch,
  NotifyStatusSnapshot,
  PresenceInput,
  TestNotificationInput,
  WebPushSubscriptionInput,
  WebPushSubscriptionPublic,
} from './model.ts';

export interface NotifyJsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

export class NotifyClient {
  private readonly api: NotifyJsonClient;

  constructor(api: NotifyJsonClient) {
    this.api = api;
  }

  status(options: { signal?: AbortSignal } = {}): Promise<NotifyStatusSnapshot> {
    return this.api.requestJson<NotifyStatusSnapshot>('/api/notify/status', {
      signal: options.signal,
    });
  }

  getPreferences(
    options: { signal?: AbortSignal } = {},
  ): Promise<{ preferences: NotifyPreferences; status: NotifyStatusSnapshot }> {
    return this.api.requestJson('/api/notify/preferences', {
      signal: options.signal,
    });
  }

  updatePreferences(
    patch: NotifyPreferencesPatch,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ preferences: NotifyPreferences; status: NotifyStatusSnapshot }> {
    return this.api.requestJson('/api/notify/preferences', {
      signal: options.signal,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }

  getPushPublicKey(options: { signal?: AbortSignal } = {}): Promise<{ publicKey: string }> {
    return this.api.requestJson('/api/notify/push/key', {
      signal: options.signal,
    });
  }

  listSubscriptions(
    options: { signal?: AbortSignal } = {},
  ): Promise<{ subscriptions: WebPushSubscriptionPublic[] }> {
    return this.api.requestJson('/api/notify/subscriptions', {
      signal: options.signal,
    });
  }

  subscribePush(
    input: WebPushSubscriptionInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ subscription: WebPushSubscriptionPublic }> {
    return this.api.requestJson('/api/notify/subscriptions', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  deleteSubscription(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: boolean; id: string }> {
    return this.api.requestJson('/api/notify/subscriptions/' + encodeURIComponent(id), {
      signal: options.signal,
      method: 'DELETE',
    });
  }

  createFeishuPairCode(
    options: { signal?: AbortSignal } = {},
  ): Promise<{ code: string; expiresAt: string }> {
    return this.api.requestJson('/api/notify/feishu/pair-code', {
      signal: options.signal,
      method: 'POST',
    });
  }

  getFeishuBinding(
    options: { signal?: AbortSignal } = {},
  ): Promise<{ app: FeishuAppConfigPublic; binding: FeishuBindingPublic }> {
    return this.api.requestJson('/api/notify/feishu/binding', {
      signal: options.signal,
    });
  }

  updateFeishuBinding(
    patch: FeishuConfigPatch,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ app: FeishuAppConfigPublic; binding: FeishuBindingPublic }> {
    return this.api.requestJson('/api/notify/feishu/binding', {
      signal: options.signal,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }

  unbindFeishu(
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: boolean; binding: FeishuBindingPublic }> {
    return this.api.requestJson('/api/notify/feishu/binding', {
      signal: options.signal,
      method: 'DELETE',
    });
  }

  reportPresence(
    input: PresenceInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ ok: true }> {
    return this.api.requestJson('/api/notify/presence', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  sendTest(
    input: TestNotificationInput = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<{
    results: Record<string, { delivered: boolean; error?: string; skipped?: boolean }>;
  }> {
    return this.api.requestJson('/api/notify/test', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
}
