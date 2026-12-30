import { randomBytes } from 'node:crypto';
import { lanCaFile } from '../lan-ca-download.ts';
import { LAN_CA_CER_FILENAME, LAN_CA_MOBILECONFIG_FILENAME } from '../lan-ca-mobile-guide.ts';
import { LAN_CA_DOWNLOAD_FILENAME, type LanCaInfo } from '../lan-tls-cert.ts';
import { localNotice, readUpgrade, type UpgradeState } from '../upgrade-state.ts';
import {
  PierError,
  type DaemonStatus,
  type DeviceConnectionState,
  type DeviceEnrollInput,
  type DevicePairCodeResult,
  type DevicePairRedeemInput,
  type EnableLanExposureInput,
  type SuggestedOriginSource,
} from '@ai-pier/core';
import { hubOrigin, validateConsoleUrl } from '../hub-origin.ts';
import { isLoopbackOriginUrl } from '../hub-origin-suggest.ts';
import { enrollWithHub, invitationLink, joinHub, pairWithCode } from '../device-pairing.ts';
import { nodeEnrollBodySchema, nodePairCodeRedeemSchema } from './schemas.ts';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ServerContext } from '../server.ts';
export function registerDeviceRoutes(
  api: FastifyInstance,
  {
    hub,
    node,
    uplinkManager,
    lanTls,
    resolveSuggestedOrigin,
    events,
    directory,
    localDeviceId,
    localDeviceName,
    serverVersion,
    getWebBuildId,
    principals,
    requireAdmin,
    syncWorkspaceInfo,
    journal,
    maintenanceListeners,
  }: ServerContext,
  onMaintenancePhase?: (phase: UpgradeState['phase'] | null) => void,
) {
  // Lightweight authenticated local/remote daemon status probe (~1-2ms):
  // strictly zero directory.read() catalog fan-out, zero tailscale subprocesses,
  // zero /api/doctor disk probing.
  api.get('/daemon/status', async (req): Promise<DaemonStatus> => {
    const principal = principals.get(req);
    if (!principal) {
      throw new PierError('unauthorized', '需要有效的身份认证。', 401);
    }
    const isAdmin = principal.role === 'admin';
    const ownerScope = principal.role === 'user' ? principal.id : undefined;
    const [joined, storedDevices, summary, uplinks] = await Promise.all([
      hub ? hub.store.joined() : Promise.resolve(undefined),
      hub ? hub.store.list(ownerScope) : Promise.resolve([]),
      directory.freshCachedSummary(),
      isAdmin && uplinkManager ? uplinkManager.listSummaries() : Promise.resolve(undefined),
    ]);
    let onlineDeviceCount = 0;
    for (const device of storedDevices) {
      if (hub?.online(device.id)) onlineDeviceCount += 1;
    }
    const role: 'hub' | 'node' = joined ? 'node' : 'hub';
    const hubConnection: DeviceConnectionState | undefined = joined
      ? (node?.status() ?? 'disconnected')
      : undefined;
    const hubLastError = isAdmin && joined ? node?.lastConnectionError() : undefined;
    const ownedIds = !isAdmin ? new Set(storedDevices.map((d) => d.id)) : undefined;
    const issues = isAdmin
      ? summary.issues
      : summary.issues.filter((issue) => Boolean(issue.deviceId && ownedIds!.has(issue.deviceId)));
    const maintenance = isAdmin ? localNotice(journal.directory) : undefined;
    return {
      running: true,
      version: serverVersion,
      ...(isAdmin && { pid: process.pid }),
      deviceId: hub?.store.id ?? localDeviceId,
      deviceName: hub?.store.name ?? localDeviceName,
      role,
      paired: Boolean(joined),
      ...(joined &&
        hubConnection && {
          hub: {
            id: joined.id,
            origin: joined.origin,
            ...(joined.consoleUrl && { consoleUrl: joined.consoleUrl }),
            connection: hubConnection,
            ...(hubLastError && { lastError: hubLastError }),
          },
        }),
      ...(uplinks !== undefined && { uplinks }),
      hubOnline: joined ? hubConnection === 'connected' : true,
      deviceCount: storedDevices.length,
      onlineDeviceCount,
      ...(isAdmin && summary.cached && { sessionCount: summary.sessionCount }),
      catalogCached: summary.cached,
      issues,
      ...(maintenance !== undefined && { maintenance }),
    };
  });
  // Only the local upgrade owner writes upgrade-state.json. Never accept status from HTTP body.
  api.post('/devices/maintenance', async (req) => {
    requireAdmin(req);
    const upgrade = readUpgrade(journal.directory);
    onMaintenancePhase?.(upgrade?.phase ?? null);
    const notice = localNotice(journal.directory);
    const [delivered, link] = await Promise.all([
      Promise.allSettled([...maintenanceListeners].map((send) => send(notice))),
      hub && (await hub.store.joined()) ? node?.announceMaintenance(notice) : undefined,
      uplinkManager?.announceMaintenance(notice),
    ]);
    for (const result of delivered)
      if (result.status === 'rejected') api.log.debug('pier.maintenance.sse_disconnected');
    return { link, ...(notice && { maintenance: notice }) };
  });
  if (hub) {
    api.get('/devices', async (req, reply) => {
      const principal = principals.get(req);
      const isAdmin = principal?.role === 'admin';
      const ownerScope = principal?.role === 'user' ? principal.id : undefined;
      const [joined, webBuildId] = await Promise.all([hub.store.joined(), getWebBuildId()]);
      if (webBuildId) reply.header('X-Pier-Web-Build', webBuildId);
      const suggested = !joined
        ? await resolveSuggestedOrigin(req).catch(() => undefined)
        : undefined;
      const lanExposure = !joined && lanTls && isAdmin ? lanTls.status() : undefined;
      const uplinks = isAdmin && uplinkManager ? await uplinkManager.listSummaries() : undefined;
      const hubLastError = isAdmin && joined ? node?.lastConnectionError() : undefined;
      return {
        maintenance: localNotice(journal.directory),
        ...(webBuildId && { webBuildId }),
        id: hub.store.id,
        name: hub.store.name,
        role: joined ? 'node' : 'hub',
        ...(suggested && {
          suggestedOrigin: suggested.origin,
          suggestedOriginSource: suggested.source,
        }),
        ...(lanExposure && { lanExposure }),
        ...(joined && {
          hub: {
            id: joined.id,
            origin: joined.origin,
            ...(joined.consoleUrl && { consoleUrl: joined.consoleUrl }),
            connection: node?.status() ?? 'disconnected',
            ...(hubLastError && { lastError: hubLastError }),
          },
        }),
        ...(uplinks !== undefined && { uplinks }),
        devices: (await hub.store.list(ownerScope)).map((d) => {
          const online = hub.online(d.id);
          const devicePlugins = online ? hub.devicePlugins(d.id) : [];
          const expectedPin = d.lastVerifiedOrigin
            ? hub.publicPinForOrigin(d.lastVerifiedOrigin)
            : undefined;
          const pinOutdated =
            !online &&
            Boolean(expectedPin) &&
            Boolean(d.lastVerifiedPin) &&
            d.lastVerifiedPin !== expectedPin;
          return {
            id: d.id,
            name: d.name,
            ...(d.ownerId && { ownerId: d.ownerId }),
            ...(d.platform && { platform: d.platform }),
            ...(d.nodeVersion && { nodeVersion: d.nodeVersion }),
            lastSeen: d.lastSeen,
            online,
            ...(pinOutdated && { pinOutdated: true }),
            ...(isAdmin && d.lastVerifiedOrigin && { lastVerifiedOrigin: d.lastVerifiedOrigin }),
            ...(d.maintenance && { maintenance: d.maintenance }),
            ...(devicePlugins.length > 0 && { plugins: devicePlugins }),
          };
        }),
      };
    });
    api.post<{ Body: { origin: string } }>(
      '/devices/invitation',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['origin'],
            properties: { origin: { type: 'string', minLength: 1, maxLength: 2048 } },
          },
        },
      },
      async (req) => {
        const principal = principals.get(req);
        const ownerId = principal?.role === 'user' ? principal.id : undefined;
        const normalizedOrigin = hubOrigin(req.body.origin);
        const pin = hub.publicPinForOrigin(normalizedOrigin);
        return {
          link: invitationLink(
            normalizedOrigin,
            hub.store.id,
            await hub.store.issueInvitation(ownerId, undefined, {
              origin: normalizedOrigin,
              pin: pin ?? null,
            }),
            pin,
          ),
          expiresIn: 600,
        };
      },
    );
    api.get('/devices/lan-exposure', async (req) => {
      requireAdmin(req);
      if (await hub.store.joined()) {
        throw new PierError('node_not_hub', '此设备不是汇总中心，无法管理局域网 HTTPS 入口。', 409);
      }
      if (!lanTls) {
        return { enabled: false, active: false };
      }
      return lanTls.status();
    });
    const requireLanCaHost = async () => {
      if (await hub.store.joined()) {
        throw new PierError('node_not_hub', '此设备不是汇总中心，未托管局域网 HTTPS 根证书。', 409);
      }
      if (!lanTls) {
        throw new PierError(
          'lan_exposure_unavailable',
          '当前运行模式未启用内置局域网 HTTPS 暴露。',
          501,
        );
      }
      return lanTls;
    };
    api.post('/devices/lan-exposure/ca-download', async (req) => {
      requireAdmin(req);
      return (await requireLanCaHost()).createLanCaDownload();
    });
    const requireLanCa = async () => {
      const ca = (await requireLanCaHost()).caCertificate();
      if (!ca) {
        throw new PierError(
          'lan_ca_not_found',
          '当前尚未生成托管的本地局域网根证书；请先开启内置局域网 HTTPS（pier expose lan）。',
          404,
        );
      }
      return ca;
    };
    const sendCa = (reply: FastifyReply, ca: LanCaInfo, filename: string) => {
      const file = lanCaFile(ca, filename);
      if (!file) return reply.code(404).send();
      return reply
        .type(file.type)
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .header('X-Pier-CA-Fingerprint', ca.fingerprint)
        .header('X-Pier-CA-Expires-At', ca.expiresAt)
        .send(file.body);
    };
    api.get('/devices/lan-exposure/ca.crt', async (_req, reply) =>
      sendCa(reply, await requireLanCa(), LAN_CA_DOWNLOAD_FILENAME),
    );
    api.get('/devices/lan-exposure/ca.cer', async (_req, reply) =>
      sendCa(reply, await requireLanCa(), LAN_CA_CER_FILENAME),
    );
    api.get('/devices/lan-exposure/ca.mobileconfig', async (_req, reply) =>
      sendCa(reply, await requireLanCa(), LAN_CA_MOBILECONFIG_FILENAME),
    );

    const tickets = new Map<string, { ca: LanCaInfo; expiresAt: number; remaining: number }>();
    const ticketPrefix = '/api/devices/lan-exposure/ca-ticket/';
    api.post('/devices/lan-exposure/ca-ticket', async () => {
      const ca = await requireLanCa();
      const now = Date.now();
      for (const [key, ticket] of tickets) {
        if (ticket.expiresAt <= now || !ticket.remaining) tickets.delete(key);
      }
      if (tickets.size >= 64) tickets.delete(tickets.keys().next().value!);
      const token = randomBytes(24).toString('base64url');
      const expiresIn = 60;
      tickets.set(token, { ca, expiresAt: now + expiresIn * 1000, remaining: 3 });
      const base = ticketPrefix + token + '/';
      return {
        token,
        expiresIn,
        mobileConfigUrl: base + LAN_CA_MOBILECONFIG_FILENAME,
        crtUrl: base + LAN_CA_DOWNLOAD_FILENAME,
        cerUrl: base + LAN_CA_CER_FILENAME,
      };
    });
    api.get<{ Params: { token: string; filename: string } }>(
      '/devices/lan-exposure/ca-ticket/:token/:filename',
      (req, reply) => {
        const { token, filename } = req.params;
        const ticket = tickets.get(token);
        if (!ticket || req.method !== 'GET' || req.url !== ticketPrefix + token + '/' + filename)
          return reply.code(404).send();
        if (ticket.expiresAt <= Date.now() || !ticket.remaining) {
          tickets.delete(token);
          return reply.code(410).send();
        }
        if (
          ![LAN_CA_DOWNLOAD_FILENAME, LAN_CA_CER_FILENAME, LAN_CA_MOBILECONFIG_FILENAME].includes(
            filename,
          )
        )
          return reply.code(404).send();
        ticket.remaining--;
        return sendCa(reply, ticket.ca, filename);
      },
    );
    api.post<{ Body?: EnableLanExposureInput }>(
      '/devices/lan-exposure',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            properties: {
              host: { type: 'string', minLength: 1, maxLength: 128 },
              port: { type: 'integer', minimum: 1, maximum: 65535 },
            },
          },
        },
      },
      async (req) => {
        requireAdmin(req);
        if (await hub.store.joined()) {
          throw new PierError(
            'node_not_hub',
            '此设备不是汇总中心，无法开启局域网 HTTPS 入口。',
            409,
          );
        }
        if (!lanTls) {
          throw new PierError(
            'lan_exposure_unavailable',
            '当前运行模式未启用内置局域网 HTTPS 暴露。',
            501,
          );
        }
        return lanTls.enable(req.body ?? {});
      },
    );
    api.delete('/devices/lan-exposure', async (req) => {
      requireAdmin(req);
      if (await hub.store.joined()) {
        throw new PierError('node_not_hub', '此设备不是汇总中心，无法关闭局域网 HTTPS 入口。', 409);
      }
      if (!lanTls) {
        throw new PierError(
          'lan_exposure_unavailable',
          '当前运行模式未启用内置局域网 HTTPS 暴露。',
          501,
        );
      }
      const status = await lanTls.disable();
      tickets.clear();
      return status;
    });
    api.post<{ Body?: { origin?: string; consoleUrl?: string } }>(
      '/devices/pair-code',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            properties: {
              origin: { type: 'string', minLength: 1, maxLength: 2048 },
              consoleUrl: { type: 'string', minLength: 1, maxLength: 2048 },
            },
          },
        },
      },
      async (req): Promise<DevicePairCodeResult> => {
        const principal = principals.get(req);
        const ownerId = principal?.role === 'user' ? principal.id : undefined;
        const consoleUrl = validateConsoleUrl(req.body?.consoleUrl);
        const explicitOrigin = req.body?.origin?.trim();
        let normalizedOrigin: string | undefined;
        let originSource: SuggestedOriginSource | undefined;
        if (explicitOrigin) {
          normalizedOrigin = hubOrigin(explicitOrigin);
        } else {
          const resolved = await resolveSuggestedOrigin(req).catch(() => undefined);
          if (resolved) {
            normalizedOrigin = hubOrigin(resolved.origin);
            originSource = resolved.source;
          }
        }
        const pin = normalizedOrigin
          ? hub.publicPinForOrigin(normalizedOrigin, originSource)
          : undefined;
        const code = await hub.store.issueInvitation(
          ownerId,
          consoleUrl,
          normalizedOrigin ? { origin: normalizedOrigin, pin: pin ?? null } : undefined,
        );
        const pinFlag = pin ? ` --pin ${pin}` : '';
        const isLoopback = normalizedOrigin ? isLoopbackOriginUrl(normalizedOrigin) : false;
        return {
          code,
          hubId: hub.store.id,
          expiresIn: 600,
          ...(normalizedOrigin && { origin: normalizedOrigin }),
          ...(originSource && { originSource }),
          ...(consoleUrl && { consoleUrl }),
          ...(pin && { pin }),
          ...(normalizedOrigin && {
            command: `pier connect --hub ${normalizedOrigin} --pair ${code}${pinFlag}`,
          }),
          ...(isLoopback && { warning: 'loopback_origin' as const }),
        };
      },
    );
    if (node)
      api.post<{ Body: { invitation: string } }>(
        '/devices/join',
        {
          bodyLimit: 4096,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['invitation'],
              properties: { invitation: { type: 'string', minLength: 1, maxLength: 3000 } },
            },
          },
        },
        async (req) => {
          requireAdmin(req);
          const joined = await joinHub(hub.store, req.body.invitation);
          await syncWorkspaceInfo(true);
          await node.start();
          return joined;
        },
      );
    if (node)
      api.post<{ Body: DevicePairRedeemInput }>(
        '/devices/pair-with-code',
        {
          bodyLimit: 4096,
          schema: { body: nodePairCodeRedeemSchema },
        },
        async (req) => {
          requireAdmin(req);
          const paired = await pairWithCode(hub.store, req.body);
          await syncWorkspaceInfo(true);
          await node.reconnect();
          return paired;
        },
      );
    if (node)
      api.post<{ Body: DeviceEnrollInput }>(
        '/devices/enroll',
        {
          bodyLimit: 8192,
          schema: { body: nodeEnrollBodySchema },
        },
        async (req) => {
          requireAdmin(req);
          const enrolled = await enrollWithHub(hub.store, req.body);
          await syncWorkspaceInfo(true);
          await node.reconnect();
          return enrolled;
        },
      );
    if (node)
      api.post('/devices/leave', async (req) => {
        requireAdmin(req);
        const force =
          typeof req.body === 'object' &&
          req.body !== null &&
          (req.body as { force?: unknown }).force === true;
        await node.leaveRevoked(force);
        await syncWorkspaceInfo(true);
        return { ok: true };
      });
    api.delete<{ Querystring: { maxAgeDays?: string } }>(
      '/devices/offline',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              maxAgeDays: { type: 'string', pattern: '^(?:0|[1-9][0-9]{0,2})$' },
            },
          },
        },
      },
      async (req) => {
        requireAdmin(req);
        const days = req.query.maxAgeDays ? Math.min(365, Number(req.query.maxAgeDays)) : 7;
        const removed = await hub.store.pruneOffline(days * 86_400_000, (id) => hub.online(id));
        for (const item of removed) await events.removeDevice(item.id, item.sessions, item.ownerId);
        return { removed: removed.map((item) => item.id) };
      },
    );
    api.patch<{ Params: { id: string }; Body: { name: string } }>(
      '/devices/:id',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string', format: 'uuid' } },
          },
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['name'],
            properties: { name: { type: 'string', minLength: 1, maxLength: 128 } },
          },
        },
      },
      async (req) => {
        const { id } = req.params;
        const previous = await hub.store.get(id);
        const principal = principals.get(req);
        if (principal?.role === 'user') {
          if (!previous) throw new PierError('device_not_found', '设备不存在。', 404);
          if (previous.ownerId !== principal.id)
            throw new PierError('device_access_denied', '无权操作该设备。', 403);
        }
        const name = await hub.store.rename(id, req.body.name);
        if (previous && previous.name !== name)
          await events.deviceCatalog(id, previous.sessions, previous.sessions, {
            directoryChanged: true,
            ...(previous.ownerId && { ownerId: previous.ownerId }),
          });
        return { id, name };
      },
    );
    api.delete<{ Params: { id: string } }>(
      '/devices/:id',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string', format: 'uuid' } },
          },
        },
      },
      async (req) => {
        const existing = await hub.store.get(req.params.id);
        const principal = principals.get(req);
        if (principal?.role === 'user') {
          if (!existing) throw new PierError('device_not_found', '设备不存在。', 404);
          if (existing.ownerId !== principal.id)
            throw new PierError('device_access_denied', '无权操作该设备。', 403);
        }
        const sessions = existing?.sessions ?? [];
        if (!(await hub.revoke(req.params.id)))
          throw new PierError('device_not_found', '设备不存在。', 404);
        await events.removeDevice(req.params.id, sessions, existing?.ownerId);
        return { ok: true };
      },
    );
  }
}
