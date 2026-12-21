import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { rasterType } from './raster.ts';
import { PierError, replyImageLimits, type ReplyImage } from '@ai-pier/core';

export const replyImageMaxDimension = 2000;

const sharpInputOptions = {
  limitInputPixels: 25_000_000,
  failOn: 'warning',
  animated: false,
} as const;

export interface ReplyImageFingerprint {
  mediaType: ReplyImage['mediaType'];
  sha256: string;
}

export interface PreparedReplyImages {
  fingerprints: ReplyImageFingerprint[];
  images: ReplyImage[];
}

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

type EncodedReplyImage = {
  mediaType: ReplyImage['mediaType'];
  bytes: Buffer;
};

async function encodeResizedReplyImage(
  bytes: Buffer,
  mediaType: ReplyImage['mediaType'],
  maxBytes: number,
): Promise<EncodedReplyImage> {
  const resize = () =>
    sharp(bytes, sharpInputOptions).rotate().resize({
      width: replyImageMaxDimension,
      height: replyImageMaxDimension,
      fit: 'inside',
      withoutEnlargement: true,
    });

  const candidates: Array<() => Promise<EncodedReplyImage>> =
    mediaType === 'image/png'
      ? [
          async () => ({
            mediaType: 'image/png',
            bytes: await resize().png({ compressionLevel: 9 }).toBuffer(),
          }),
          async () => ({
            mediaType: 'image/png',
            bytes: await resize().png({ compressionLevel: 9, palette: true }).toBuffer(),
          }),
          async () => ({
            mediaType: 'image/jpeg',
            bytes: await resize()
              .flatten({ background: { r: 255, g: 255, b: 255 } })
              .jpeg({ quality: 85 })
              .toBuffer(),
          }),
        ]
      : mediaType === 'image/jpeg'
        ? [
            async () => ({
              mediaType: 'image/jpeg',
              bytes: await resize().jpeg({ quality: 90 }).toBuffer(),
            }),
            async () => ({
              mediaType: 'image/jpeg',
              bytes: await resize().jpeg({ quality: 80 }).toBuffer(),
            }),
            async () => ({
              mediaType: 'image/jpeg',
              bytes: await resize().jpeg({ quality: 70 }).toBuffer(),
            }),
          ]
        : mediaType === 'image/webp'
          ? [
              async () => ({
                mediaType: 'image/webp',
                bytes: await resize().webp({ quality: 90 }).toBuffer(),
              }),
              async () => ({
                mediaType: 'image/webp',
                bytes: await resize().webp({ quality: 80 }).toBuffer(),
              }),
              async () => ({
                mediaType: 'image/webp',
                bytes: await resize().webp({ quality: 70 }).toBuffer(),
              }),
            ]
          : [
              async () => ({
                mediaType: 'image/gif',
                bytes: await resize().gif().toBuffer(),
              }),
              async () => ({
                mediaType: 'image/png',
                bytes: await resize().png({ compressionLevel: 9 }).toBuffer(),
              }),
              async () => ({
                mediaType: 'image/jpeg',
                bytes: await resize()
                  .flatten({ background: { r: 255, g: 255, b: 255 } })
                  .jpeg({ quality: 85 })
                  .toBuffer(),
              }),
            ];

  for (const encode of candidates) {
    const encoded = await encode();
    if (encoded.bytes.length <= maxBytes) return encoded;
  }
  throw new PierError('image_too_large', '图片超过大小限制。', 413);
}

export async function prepareReplyImages(
  images: readonly ReplyImage[],
): Promise<PreparedReplyImages> {
  let rawTotal = 0;
  let normalizedTotal = 0;
  const fingerprints: ReplyImageFingerprint[] = [];
  const normalizedImages: ReplyImage[] = [];

  for (const image of images) {
    if (
      !image.data.length ||
      image.data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
    )
      throw new PierError('invalid_image', '图片编码无效。', 400);
    const bytes = Buffer.from(image.data, 'base64');
    rawTotal += bytes.length;
    if (bytes.length > replyImageLimits.bytesPerImage || rawTotal > replyImageLimits.totalBytes)
      throw new PierError('image_too_large', '图片超过大小限制。', 413);

    let normalizedImage: ReplyImage = image;
    let normalizedBytesLength = bytes.length;
    try {
      if (rasterType(bytes) !== image.mediaType) throw Error('format');
      const source = sharp(bytes, sharpInputOptions);
      const meta = await source.metadata();
      if (image.mediaType !== 'image/' + meta.format) throw Error('format');
      if (!meta.width || !meta.height) throw Error('dimensions');

      const swapsAxes = (meta.orientation ?? 1) >= 5;
      const displayWidth = swapsAxes ? meta.height : meta.width;
      const displayHeight = swapsAxes ? meta.width : meta.height;
      const isAnimated = (meta.pages ?? 1) > 1;
      const needsResize =
        !isAnimated &&
        (displayWidth > replyImageMaxDimension || displayHeight > replyImageMaxDimension);

      if (needsResize) {
        const remainingBudget = replyImageLimits.totalBytes - normalizedTotal;
        const maxBytes = Math.min(replyImageLimits.bytesPerImage, remainingBudget);
        if (maxBytes <= 0) throw new PierError('image_too_large', '图片超过大小限制。', 413);
        const encoded = await encodeResizedReplyImage(bytes, image.mediaType, maxBytes);
        normalizedImage = {
          mediaType: encoded.mediaType,
          data: encoded.bytes.toString('base64'),
        };
        normalizedBytesLength = encoded.bytes.length;
      } else {
        // Force pixel decoding. A PNG signature/readable metadata alone does not establish a real image.
        await source.resize({ width: 1, height: 1, fit: 'inside' }).raw().toBuffer();
      }
    } catch (error) {
      if (error instanceof PierError) throw error;
      throw new PierError('invalid_image', '图片内容与格式不符、已损坏或超过像素限制。', 400);
    }

    normalizedTotal += normalizedBytesLength;
    if (
      normalizedBytesLength > replyImageLimits.bytesPerImage ||
      normalizedTotal > replyImageLimits.totalBytes
    )
      throw new PierError('image_too_large', '图片超过大小限制。', 413);

    fingerprints.push({
      mediaType: image.mediaType,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    normalizedImages.push(normalizedImage);
  }

  return { fingerprints, images: normalizedImages };
}

export async function validateReplyImages(images: readonly ReplyImage[]) {
  return (await prepareReplyImages(images)).fingerprints;
}
