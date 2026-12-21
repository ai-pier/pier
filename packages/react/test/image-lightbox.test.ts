import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampLightboxIndex,
  formatImageDownloadName,
  imageLightboxCopy,
  imageViewportCopy,
  inferImageMime,
  stepLightboxIndex,
} from '../src/image-lightbox-helpers.ts';

test('inferImageMime prefers explicit mime and falls back to data URL header', () => {
  assert.equal(inferImageMime('blob:http://localhost/1', 'image/PNG; charset=utf-8'), 'image/png');
  assert.equal(inferImageMime('data:image/webp;base64,AAAA'), 'image/webp');
  assert.equal(inferImageMime('data:image/jpeg;base64,/9j/4AAQ'), 'image/jpeg');
  assert.equal(inferImageMime('blob:http://localhost/1'), '');
  assert.equal(inferImageMime(undefined), '');
});

test('clampLightboxIndex and stepLightboxIndex keep gallery navigation within bounds', () => {
  assert.equal(clampLightboxIndex(null, 3), null);
  assert.equal(clampLightboxIndex(0, 0), null);
  assert.equal(clampLightboxIndex(Number.NaN, 3), null);
  assert.equal(clampLightboxIndex(-2, 3), 0);
  assert.equal(clampLightboxIndex(1.9, 3), 1);
  assert.equal(clampLightboxIndex(5, 3), 2);

  assert.equal(stepLightboxIndex(0, -1, 3), 0);
  assert.equal(stepLightboxIndex(0, 1, 3), 1);
  assert.equal(stepLightboxIndex(2, 1, 3), 2);
  assert.equal(stepLightboxIndex(0, 1, 0), 0);
});

test('formatImageDownloadName normalizes image extensions safely', () => {
  assert.equal(formatImageDownloadName('screenshot.png', 'image/jpeg'), 'screenshot.jpg');
  assert.equal(formatImageDownloadName('diagram', 'image/webp'), 'diagram.webp');
  assert.equal(formatImageDownloadName('photo.png', ''), 'photo.png');
  assert.equal(formatImageDownloadName('   ', 'image/png'), 'image.png');
});

test('image lightbox and viewport copy support zh and en locales', () => {
  const zh = imageLightboxCopy('zh');
  const en = imageLightboxCopy('en');
  assert.equal(zh.dialogLabel, '图片预览');
  assert.equal(zh.closeLabel, '关闭');
  assert.equal(zh.prevLabel, '上一张');
  assert.equal(zh.nextLabel, '下一张');
  assert.equal(en.dialogLabel, 'Image preview');
  assert.equal(en.closeLabel, 'Close');
  assert.equal(en.prevLabel, 'Previous');
  assert.equal(en.nextLabel, 'Next');

  assert.equal(imageViewportCopy('zh').downloadLabel, '下载图片');
  assert.equal(imageViewportCopy('en').downloadLabel, 'Download image');
});
