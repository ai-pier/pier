import type { McpPayload } from '../model.ts';

export interface McpFormState {
  transport: 'stdio' | 'http' | 'sse';
  commandOrUrl: string;
  cwd: string;
  argsText: string;
  envOrHeadersJson: string;
  bearerTokenEnvVar: string;
  enabled: boolean;
}

export function emptyMcpFormState(): McpFormState {
  return {
    transport: 'stdio',
    commandOrUrl: '',
    cwd: '',
    argsText: '',
    envOrHeadersJson: '',
    bearerTokenEnvVar: '',
    enabled: true,
  };
}

export function mcpPayloadToFormState(payload: McpPayload): McpFormState {
  const enabled = payload.enabled !== false;
  if (payload.transport === 'stdio') {
    const args = payload.args ?? [];
    const needsJson = args.some(
      (a) => a.includes('\n') || a === '' || a.trimStart().startsWith('['),
    );
    const argsText =
      args.length === 0 ? '' : needsJson ? JSON.stringify(args, null, 2) : args.join('\n');
    return {
      transport: 'stdio',
      commandOrUrl: payload.command,
      cwd: payload.cwd ?? '',
      argsText,
      envOrHeadersJson: payload.env ? JSON.stringify(payload.env, null, 2) : '',
      bearerTokenEnvVar: '',
      enabled,
    };
  }
  return {
    transport: payload.transport,
    commandOrUrl: payload.url,
    cwd: '',
    argsText: '',
    envOrHeadersJson: payload.headers ? JSON.stringify(payload.headers, null, 2) : '',
    bearerTokenEnvVar: payload.bearerTokenEnvVar ?? '',
    enabled,
  };
}

export function parseMcpArgsText(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
      throw new Error('Args JSON must be an array of strings');
    }
    return parsed.length > 0 ? parsed : undefined;
  }
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.length > 0 ? lines : undefined;
}

export function mcpFormStateToPayload(form: McpFormState): McpPayload {
  const parsedMap = form.envOrHeadersJson.trim()
    ? (JSON.parse(form.envOrHeadersJson) as Record<string, string>)
    : undefined;
  if (
    parsedMap !== undefined &&
    (!parsedMap || typeof parsedMap !== 'object' || Array.isArray(parsedMap))
  ) {
    throw new Error('Env/Headers must be a JSON object');
  }

  if (form.transport === 'stdio') {
    const args = parseMcpArgsText(form.argsText);
    const cwd = form.cwd.trim();
    return {
      transport: 'stdio',
      command: form.commandOrUrl.trim(),
      ...(args ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(parsedMap && Object.keys(parsedMap).length > 0 ? { env: parsedMap } : {}),
      ...(form.enabled ? {} : { enabled: false }),
    };
  }

  const bearer = form.bearerTokenEnvVar.trim();
  return {
    transport: form.transport,
    url: form.commandOrUrl.trim(),
    ...(bearer ? { bearerTokenEnvVar: bearer } : {}),
    ...(parsedMap && Object.keys(parsedMap).length > 0 ? { headers: parsedMap } : {}),
    ...(form.enabled ? {} : { enabled: false }),
  };
}
