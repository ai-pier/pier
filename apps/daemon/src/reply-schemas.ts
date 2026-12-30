import {
  agentIdPattern,
  disallowedToolNamePattern,
  disallowedToolsLimits,
  pierMcpAccessModes,
  serviceTierIdPattern,
} from '@ai-pier/core/mcp-contracts';
import { z } from 'zod';

export const disallowedToolsSchema = z
  .array(z.string().regex(disallowedToolNamePattern))
  .max(disallowedToolsLimits.maxItems)
  .transform((items) => {
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const item of items) {
      if (!seen.has(item)) {
        seen.add(item);
        deduped.push(item);
      }
    }
    return deduped.length > 0 ? deduped : undefined;
  });

export const settingsSchema = z
  .object({
    model: z.string().min(1).max(128).optional(),
    effort: z.string().min(1).max(32).optional(),
    serviceTier: z.string().regex(serviceTierIdPattern).optional(),
    permissionMode: z.string().min(1).max(64).optional(),
    provider: z.string().min(1).max(64).optional(),
    disallowedTools: disallowedToolsSchema.optional(),
  })
  .strict();

export const imagesSchema = z
  .array(
    z
      .object({
        mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
        data: z.string().max(6_000_000),
      })
      .strict(),
  )
  .max(4)
  .optional();

export const collaborativeCreationSchema = z.strictObject({
  agent: z.string().regex(agentIdPattern),
  cwd: z.string().min(1).max(4096),
  text: z
    .string()
    .max(64_000)
    .refine((text) => text.trim().length > 0),
  requestId: z.uuid(),
  title: z
    .string()
    .max(2000)
    .optional()
    .describe('可选短标题，最多 160 个字符；省略或留空时使用运行时生成的原始标题。'),
  pierMcp: z.enum(pierMcpAccessModes).optional(),
  settings: settingsSchema.optional(),
  sourceSessionId: z.string().min(1).max(200).optional(),
  lineageKind: z.enum(['fork', 'switch-runtime']).optional(),
});

export type CollaborativeCreation = z.infer<typeof collaborativeCreationSchema>;
