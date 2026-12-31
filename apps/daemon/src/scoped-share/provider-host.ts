import {
  PierError,
  type PierScopedShareHost,
  type ScopedShareCredentialHost,
  type ScopedShareProvider,
} from '@ai-pier/core';
import { ScopedShareRegistry, type ScopedShareRegistryLogger } from './registry.ts';

export interface ScopedShareProviderHostOptions {
  readonly registry: ScopedShareRegistry;
  readonly credentials?: ScopedShareCredentialHost;
  readonly log?: ScopedShareRegistryLogger;
}

/**
 * Thin host adapter connecting server-plugin contexts to `ScopedShareRegistry`
 * and the host-owned credential algorithm port.
 */
export interface ScopedShareProviderHost {
  readonly registry: ScopedShareRegistry;
  readonly credentialsAvailable: boolean;
  readonly credentials: ScopedShareCredentialHost;
  forPlugin(pluginId: string, track?: (cleanup: () => void) => () => void): PierScopedShareHost;
  unregisterPlugin(pluginId: string): number;
  close(): Promise<void>;
}

const REQUIRED_CREDENTIAL_METHODS: readonly (keyof ScopedShareCredentialHost)[] = [
  'generateShareId',
  'generateGuestToken',
  'hashToken',
  'hashPassword',
  'verifyPassword',
  'formatFragment',
];

function credentialsUnavailableError(): PierError {
  return new PierError(
    'scoped_share_credentials_unavailable',
    'Scoped share credential host is not configured.',
    503,
  );
}

/**
 * Fail-closed credential host port used when no credential engine is wired.
 * Never falls back to weak hashes or dummy verifiers.
 */
export function createUnavailableScopedShareCredentials(): ScopedShareCredentialHost {
  return Object.freeze({
    generateShareId(): string {
      throw credentialsUnavailableError();
    },
    generateGuestToken(_provider: string): {
      readonly token: string;
      readonly tokenDigest: string;
    } {
      throw credentialsUnavailableError();
    },
    hashToken(_token: string): string {
      throw credentialsUnavailableError();
    },
    async hashPassword(_password: string): Promise<string> {
      throw credentialsUnavailableError();
    },
    async verifyPassword(_password: string, _verifier: string): Promise<boolean> {
      throw credentialsUnavailableError();
    },
    formatFragment(_provider: string, _shareId: string): string {
      throw credentialsUnavailableError();
    },
  });
}

function validateCredentialsPort(credentials: ScopedShareCredentialHost): void {
  if (!credentials || typeof credentials !== 'object') {
    throw new PierError(
      'invalid_scoped_share_credentials',
      'Scoped share credentials port must be an object.',
      500,
    );
  }
  for (const method of REQUIRED_CREDENTIAL_METHODS) {
    if (typeof credentials[method] !== 'function') {
      throw new PierError(
        'invalid_scoped_share_credentials',
        `Scoped share credentials port is missing required method "${method}".`,
        500,
      );
    }
  }
}

export function createScopedShareProviderHost(
  options: ScopedShareProviderHostOptions,
): ScopedShareProviderHost {
  if (!(options?.registry instanceof ScopedShareRegistry)) {
    throw new PierError(
      'invalid_scoped_share_host',
      'ScopedShareProviderHost requires a ScopedShareRegistry instance.',
      500,
    );
  }
  const { registry, log } = options;
  if (options.credentials !== undefined) {
    validateCredentialsPort(options.credentials);
  }
  const credentialsAvailable = options.credentials !== undefined;
  const credentials: ScopedShareCredentialHost =
    options.credentials ?? createUnavailableScopedShareCredentials();

  return {
    registry,
    credentialsAvailable,
    credentials,
    forPlugin(pluginId: string, track?: (cleanup: () => void) => () => void): PierScopedShareHost {
      return Object.freeze({
        credentials,
        registerProvider(provider: ScopedShareProvider): () => void {
          const unregister = registry.register(pluginId, provider);
          log?.(
            'debug',
            { pluginId, provider: provider.key },
            'pier.scoped_share.provider_registered',
          );
          return track ? track(unregister) : unregister;
        },
        unregisterProvider(key: string): boolean {
          const removed = registry.unregisterByOwner(pluginId, key);
          if (removed) {
            log?.('debug', { pluginId, provider: key }, 'pier.scoped_share.provider_unregistered');
          }
          return removed;
        },
      });
    },
    unregisterPlugin(pluginId: string): number {
      const removed = registry.unregisterPlugin(pluginId);
      if (removed > 0) {
        log?.('debug', { pluginId, removed }, 'pier.scoped_share.plugin_providers_unregistered');
      }
      return removed;
    },
    close(): Promise<void> {
      return registry.close();
    },
  };
}

const attachedProviderHosts = new WeakMap<object, ScopedShareProviderHost>();

/**
 * Bind a `ScopedShareProviderHost` to a specific `PluginServerHost` instance so
 * `pluginServer` can scope registration ownership and lifecycle cleanup per host.
 */
export function attachScopedShareProviderHost(
  host: object,
  providerHost: ScopedShareProviderHost,
): void {
  attachedProviderHosts.set(host, providerHost);
}

export function getAttachedScopedShareProviderHost(
  host: object | undefined,
): ScopedShareProviderHost | undefined {
  return host ? attachedProviderHosts.get(host) : undefined;
}
