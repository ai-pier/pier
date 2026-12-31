import sharp from 'sharp';
import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';

import { rasterType } from './raster.ts';
import { BoundedImageThumbCache } from './input-delivery/image-thumb-cache.ts';

export function sessionImageRoutes(api: FastifyInstance, service: PierService) {
  const thumbCache = new BoundedImageThumbCache();
  api.get<{ Params: { id: string; key: string }; Querystring: { size?: 'thumb' | 'full' } }>(
    '/sessions/:id/images/:key',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id', 'key'],
          properties: {
            id: { type: 'string', maxLength: 200 },
            key: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { size: { enum: ['thumb', 'full'] } },
        },
      },
    },
    async (req, reply) => {
      const bytes = Buffer.from(await service.readImage(req.params.id, req.params.key));
      if (bytes.length > 24 * 1024 * 1024)
        throw new PierError('image_too_large', '该原图超过预览大小限制。', 413);
      if (!rasterType(bytes))
        throw new PierError('image_format', '此原图不是受支持的栅格图像。', 415);
      const side = req.query.size === 'full' ? 4096 : 320;
      let result: Buffer;
      try {
        result = await thumbCache.getOrRender(bytes, side, (source) =>
          sharp(source, {
            limitInputPixels: 40_000_000,
            failOn: 'warning',
            animated: false,
          })
            .rotate()
            .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: side === 320 ? 78 : 90 })
            .toBuffer(),
        );
      } catch {
        throw new PierError('image_format', '原图损坏或超出可解码的像素范围。', 415);
      }
      return reply.type('image/webp').header('Content-Disposition', 'inline').send(result);
    },
  );
}
