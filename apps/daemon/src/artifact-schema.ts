import {
  artifactLimits,
  imageMimeByExt,
  isStrictAncestorArtifactPath,
  isValidArtifactEntryName,
  isValidArtifactSchemaPath,
} from '@ai-pier/core';
import { z } from 'zod';

const maxImageBase64Length = Math.ceil(artifactLimits.imageBytes / 3) * 4;
const maxPdfBase64Length = Math.ceil(artifactLimits.pdfBytes / 3) * 4;
const allowedImageMimeTypes = new Set(Object.values(imageMimeByExt));

// Canonical RFC 4648 Base64 (no whitespace, valid padding & zeroed trailing pad bits).
const canonicalBase64Pattern =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/;

function exactBase64ByteLength(encoded: string): number | undefined {
  if (!encoded || encoded.length % 4 !== 0 || !canonicalBase64Pattern.test(encoded)) {
    return undefined;
  }
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  return (encoded.length / 4) * 3 - padding;
}

const artifactBaseFields = {
  path: z.string().min(1).max(4096),
  name: z.string().min(1).max(512),
  truncated: z.boolean().optional(),
};

const textArtifactFields = {
  ...artifactBaseFields,
  mimeType: z.string().min(1).max(128),
  language: z.string().min(1).max(64).optional(),
  size: z.number().int().nonnegative().max(artifactLimits.textBytes),
  content: z.string().max(artifactLimits.textBytes),
};

const safeDirectoryPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    isValidArtifactSchemaPath,
    'path must be a non-root, non-sensitive, traversal-free absolute path',
  );

const safeEntryNameSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    isValidArtifactEntryName,
    'name must be a single path segment without slashes or control characters',
  );

const directoryEntrySchema = z
  .object({
    name: safeEntryNameSchema,
    path: safeDirectoryPathSchema,
    kind: z.enum(['directory', 'file']),
    size: z.number().int().nonnegative().optional(),
    updatedAt: z.string().min(1).max(64).optional(),
  })
  .strict();

export const sessionArtifactSchema = z
  .discriminatedUnion('kind', [
    z.object({ ...textArtifactFields, kind: z.literal('text') }).strict(),
    z.object({ ...textArtifactFields, kind: z.literal('markdown') }).strict(),
    z.object({ ...textArtifactFields, kind: z.literal('html') }).strict(),
    z.object({ ...textArtifactFields, kind: z.literal('code') }).strict(),
    z
      .object({
        ...artifactBaseFields,
        kind: z.literal('image'),
        mimeType: z
          .string()
          .refine((value) => allowedImageMimeTypes.has(value), 'unsupported image mimeType'),
        size: z.number().int().nonnegative().max(artifactLimits.imageBytes),
        dataBase64: z.string().min(1).max(maxImageBase64Length),
      })
      .strict(),
    z
      .object({
        ...artifactBaseFields,
        kind: z.literal('pdf'),
        mimeType: z.literal('application/pdf'),
        size: z.number().int().nonnegative().max(artifactLimits.pdfBytes),
        dataBase64: z.string().min(1).max(maxPdfBase64Length),
      })
      .strict(),
    z
      .object({
        path: safeDirectoryPathSchema,
        name: safeEntryNameSchema,
        kind: z.literal('directory'),
        entries: z.array(directoryEntrySchema).max(artifactLimits.directoryEntries),
        totalCount: z.number().int().nonnegative(),
        truncated: z.boolean(),
        parentPath: safeDirectoryPathSchema.optional(),
      })
      .strict(),
  ])
  .superRefine((value, ctx) => {
    if (value.kind === 'directory') {
      if (
        value.parentPath !== undefined &&
        !isStrictAncestorArtifactPath(value.parentPath, value.path)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['parentPath'],
          message: 'parentPath must be a strict ancestor directory of path',
        });
      }
      if (value.totalCount < value.entries.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['totalCount'],
          message: `totalCount (${value.totalCount}) cannot be smaller than entries.length (${value.entries.length})`,
        });
      }
      if (value.truncated !== value.totalCount > value.entries.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['truncated'],
          message: 'truncated must match whether totalCount exceeds entries.length',
        });
      }
      return;
    }

    if (value.kind === 'image' || value.kind === 'pdf') {
      const limit = value.kind === 'pdf' ? artifactLimits.pdfBytes : artifactLimits.imageBytes;
      const decodedBytes = exactBase64ByteLength(value.dataBase64);
      if (decodedBytes === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['dataBase64'],
          message: 'dataBase64 must be valid canonical Base64',
        });
        return;
      }
      if (decodedBytes > limit) {
        ctx.addIssue({
          code: 'custom',
          path: ['dataBase64'],
          message: `decoded binary exceeds ${limit} bytes`,
        });
      }
      if (value.size !== decodedBytes) {
        ctx.addIssue({
          code: 'custom',
          path: ['size'],
          message: `size (${value.size}) does not match decoded byte length (${decodedBytes})`,
        });
      }
      return;
    }

    const utf8Bytes = Buffer.byteLength(value.content, 'utf8');
    if (utf8Bytes > artifactLimits.textBytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: `UTF-8 content exceeds ${artifactLimits.textBytes} bytes`,
      });
    }
    if (value.size !== utf8Bytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['size'],
        message: `size (${value.size}) does not match UTF-8 content byte length (${utf8Bytes})`,
      });
    }
  });
