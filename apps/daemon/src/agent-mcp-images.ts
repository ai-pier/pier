import { open, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { PierError, replyImageLimits, type ReplyImage } from '@ai-pier/core/mcp-contracts';
import { rasterType } from './raster.ts';

function supportedReplyMediaType(
  mediaType: ReturnType<typeof rasterType>,
): mediaType is ReplyImage['mediaType'] {
  return (
    mediaType === 'image/png' ||
    mediaType === 'image/jpeg' ||
    mediaType === 'image/webp' ||
    mediaType === 'image/gif'
  );
}

async function readLocalImageFile(filePath: string): Promise<{ image: ReplyImage; bytes: number }> {
  if (!isAbsolute(filePath)) {
    throw new PierError('invalid_request', '图片路径必须是绝对路径。', 400);
  }
  let preInfo;
  try {
    preInfo = await stat(filePath);
  } catch {
    throw new PierError('invalid_image', '图片文件不存在或不可访问。', 400);
  }
  if (!preInfo.isFile()) {
    throw new PierError('invalid_image', '图片路径必须指向普通文件。', 400);
  }
  if (preInfo.size === 0) {
    throw new PierError('invalid_image', '图片文件为空。', 400);
  }
  if (preInfo.size > replyImageLimits.bytesPerImage) {
    throw new PierError('image_too_large', '图片超过大小限制。', 413);
  }
  const handle = await open(filePath, 'r');
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new PierError('invalid_image', '图片路径必须指向普通文件。', 400);
    }
    if (info.size > replyImageLimits.bytesPerImage) {
      throw new PierError('image_too_large', '图片超过大小限制。', 413);
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (!bytes.length) {
    throw new PierError('invalid_image', '图片文件为空。', 400);
  }
  if (bytes.length > replyImageLimits.bytesPerImage) {
    throw new PierError('image_too_large', '图片超过大小限制。', 413);
  }
  const mediaType = rasterType(bytes);
  if (!supportedReplyMediaType(mediaType)) {
    throw new PierError('invalid_image', '仅支持 PNG、JPEG、WebP 或 GIF 图片文件。', 400);
  }
  return {
    image: { mediaType, data: bytes.toString('base64') },
    bytes: bytes.length,
  };
}

export async function loadSessionSendImages(
  imagePaths?: readonly string[],
  inlineImages?: readonly ReplyImage[],
): Promise<ReplyImage[] | undefined> {
  const pathCount = imagePaths?.length ?? 0;
  const inlineCount = inlineImages?.length ?? 0;
  if (!pathCount && !inlineCount) return undefined;
  if (pathCount + inlineCount > replyImageLimits.count) {
    throw new PierError('invalid_request', `单次最多附带 ${replyImageLimits.count} 张图片。`, 400);
  }
  const resolved: ReplyImage[] = [];
  let totalBytes = 0;
  for (const filePath of imagePaths ?? []) {
    const { image, bytes } = await readLocalImageFile(filePath);
    totalBytes += bytes;
    if (totalBytes > replyImageLimits.totalBytes) {
      throw new PierError('image_too_large', '图片总大小超过限制。', 413);
    }
    resolved.push(image);
  }
  for (const image of inlineImages ?? []) {
    const approxBytes = Math.ceil((image.data.length * 3) / 4);
    if (approxBytes > replyImageLimits.bytesPerImage + 4) {
      throw new PierError('image_too_large', '图片超过大小限制。', 413);
    }
    totalBytes += approxBytes;
    if (totalBytes > replyImageLimits.totalBytes + 16) {
      throw new PierError('image_too_large', '图片总大小超过限制。', 413);
    }
    resolved.push(image);
  }
  return resolved;
}
