import { existsSync, readFileSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { PierError, type LocalQuotaService } from '@ai-pier/core';
import {
  pluginIdPattern,
  pluginMethodNamePattern,
  pluginProtocolVersion,
  pluginStreamTypePattern,
  type PierDevicePluginDescriptor,
  type PierDeviceStream,
  type PierLocalPathInfo,
  type PierNodeMethodHandler,
  type PierNodePluginHost,
  type PierNodeStreamHandler,
  type PierPlugin,
  type PluginRuntimeRoot,
} from '@ai-pier/core/plugin';
import {
  createLocalMemoryStreamPair,
  DEFAULT_MAX_STREAMS_PER_DEVICE,
  validateStreamParams,
} from './device-stream.ts';
import { formatPluginRemediationHint, type PluginLoadFailure } from './plugins.ts';

interface RegisteredNodePlugin {
  id: string;
  version: string;
  allowCallFrom: ReadonlySet<string>;
  methods: Map<string, PierNodeMethodHandler>;
  streams: Map<string, PierNodeStreamHandler>;
  closer?: () => void | Promise<void>;
}

export interface NodePluginSkippedEntry {
  readonly id: string;
  readonly module: string;
  readonly scope: 'hub-only';
  readonly reason: 'hub_only_skipped';
  readonly stage: 'node';
}

export interface NodePluginRuntimeOptions {
  quota?: LocalQuotaService;
  deviceId: string;
  deviceName: string;
  stateDir: string;
  plugins: readonly PierPlugin[];
  pluginConfigs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  listRuntimeRoots?: () => PluginRuntimeRoot[];
  maxStreams?: number;
  log?: (
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ) => void;
}

function readConfiguredPluginMetadata(stateDir: string): {
  options: Map<string, Readonly<Record<string, unknown>>>;
  modules: Map<string, string>;
} {
  const options = new Map<string, Readonly<Record<string, unknown>>>();
  const modules = new Map<string, string>();
  const file = process.env.PIER_PLUGINS_CONFIG || join(stateDir, 'plugins.json');
  if (!isAbsolute(file) || !existsSync(file)) return { options, modules };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return { options, modules };
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') continue;
      if (typeof entry.module === 'string' && entry.module.trim()) {
        modules.set(entry.id, entry.module.trim());
      }
      if (entry.options && typeof entry.options === 'object' && !Array.isArray(entry.options)) {
        options.set(entry.id, Object.freeze({ ...(entry.options as Record<string, unknown>) }));
      }
    }
  } catch {
    /* Ignore unreadable or unrelated manifest files when reading optional node config. */
  }
  return { options, modules };
}

function resolveSafeLocalPath(targetPath: string, rootDir?: string): string {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    throw new PierError('invalid_path', '路径无效。', 400);
  }
  if (rootDir !== undefined) {
    if (typeof rootDir !== 'string' || !rootDir.trim() || rootDir.includes('\0')) {
      throw new PierError('invalid_path', '根目录路径无效。', 400);
    }
    const base = resolve(rootDir);
    const candidate = resolve(base, targetPath);
    const rel = relative(base, candidate);
    if (
      rel === '..' ||
      rel.startsWith('..' + '/') ||
      rel.startsWith('..' + '\\') ||
      isAbsolute(rel)
    ) {
      throw new PierError('path_outside_root', '路径超出允许的根目录范围。', 403);
    }
    return candidate;
  }
  return resolve(targetPath);
}

async function inspectSafeLocalPath(targetPath: string): Promise<PierLocalPathInfo> {
  const resolved = resolveSafeLocalPath(targetPath);
  try {
    const stats = await lstat(resolved);
    let canonical: string | undefined;
    try {
      canonical = await realpath(resolved);
    } catch {
      canonical = undefined;
    }
    return {
      exists: true,
      isFile: stats.isFile(),
      isDirectory: stats.isDirectory(),
      ...(canonical && { realPath: canonical }),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false, isFile: false, isDirectory: false };
    }
    throw err;
  }
}

/**
 * Shared plugin `node()` execution host used identically on the local Hub
 * and on remote DeviceNodes so plugin node code runs 100% isomorphically.
 */
export class NodePluginRuntime {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly stateDir: string;
  private readonly quota?: LocalQuotaService;
  private readonly plugins: readonly PierPlugin[];
  private readonly pluginConfigs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  private readonly listRuntimeRootsFn?: () => PluginRuntimeRoot[];
  private readonly maxStreams: number;
  private readonly logFn?: NodePluginRuntimeOptions['log'];
  private readonly registry = new Map<string, RegisteredNodePlugin>();
  private readonly failuresList: PluginLoadFailure[] = [];
  private readonly skippedList: NodePluginSkippedEntry[] = [];
  private readonly activeStreams = new Set<PierDeviceStream>();
  private initPromise?: Promise<void>;
  private closed = false;

  constructor(options: NodePluginRuntimeOptions) {
    this.quota = options.quota;
    this.deviceId = options.deviceId;
    this.deviceName = options.deviceName;
    this.stateDir = options.stateDir;
    this.plugins = options.plugins;
    this.pluginConfigs = options.pluginConfigs;
    this.listRuntimeRootsFn = options.listRuntimeRoots;
    this.maxStreams = options.maxStreams ?? DEFAULT_MAX_STREAMS_PER_DEVICE;
    this.logFn = options.log;
  }

  init(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return (this.initPromise ??= this.initializeAll());
  }

  failures(): readonly PluginLoadFailure[] {
    return [...this.failuresList];
  }

  skipped(): readonly NodePluginSkippedEntry[] {
    return [...this.skippedList];
  }

  private async initializeAll(): Promise<void> {
    const { options: manifestOptions, modules: manifestModules } = readConfiguredPluginMetadata(
      this.stateDir,
    );
    for (const plugin of this.plugins) {
      const candidateId =
        plugin && typeof plugin === 'object' && typeof plugin.id === 'string' && plugin.id.trim()
          ? plugin.id.trim()
          : undefined;
      try {
        if (
          plugin?.protocolVersion !== pluginProtocolVersion ||
          typeof plugin.id !== 'string' ||
          !pluginIdPattern.test(plugin.id)
        ) {
          throw new Error('Invalid PierPlugin v1 export');
        }
        if (plugin.scope === 'hub-only') {
          const moduleRef = manifestModules.get(plugin.id) ?? '<inline>';
          this.skippedList.push({
            id: plugin.id,
            module: moduleRef,
            scope: 'hub-only',
            reason: 'hub_only_skipped',
            stage: 'node',
          });
          this.logFn?.('info', 'pier.node_plugin.hub_only_skipped', {
            pluginId: plugin.id,
            module: moduleRef,
            scope: 'hub-only',
            reason: 'hub_only_skipped',
            stage: 'node',
          });
          continue;
        }
        if (plugin.scope !== undefined && plugin.scope !== 'any') {
          throw new Error(`Invalid PierPlugin scope for ${plugin.id}`);
        }
        if (plugin.node === undefined) continue;
        if (typeof plugin.node !== 'function') {
          throw new Error(`Invalid PierPlugin node hook for ${plugin.id}`);
        }
        if (this.registry.has(plugin.id)) {
          throw new Error(`Duplicate node plugin: ${plugin.id}`);
        }
        const allowCallFrom = new Set<string>(
          (plugin.allowPluginCallFrom ?? []).filter(
            (item) => typeof item === 'string' && pluginIdPattern.test(item),
          ),
        );
        const entry: RegisteredNodePlugin = {
          id: plugin.id,
          version: plugin.version ?? '0.0.0',
          allowCallFrom,
          methods: new Map(),
          streams: new Map(),
        };

        const config = Object.freeze({
          ...(manifestOptions.get(plugin.id) ?? {}),
          ...(this.pluginConfigs?.[plugin.id] ?? {}),
        });
        const quota = this.quota;
        const host: PierNodePluginHost = {
          get quota() {
            if (!quota)
              throw new Error('Node plugin requires an explicit LocalQuotaService dependency');
            return quota;
          },
          deviceId: this.deviceId,
          deviceName: this.deviceName,
          stateDir: this.stateDir,
          config,
          registerMethod: (method, handler) => {
            if (typeof method !== 'string' || !pluginMethodNamePattern.test(method)) {
              throw new Error(`Invalid plugin method name "${method}" in ${plugin.id}`);
            }
            if (typeof handler !== 'function') {
              throw new Error(`Invalid plugin method handler for ${plugin.id}.${method}`);
            }
            if (entry.methods.has(method)) {
              throw new Error(`Duplicate plugin method ${plugin.id}.${method}`);
            }
            entry.methods.set(method, handler as PierNodeMethodHandler);
          },
          registerStreamHandler: (streamType, handler) => {
            if (typeof streamType !== 'string' || !pluginStreamTypePattern.test(streamType)) {
              throw new Error(`Invalid plugin streamType "${streamType}" in ${plugin.id}`);
            }
            if (typeof handler !== 'function') {
              throw new Error(`Invalid plugin stream handler for ${plugin.id}:${streamType}`);
            }
            if (entry.streams.has(streamType)) {
              throw new Error(`Duplicate plugin stream handler ${plugin.id}:${streamType}`);
            }
            entry.streams.set(streamType, handler);
          },
          resolveLocalPath: resolveSafeLocalPath,
          inspectLocalPath: inspectSafeLocalPath,
          ...(this.listRuntimeRootsFn && {
            listRuntimeRoots: () => this.listRuntimeRootsFn!(),
          }),
          log: (level, msg, fields) => {
            this.logFn?.(level, msg, { plugin: plugin.id, ...(fields ?? {}) });
          },
        };

        const cleanup = await plugin.node(host);
        if (typeof cleanup === 'function') {
          entry.closer = cleanup;
        } else if (cleanup && typeof cleanup === 'object' && typeof cleanup.close === 'function') {
          entry.closer = cleanup.close.bind(cleanup);
        }
        this.registry.set(plugin.id, entry);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const moduleRef =
          (candidateId ? manifestModules.get(candidateId) : undefined) ?? '<inline>';
        const target = candidateId ?? moduleRef;
        const hint = formatPluginRemediationHint(target);
        this.failuresList.push({
          ...(candidateId && { id: candidateId }),
          module: moduleRef,
          error: `Node plugin initialization failed: ${message}`,
          hint,
          stage: 'node',
        });
        if (this.logFn) {
          this.logFn('warn', 'pier.node_plugin.load_failed', {
            pluginId: candidateId ?? null,
            module: moduleRef,
            stage: 'node',
            error: message,
            hint,
          });
        } else {
          console.error(`[pier] Warning: skipping node plugin "${target}": ${message}. ${hint}`);
        }
      }
    }
  }

  descriptors(): PierDevicePluginDescriptor[] {
    return [...this.registry.values()].map((entry) => ({
      id: entry.id,
      version: entry.version,
      methods: [...entry.methods.keys()].sort(),
      streams: [...entry.streams.keys()].sort(),
    }));
  }

  canCallerInvoke(pluginId: string, callerPluginId: string): boolean {
    if (pluginId === callerPluginId) return true;
    const entry = this.registry.get(pluginId);
    return entry?.allowCallFrom.has(callerPluginId) === true;
  }

  private resolvePlugin(pluginId: string, callerPluginId: string): RegisteredNodePlugin {
    if (!pluginIdPattern.test(pluginId) || !pluginIdPattern.test(callerPluginId)) {
      throw new PierError('invalid_request', '插件标识格式无效。', 400);
    }
    const entry = this.registry.get(pluginId);
    if (!entry) {
      throw new PierError(
        'plugin_unavailable_on_device',
        `目标设备未安装或未启用插件 ${pluginId}。`,
        501,
      );
    }
    if (callerPluginId !== pluginId && !entry.allowCallFrom.has(callerPluginId)) {
      throw new PierError(
        'plugin_scope_denied',
        `插件 ${callerPluginId} 无权调用设备插件 ${pluginId}。`,
        403,
      );
    }
    return entry;
  }

  async callMethod<TResult = unknown>(input: {
    pluginId: string;
    callerPluginId: string;
    method: string;
    params?: unknown;
    signal?: AbortSignal;
  }): Promise<TResult> {
    await this.init();
    if (this.closed) {
      throw new PierError('device_offline', '节点插件运行时已关闭。', 503);
    }
    const entry = this.resolvePlugin(input.pluginId, input.callerPluginId);
    if (!pluginMethodNamePattern.test(input.method)) {
      throw new PierError('invalid_request', '方法名格式无效。', 400);
    }
    const handler = entry.methods.get(input.method);
    if (!handler) {
      throw new PierError(
        'plugin_method_not_found',
        `设备插件 ${input.pluginId} 未注册方法 ${input.method}。`,
        404,
      );
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (input.signal) {
      if (input.signal.aborted) controller.abort();
      else input.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      return (await handler(input.params, {
        pluginId: input.pluginId,
        method: input.method,
        callerPluginId: input.callerPluginId,
        deviceId: this.deviceId,
        signal: controller.signal,
      })) as TResult;
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
    }
  }

  resolveStreamHandler(
    pluginId: string,
    callerPluginId: string,
    streamType: string,
  ): PierNodeStreamHandler {
    const entry = this.resolvePlugin(pluginId, callerPluginId);
    if (!pluginStreamTypePattern.test(streamType)) {
      throw new PierError('invalid_request', '数据流类型格式无效。', 400);
    }
    const handler = entry.streams.get(streamType);
    if (!handler) {
      throw new PierError(
        'plugin_stream_not_found',
        `设备插件 ${pluginId} 未注册数据流处理器 ${streamType}。`,
        404,
      );
    }
    return handler;
  }

  async openLocalStream(input: {
    pluginId: string;
    callerPluginId: string;
    streamType: string;
    params?: Record<string, unknown>;
    maxBufferedBytes?: number;
    idleTimeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<PierDeviceStream> {
    await this.init();
    if (input.signal?.aborted) {
      throw new PierError('stream_aborted', '建立设备数据流已取消。', 499);
    }
    if (this.closed) {
      throw new PierError('device_offline', '节点插件运行时已关闭。', 503);
    }
    const handler = this.resolveStreamHandler(
      input.pluginId,
      input.callerPluginId,
      input.streamType,
    );
    if (this.activeStreams.size >= this.maxStreams) {
      throw new PierError('device_stream_limit', '该设备并发数据流隧道数已达上限。', 429);
    }
    const validatedParams = validateStreamParams(input.params);
    const controller = new AbortController();
    let hubStreamRef: PierDeviceStream | undefined;
    const { hubStream, nodeStream } = createLocalMemoryStreamPair({
      deviceId: this.deviceId,
      pluginId: input.pluginId,
      streamType: input.streamType,
      maxBufferedBytes: input.maxBufferedBytes,
      idleTimeoutMs: input.idleTimeoutMs,
      onCleanup: () => {
        if (hubStreamRef) this.activeStreams.delete(hubStreamRef);
        controller.abort();
      },
    });
    hubStreamRef = hubStream;
    this.activeStreams.add(hubStream);
    try {
      const pending = handler(nodeStream, {
        pluginId: input.pluginId,
        streamType: input.streamType,
        callerPluginId: input.callerPluginId,
        deviceId: this.deviceId,
        params: validatedParams,
        signal: controller.signal,
      });
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        void (pending as Promise<void>).catch((err) => {
          this.logFn?.('warn', 'pier.node_plugin.stream_failed', {
            plugin: input.pluginId,
            streamType: input.streamType,
            error: err instanceof Error ? err.message : String(err),
          });
          nodeStream.close(1011, 'stream handler failed');
        });
      }
    } catch (err) {
      hubStream.close(1011, 'stream handler failed');
      throw err;
    }
    return hubStream;
  }

  activeStreamCount(): number {
    return this.activeStreams.size;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const stream of [...this.activeStreams]) {
      stream.close(1001, 'node stopping');
    }
    this.activeStreams.clear();
    const entries = [...this.registry.values()].reverse();
    for (const entry of entries) {
      if (!entry.closer) continue;
      try {
        await entry.closer();
      } catch {
        this.logFn?.('warn', 'pier.node_plugin.close_failed', { plugin: entry.id });
      }
    }
  }
}
