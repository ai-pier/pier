import { randomUUID } from 'node:crypto';
import type { IncomingMessage, RequestListener } from 'node:http';

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}

/** Minimal documented Messages wire format, including the stream requested by the real Claude CLI. */
export function claudeModel(
  reply: (
    messages: string,
    request: { model?: string; output_config?: { effort?: string } },
  ) => string,
): RequestListener {
  return async (req, res) => {
    if (req.url?.includes('count_tokens')) {
      res.setHeader('content-type', 'application/json');
      res.end('{"input_tokens":10}');
      return;
    }
    if (!req.url?.includes('/v1/messages')) {
      res.writeHead(404).end();
      return;
    }
    const input = JSON.parse(await body(req));
    const text = reply(JSON.stringify(input.messages), input);
    const usage = { input_tokens: 10, output_tokens: 6 };
    const msg = {
      id: 'msg_' + randomUUID(),
      type: 'message',
      role: 'assistant',
      model: input.model,
      content: [],
      usage,
    };
    if (!input.stream) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          ...msg,
          content: [{ type: 'text', text }],
          stop_reason: 'end_turn',
          stop_sequence: null,
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events = [
      { type: 'message_start', message: { ...msg, stop_reason: null, stop_sequence: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
      { type: 'message_stop' },
    ];
    for (const event of events)
      res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  };
}

type ToolCall = { name: string; arguments: string };
export function codexModel(reply: (input: string) => string | ToolCall): RequestListener {
  let generation = 0;
  return async (req, res) => {
    if (!req.url?.endsWith('/responses')) {
      res.writeHead(404).end();
      return;
    }
    const result = reply(await body(req));
    generation++;
    const message = {
      id: 'msg_' + generation,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [
        { type: 'output_text', text: typeof result === 'string' ? result : '', annotations: [] },
      ],
    };
    const fn =
      typeof result === 'string'
        ? undefined
        : {
            type: 'function_call',
            id: 'fc_fixture',
            call_id: 'call_fixture',
            ...result,
            status: 'completed',
          };
    const output = fn ?? message;
    const response = {
      id: 'resp_' + generation,
      object: 'response',
      model: 'fixture',
      status: 'completed',
      output: [output],
      created_at: Math.floor(Date.now() / 1000),
      usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
    };
    const events = [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: fn
          ? { ...fn, status: 'in_progress', arguments: '' }
          : { ...message, status: 'in_progress', content: [] },
      },
      ...(fn
        ? [
            {
              type: 'response.function_call_arguments.delta',
              item_id: fn.id,
              output_index: 0,
              delta: fn.arguments,
            },
          ]
        : [
            {
              type: 'response.content_part.added',
              item_id: message.id,
              output_index: 0,
              content_index: 0,
              part: { type: 'output_text', text: '', annotations: [] },
            },
            {
              type: 'response.output_text.delta',
              item_id: message.id,
              output_index: 0,
              content_index: 0,
              delta: result,
            },
          ]),
      { type: 'response.output_item.done', output_index: 0, item: output },
      { type: 'response.completed', response },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    events.forEach((event, sequence_number) =>
      res.write('data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n'),
    );
    res.end();
  };
}
