import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { toMcpInboxItemView } from './delegate-prompt.ts';
import { resolveTrustedMcpCaptain } from './identity.ts';
import type { CaptainService } from './service.ts';
import {
  captainInboxCreateMcpInputSchema,
  createCaptainSelfInboxItemForActor,
} from './service-inbox-create.ts';

export function createCaptainInboxCreateTool(service: CaptainService): PluginAgentToolDefinition {
  return {
    name: 'captain_inbox_create',
    title: 'Create or Update Captain Self-Inbox Card',
    description:
      'Proactively surface a decision, action item, or important deliverable (e.g. morning brief action items, shared doc links, QR/scan reminders) directly into this Captain’s "Needs Me" inbox (sourceKind="captain"). ALWAYS pass a stable dedupeKey for recurring/updatable cards so active open/snoozed items update in place without duplicates (closed cards stay closed and allow a fresh card next cycle). Reserve strictly for items that genuinely need user attention; keep routine progress in Daily Log and close with captain_inbox_resolve(action="dismiss") once handled in chat.',
    access: 'read-write',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['question'],
      properties: {
        question: {
          type: 'string',
          minLength: 1,
          maxLength: 400,
          description:
            'Concise decision title or prompt requiring user action/review (supports Markdown links and https:// URLs).',
        },
        whyNeedsUser: {
          type: 'string',
          minLength: 1,
          maxLength: 600,
          description:
            'Optional concise reason explaining why user attention or a decision is needed.',
        },
        evidence: {
          type: 'array',
          maxItems: 8,
          items: { type: 'string', minLength: 1, maxLength: 600 },
          description:
            'Optional bullet points or links (Markdown [title](https://...) and bare https:// URLs are preserved and rendered clickable).',
        },
        severity: {
          type: 'string',
          enum: ['urgent', 'decision', 'attention'],
          description: 'Card severity level (default: "decision").',
        },
        options: {
          type: 'array',
          maxItems: 6,
          items: {
            oneOf: [
              { type: 'string', minLength: 1, maxLength: 120 },
              {
                type: 'object',
                additionalProperties: false,
                required: ['label'],
                properties: {
                  id: { type: 'string', minLength: 1, maxLength: 64 },
                  label: { type: 'string', minLength: 1, maxLength: 120 },
                  effect: { type: 'string', minLength: 1, maxLength: 200 },
                  recommended: { type: 'boolean' },
                  action: {
                    type: 'string',
                    enum: ['reply', 'dismiss'],
                    description:
                      '"dismiss" silently closes the card with 0 messages to Captain; "reply" (default) sends the choice back to Captain.',
                  },
                },
              },
            ],
          },
          description:
            'Optional quick options; omit if only free-text reply and silent dismiss button are needed.',
        },
        matterId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional associated Matter ID within this Captain’s ACL scope.',
        },
        sessionId: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description:
            'Optional target external session ID (e.g. standalone session or Matter lead within Owner ACL) to enable 1-click "View original session" on the card.',
        },
        sourceMessageId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description:
            'Optional message ID in the Captain conversation to enable 1-click "Locate message" scrolling.',
        },
        sourceTurnId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description:
            'Optional turn ID in the Captain conversation to anchor "Locate message" scrolling.',
        },
        dedupeKey: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description:
            'Recommended stable key per Captain: idempotently updates an active open/snoozed card instead of creating duplicates.',
        },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainInboxCreateMcpInputSchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_inbox_create 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: true,
      });
      const result = await createCaptainSelfInboxItemForActor({
        service,
        captain,
        subject,
        input: parsed.data,
        createdBy: 'captain_mcp',
      });
      return {
        ok: true,
        created: result.created,
        updated: result.updated,
        item: toMcpInboxItemView(result.item),
      };
    },
  };
}
