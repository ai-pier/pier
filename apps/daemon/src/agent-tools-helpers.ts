import { randomBytes } from 'node:crypto';
import type { InjectOptions } from 'fastify';
import { PierError } from '@ai-pier/core/mcp-contracts';

export type InternalToolCaller = <T>(
  request: InjectOptions,
  ifRevision?: string,
) => Promise<{
  data: T;
  statusCode: number;
  headers: Record<string, unknown>;
}>;

function generateSharePassword(length = 12) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = randomBytes(length);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export async function executeProviderUpsertTool(
  args: {
    id: string;
    verify: boolean;
    setDefault?: boolean;
    wireApi: string;
    baseUrl: string;
    publicHeaders?: Record<string, string>;
    apiKeyEnv?: string;
    apiKey?: string;
    [key: string]: unknown;
  },
  callInternal: InternalToolCaller,
): Promise<object> {
  const { id, verify, setDefault, ...body } = args;
  if (verify) {
    const probeRes = await callInternal<{ ok: boolean; error?: string }>({
      method: 'POST',
      url: '/api/providers/probe',
      payload: {
        wireApi: body.wireApi,
        baseUrl: body.baseUrl,
        ...(body.publicHeaders && { publicHeaders: body.publicHeaders }),
        ...(body.apiKeyEnv && { apiKeyEnv: body.apiKeyEnv }),
        ...(body.apiKey !== undefined && { apiKey: body.apiKey }),
        existingId: id,
      },
    });
    if (!probeRes.data.ok) {
      throw new PierError(
        'provider_verification_failed',
        `网关验证未通过：${probeRes.data.error ?? '无法连接上游网关'}`,
        422,
      );
    }
  }
  const saved = await callInternal<Record<string, unknown>>({
    method: 'PUT',
    url: '/api/providers/' + encodeURIComponent(id),
    payload: body,
  });
  let provider = saved.data;
  let defaults: Record<string, string> | undefined;
  if (setDefault === true) {
    const updated = await callInternal<{ defaults: Record<string, string> }>({
      method: 'PUT',
      url: '/api/providers/defaults/' + encodeURIComponent(body.wireApi),
      payload: { providerId: id },
    });
    defaults = updated.data.defaults;
    provider = { ...provider, isDefault: true };
  } else if (setDefault === false && provider.isDefault === true) {
    const updated = await callInternal<{ defaults: Record<string, string> }>({
      method: 'PUT',
      url: '/api/providers/defaults/' + encodeURIComponent(body.wireApi),
      payload: { providerId: null },
    });
    defaults = updated.data.defaults;
    provider = { ...provider, isDefault: false };
  }
  return {
    provider,
    verified: verify,
    ...(defaults !== undefined && { defaults }),
  };
}

export async function executeProvidersListTool(
  args: { agent?: string; wireApi?: string },
  callInternal: InternalToolCaller,
): Promise<object> {
  const params = new URLSearchParams();
  if (args.agent) params.set('agent', args.agent);
  if (args.wireApi) params.set('wireApi', args.wireApi);
  const [listRes, defaultsRes] = await Promise.all([
    callInternal<unknown[]>({
      method: 'GET',
      url: '/api/providers' + (params.size ? '?' + params : ''),
    }),
    callInternal<{ defaults: Record<string, string> }>({
      method: 'GET',
      url: '/api/providers/defaults',
    }),
  ]);
  return { providers: listRes.data, defaults: defaultsRes.data.defaults };
}

export async function executeSessionShareCreateTool(
  args: {
    sessionId: string;
    password?: string;
    mode: string;
    ttlHours?: number | null;
    origin?: string;
  },
  callInternal: InternalToolCaller,
): Promise<object> {
  const { sessionId: id, password: given, mode, ttlHours, origin } = args;
  const generated = !given;
  const password = given ?? generateSharePassword();
  const created = await callInternal<{ id: string } & Record<string, unknown>>({
    method: 'POST',
    url: '/api/sessions/' + encodeURIComponent(id) + '/shares',
    payload: {
      password,
      mode,
      ...(ttlHours !== undefined && { ttlHours }),
    },
  });
  const url = origin ? origin.replace(/\/+$/, '') + '/#share=' + created.data.id : undefined;
  return {
    share: created.data,
    ...(generated && { password }),
    ...(url && { url }),
  };
}
