import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { rasterType } from './raster.ts';
import { PierError, replyImageLimits, type ReplyImage } from '@ai-pier/core';
export const replyImageSchema = {
  type: 'array',
  maxItems: replyImageLimits.count,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['mediaType', 'data'],
    properties: {
      mediaType: { enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
      data: {
        type: 'string',
        minLength: 4,
        maxLength: Math.ceil(replyImageLimits.bytesPerImage / 3) * 4,
      },
    },
  },
};
export async function validateReplyImages(images: readonly ReplyImage[]) {
  let total = 0;
  const fingerprints: { mediaType: string; sha256: string }[] = [];
  for (const image of images) {
    if (
      !image.data.length ||
      image.data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
    )
      throw new PierError('invalid_image', '图片编码无效。', 400);
    const bytes = Buffer.from(image.data, 'base64');
    total += bytes.length;
    if (bytes.length > replyImageLimits.bytesPerImage || total > replyImageLimits.totalBytes)
      throw new PierError('image_too_large', '图片超过大小限制。', 413);
    try {
      if (rasterType(bytes) !== image.mediaType) throw Error('format');
      const source = sharp(bytes, {
        limitInputPixels: 25_000_000,
        failOn: 'warning',
        animated: false,
      });
      const meta = await source.metadata();
      if (image.mediaType !== 'image/' + meta.format) throw Error('format');
      // Force pixel decoding. A PNG signature/readable metadata alone does not establish a real image.
      await source.resize({ width: 1, height: 1, fit: 'inside' }).raw().toBuffer();
    } catch {
      throw new PierError('invalid_image', '图片内容与格式不符、已损坏或超过像素限制。', 400);
    }
    fingerprints.push({
      mediaType: image.mediaType,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
  return fingerprints;
}
