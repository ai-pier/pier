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
  prompt: string;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs: number;
}

export interface TransportResponse {
  status: number;
  text: string;
  usage: NormalizedTokenUsage;
  ttfbMs: number;
  totalMs: number;
  errorSource?: string;
}

export interface EvalTransport {
  send(req: TransportRequest): Promise<TransportResponse>;
}

/**
 * Deterministic offline mock transport used by dry-run mode and unit tests.
 * Never performs any outbound network request.
 */
export class DryRunMockTransport implements EvalTransport {
  async send(req: TransportRequest): Promise<TransportResponse> {
    const inputTokens = Math.max(120, Math.min(2400, Math.round(req.prompt.length * 1.4)));
    const cacheReadTokens = Math.round(inputTokens * 0.4);
    const outputTokens = req.harness === 'codex' ? 180 : 210;
    const ttfbMs = req.harness === 'codex' ? 140 : 170;
    const totalMs = req.harness === 'codex' ? 420 : 480;
    return {
      status: 200,
      text: `[dry-run:${req.harness}:${req.model}] completed`,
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
 * Provider-agnostic HTTP transport for explicit live runs (supports OpenAI Responses
 * and Anthropic Messages endpoints). Never invoked during default dry-run mode.
 */
export class LiveHttpTransport implements EvalTransport {
  async send(req: TransportRequest): Promise<TransportResponse> {
    if (!req.baseUrl) {
      return {
        status: 400,
        text: 'Missing provider baseUrl for live evaluation request',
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
    if (req.apiKey) {
      if (isAnthropic) {
        headers['x-api-key'] = req.apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        headers.authorization = `Bearer ${req.apiKey}`;
      }
    }
    const body = isAnthropic
      ? {
          model: req.model,
          max_tokens: 1024,
          messages: [{ role: 'user', content: req.prompt }],
        }
      : {
          model: req.model,
          input: req.prompt,
        };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeoutMs);
    const t0 = Date.now();
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const ttfbMs = Math.max(1, Date.now() - t0);
      const rawText = await response.text();
      const totalMs = Math.max(ttfbMs, Date.now() - t0);
      let usage = normalizeTokenUsage(req.harness, null);
      let text = rawText;
      try {
        const parsed = JSON.parse(rawText) as {
          usage?: OpenAIUsagePayload | AnthropicUsagePayload;
          output_text?: string;
          content?: Array<{ text?: string }>;
        };
        usage = normalizeTokenUsage(req.harness, parsed.usage);
        if (typeof parsed.output_text === 'string') {
          text = parsed.output_text;
        } else if (Array.isArray(parsed.content)) {
          text = parsed.content.map((c) => c.text ?? '').join('\n');
        }
      } catch {
        // Keep raw body text when response is non-JSON error payload.
      }
      return {
        status: response.status,
        text,
        usage,
        ttfbMs,
        totalMs,
        errorSource: response.ok ? undefined : 'upstream',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
