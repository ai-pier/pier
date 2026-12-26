import type { EvalHarness, NormalizedTokenUsage } from './model.ts';

export interface OpenAIUsagePayload {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
}

export interface AnthropicUsagePayload {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface TransportToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface TransportToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type TransportTurnMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | { role: 'assistant_tool_calls'; text?: string; calls: readonly TransportToolCall[] }
  | { role: 'tool_result'; callId: string; name: string; content: string };

/**
 * Normalize OpenAI Responses / Chat Completions and Anthropic Messages token usage
 * into a single canonical accounting basis so both harnesses are directly comparable:
 * - Anthropic `input_tokens` excludes cache read & cache creation tokens, so total
 *   prompt input is `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`.
 * - OpenAI `input_tokens` (or `prompt_tokens`) already includes `cached_tokens`.
 */
export function normalizeTokenUsage(
  harness: EvalHarness,
  raw: OpenAIUsagePayload | AnthropicUsagePayload | null | undefined,
): NormalizedTokenUsage {
  if (!raw) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
    };
  }

  if (harness === 'claude') {
    const a = raw as AnthropicUsagePayload;
    const uncachedInput = Math.max(0, a.input_tokens ?? 0);
    const cacheRead = Math.max(0, a.cache_read_input_tokens ?? 0);
    const cacheWrite = Math.max(0, a.cache_creation_input_tokens ?? 0);
    const output = Math.max(0, a.output_tokens ?? 0);
    const totalInput = uncachedInput + cacheRead + cacheWrite;
    return {
      inputTokens: totalInput,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      totalTokens: totalInput + output,
    };
  }

  const o = raw as OpenAIUsagePayload;
  const totalInput = Math.max(0, o.input_tokens ?? o.prompt_tokens ?? 0);
  const output = Math.max(0, o.output_tokens ?? o.completion_tokens ?? 0);
  const cacheRead = Math.max(
    0,
    o.input_tokens_details?.cached_tokens ?? o.prompt_tokens_details?.cached_tokens ?? 0,
  );
  const total = Math.max(totalInput + output, o.total_tokens ?? 0);
  return {
    inputTokens: totalInput,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: 0,
    totalTokens: total,
  };
}

export function addTokenUsage(
  a: NormalizedTokenUsage,
  b: NormalizedTokenUsage,
): NormalizedTokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

export interface TransportRequest {
  providerId: string;
  harness: EvalHarness;
  model: string;
  prompt?: string;
  systemPrompt?: string;
  messages?: readonly TransportTurnMessage[];
  tools?: readonly TransportToolDefinition[];
  baseUrl?: string;
  apiKey?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface TransportResponse {
  status: number;
  text: string;
  toolCalls: TransportToolCall[];
  usage: NormalizedTokenUsage;
  ttfbMs: number;
  totalMs: number;
  errorSource?: string;
}

export interface EvalTransport {
  send(req: TransportRequest): Promise<TransportResponse>;
}

function safeParseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function buildAnthropicPayload(req: TransportRequest): Record<string, unknown> {
  type AnthropicBlock = Record<string, unknown>;
  const messages: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = [];

  const pushBlocks = (role: 'user' | 'assistant', blocks: AnthropicBlock[]) => {
    if (blocks.length === 0) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  if (req.messages && req.messages.length > 0) {
    for (const msg of req.messages) {
      if (msg.role === 'system') continue;
      if (msg.role === 'user') {
        pushBlocks('user', [{ type: 'text', text: msg.content }]);
      } else if (msg.role === 'assistant') {
        pushBlocks('assistant', [{ type: 'text', text: msg.content }]);
      } else if (msg.role === 'assistant_tool_calls') {
        const blocks: AnthropicBlock[] = [];
        if (msg.text) blocks.push({ type: 'text', text: msg.text });
        for (const call of msg.calls) {
          blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments });
        }
        pushBlocks('assistant', blocks);
      } else if (msg.role === 'tool_result') {
        pushBlocks('user', [
          { type: 'tool_result', tool_use_id: msg.callId, content: msg.content },
        ]);
      }
    }
  } else {
    pushBlocks('user', [{ type: 'text', text: req.prompt ?? '' }]);
  }

  return {
    model: req.model,
    max_tokens: 2048,
    ...(req.systemPrompt ? { system: req.systemPrompt } : {}),
    messages,
    ...(req.tools && req.tools.length > 0
      ? {
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
          })),
        }
      : {}),
  };
}

function buildOpenAIResponsesPayload(req: TransportRequest): Record<string, unknown> {
  const input: Array<Record<string, unknown>> = [];
  if (req.messages && req.messages.length > 0) {
    for (const msg of req.messages) {
      if (msg.role === 'system') continue;
      if (msg.role === 'user' || msg.role === 'assistant') {
        input.push({ role: msg.role, content: msg.content });
      } else if (msg.role === 'assistant_tool_calls') {
        if (msg.text) input.push({ role: 'assistant', content: msg.text });
        for (const call of msg.calls) {
          input.push({
            type: 'function_call',
            call_id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          });
        }
      } else if (msg.role === 'tool_result') {
        input.push({
          type: 'function_call_output',
          call_id: msg.callId,
          output: msg.content,
        });
      }
    }
  } else {
    input.push({ role: 'user', content: req.prompt ?? '' });
  }

  return {
    model: req.model,
    ...(req.systemPrompt ? { instructions: req.systemPrompt } : {}),
    input,
    ...(req.tools && req.tools.length > 0
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        }
      : {}),
  };
}

function extractParsedResponse(
  harness: EvalHarness,
  rawText: string,
): { text: string; toolCalls: TransportToolCall[]; usage: NormalizedTokenUsage } {
  let usage = normalizeTokenUsage(harness, null);
  let text = rawText;
  const toolCalls: TransportToolCall[] = [];
  try {
    const parsed = JSON.parse(rawText) as {
      usage?: OpenAIUsagePayload | AnthropicUsagePayload;
      output_text?: string;
      output?: Array<{
        type?: string;
        call_id?: string;
        id?: string;
        name?: string;
        arguments?: unknown;
        content?: Array<{ type?: string; text?: string }>;
      }>;
      content?: Array<{
        type?: string;
        id?: string;
        name?: string;
        input?: unknown;
        text?: string;
      }>;
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: unknown };
          }>;
        };
      }>;
    };
    usage = normalizeTokenUsage(harness, parsed.usage);

    // 1. Anthropic Messages blocks (supports multiple tool_use blocks in one response)
    if (Array.isArray(parsed.content)) {
      const texts: string[] = [];
      for (const block of parsed.content) {
        if (block.type === 'tool_use' && block.name) {
          toolCalls.push({
            id: block.id ?? `tool_${toolCalls.length + 1}`,
            name: block.name,
            arguments: safeParseArgs(block.input),
          });
        } else if (typeof block.text === 'string') {
          texts.push(block.text);
        }
      }
      text = texts.join('\n');
    }

    // 2. OpenAI Responses API output items
    if (Array.isArray(parsed.output)) {
      const texts: string[] = [];
      for (const item of parsed.output) {
        if (item.type === 'function_call' && item.name) {
          toolCalls.push({
            id: item.call_id ?? item.id ?? `call_${toolCalls.length + 1}`,
            name: item.name,
            arguments: safeParseArgs(item.arguments),
          });
        } else if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if (typeof part.text === 'string') texts.push(part.text);
          }
        }
      }
      if (typeof parsed.output_text === 'string' && parsed.output_text) {
        text = parsed.output_text;
      } else if (texts.length > 0) {
        text = texts.join('\n');
      }
    } else if (typeof parsed.output_text === 'string') {
      text = parsed.output_text;
    }

    // 3. OpenAI Chat Completions fallback compatibility
    if (Array.isArray(parsed.choices) && parsed.choices[0]?.message) {
      const msg = parsed.choices[0].message;
      if (typeof msg.content === 'string') text = msg.content;
      for (const tc of msg.tool_calls ?? []) {
        if (tc.function?.name) {
          toolCalls.push({
            id: tc.id ?? `chat_${toolCalls.length + 1}`,
            name: tc.function.name,
            arguments: safeParseArgs(tc.function.arguments),
          });
        }
      }
    }
  } catch {
    // Preserve raw body text on non-JSON error responses.
  }
  return { text, toolCalls, usage };
}

/**
 * Deterministic offline mock transport used by dry-run mode only.
 * Never performs any outbound network request.
 */
export class DryRunMockTransport implements EvalTransport {
  async send(req: TransportRequest): Promise<TransportResponse> {
    const promptLen = req.prompt?.length ?? 120;
    const inputTokens = Math.max(120, Math.min(2400, Math.round(promptLen * 1.4)));
    const cacheReadTokens = Math.round(inputTokens * 0.4);
    const outputTokens = req.harness === 'codex' ? 180 : 210;
    const ttfbMs = req.harness === 'codex' ? 140 : 170;
    const totalMs = req.harness === 'codex' ? 420 : 480;
    return {
      status: 200,
      text: `[dry-run:${req.harness}:${req.model}] synthetic preview`,
      toolCalls: [],
      usage: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        totalTokens: inputTokens + outputTokens,
      },
      ttfbMs,
      totalMs,
    };
  }
}

/**
 * Provider-agnostic HTTP transport for explicit live runs (supports OpenAI Responses,
 * Anthropic Messages, and OpenAI Chat Completions tool-calling payloads).
 * Never invoked during default dry-run mode.
 */
export class LiveHttpTransport implements EvalTransport {
  async send(req: TransportRequest): Promise<TransportResponse> {
    if (!req.baseUrl) {
      return {
        status: 400,
        text: 'Missing provider baseUrl for live evaluation request',
        toolCalls: [],
        usage: normalizeTokenUsage(req.harness, null),
        ttfbMs: 0,
        totalMs: 0,
        errorSource: 'validation',
      };
    }

    const base = req.baseUrl.replace(/\/+$/, '');
    const isAnthropic = req.harness === 'claude';
    const url = isAnthropic ? `${base}/v1/messages` : `${base}/v1/responses`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (isAnthropic) {
      // Unconditionally include anthropic-version for all Claude/Anthropic Messages calls.
      headers['anthropic-version'] = '2023-06-01';
      if (req.apiKey) headers['x-api-key'] = req.apiKey;
    } else if (req.apiKey) {
      headers.authorization = `Bearer ${req.apiKey}`;
    }

    const payload = isAnthropic ? buildAnthropicPayload(req) : buildOpenAIResponsesPayload(req);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeoutMs);
    const onExternalAbort = () => controller.abort();
    req.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const t0 = Date.now();
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const ttfbMs = Math.max(1, Date.now() - t0);
      const rawText = await response.text();
      const totalMs = Math.max(ttfbMs, Date.now() - t0);
      const parsed = extractParsedResponse(req.harness, rawText);
      return {
        status: response.status,
        text: parsed.text,
        toolCalls: parsed.toolCalls,
        usage: parsed.usage,
        ttfbMs,
        totalMs,
        errorSource: response.ok ? undefined : 'upstream',
      };
    } catch (err) {
      const totalMs = Math.max(1, Date.now() - t0);
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      return {
        status: isTimeout ? 504 : 503,
        text: err instanceof Error ? err.message : String(err),
        toolCalls: [],
        usage: normalizeTokenUsage(req.harness, null),
        ttfbMs: totalMs,
        totalMs,
        errorSource: isTimeout ? 'timeout' : 'network',
      };
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
