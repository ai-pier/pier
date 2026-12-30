import assert from 'node:assert/strict';
import type { Page, Locator } from 'playwright';
import type { PierClient } from '../../packages/sdk/src/index.ts';
import type { Message } from '../../packages/core/src/index.ts';
import { checkSyncCard } from './sync-card.ts';

export async function verifyRemoteSubmission({
  hubPage,
  transcript,
  client,
  sessionId,
  photo,
  delayedInput,
  delayedTurnId,
  imageKey,
  getRequestId,
  publishHistory,
  remoteMessages,
  releaseThumbnail,
}: {
  hubPage: Page;
  transcript: Locator;
  client: PierClient;
  sessionId: string;
  photo: { name: string; mimeType: string; buffer: Buffer };
  delayedInput: string;
  delayedTurnId: string;
  imageKey: string;
  getRequestId: () => string | undefined;
  publishHistory: () => void;
  remoteMessages: Message[];
  releaseThumbnail: () => void;
}) {
  // A legacy node may acknowledge before the native input has been written; idle sends
  // wait SYNC_UNLINKED_GRACE_MS (15s) before collapsing into unlinked-copies.
  const copies = transcript.getByTestId('unlinked-copies');
  await copies.getByText('2 条已发消息暂存本地').waitFor({ timeout: 20_000 });
  const originalViewport = hubPage.viewportSize()!;
  for (const theme of ['light', 'dark']) {
    const current = await hubPage.locator('html').getAttribute('data-theme');
    if (current !== theme)
      await hubPage
        .getByRole('button', { name: `切换到${theme === 'light' ? '浅色' : '深色'}模式` })
        .click();
    await hubPage.locator(`html[data-theme="${theme}"]`).waitFor();
    for (const width of [360, 390, 1440]) {
      await hubPage.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      await checkSyncCard(hubPage, copies, 'sent-copies', async () => {
        await copies.getByRole('button', { name: '清除暂存' }).first().waitFor();
      });
    }
  }
  await hubPage.getByRole('button', { name: '切换到浅色模式' }).click();
  await hubPage.setViewportSize(originalViewport);
  await copies.getByRole('button', { name: /暂存本地/ }).click();
  await copies.locator('.flow-sync-copy p').nth(1).waitFor();
  assert.deepEqual(
    await copies
      .locator('.flow-sync-copy p')
      .allTextContents()
      .then((texts) => texts.sort()),
    ['held remote', 'hello remote'],
  );
  await copies.getByRole('button', { name: '清除暂存' }).first().click();
  await copies.getByText('1 条已发消息暂存本地').waitFor();
  await copies.getByRole('button', { name: /暂存本地/ }).click();
  const acknowledgedSend = hubPage.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/messages'),
  );
  const preview = transcript.getByTestId('submission-preview');
  await hubPage.getByTestId('reply-input').fill(delayedInput);
  await hubPage.getByLabel('选择图片或文件').setInputFiles(photo);
  const draftPhoto = hubPage.locator('.composer').getByAltText(photo.name, { exact: true });
  await draftPhoto.waitFor();
  await draftPhoto.evaluate((image: HTMLImageElement) => image.decode());
  const localSrc = await draftPhoto.getAttribute('src');
  assert.ok(localSrc?.startsWith('data:image/png;'));
  await hubPage.evaluate((filename) => {
    const probe = { frames: 0, blank: 0, stopped: false };
    Object.assign(window, { thumbnailHandoff: probe });
    function sample() {
      if (probe.stopped) return;
      probe.frames++;
      if (
        ![...document.images].some(
          (image) =>
            image.alt === filename &&
            image.complete &&
            image.naturalWidth > 0 &&
            image.getClientRects().length,
        )
      )
        probe.blank++;
      requestAnimationFrame(sample);
    }
    document
      .querySelector('[data-testid="send"]')
      ?.addEventListener('click', () => requestAnimationFrame(sample), {
        capture: true,
        once: true,
      });
  }, photo.name);
  await hubPage.getByTestId('send').click();
  assert.equal((await (await acknowledgedSend).json()).turnId, delayedTurnId);
  await preview.getByText('已发送，暂未同步到对话记录').waitFor();
  assert.equal(await transcript.getByText(delayedInput, { exact: true }).count(), 1);
  assert.equal(await preview.getByAltText(photo.name).getAttribute('src'), localSrc);
  assert.ok(
    !(await client.read(sessionId)).messages.some((message) => message.turnId === delayedTurnId),
  );
  // A cold cache had not seen this turn. Its opening input predates the implicit steer.
  remoteMessages.push(
    {
      id: 'earlier',
      sourceMessageId: 'unrelated',
      role: 'user',
      turnId: delayedTurnId,
      text: 'earlier prompt',
    },
    {
      id: 'earlier-image',
      sourceMessageId: 'unrelated',
      role: 'user',
      turnId: delayedTurnId,
      text: 'old.png',
      presentation: { kind: 'attachment', imageSource: 'input', name: 'old.png' },
    },
  );
  publishHistory();
  const earlier = transcript.locator('[data-message-id="earlier"]');
  await earlier.waitFor();
  assert.equal(await earlier.locator('img[data-image-source="local"]').count(), 0);
  assert.equal(await preview.count(), 1);
  assert.equal(await preview.getByAltText(photo.name).getAttribute('src'), localSrc);
  const delayedRequestId = getRequestId();
  assert.ok(delayedRequestId);
  assert.notEqual(delayedRequestId, 'unrelated');
  const thumbnailRequest = hubPage.waitForRequest((r) => r.url().includes('/images/' + imageKey));
  remoteMessages.push(
    {
      id: 'native-input',
      sourceMessageId: delayedRequestId,
      role: 'user',
      turnId: delayedTurnId,
      text: delayedInput,
    },
    {
      id: 'native-input-photo',
      sourceMessageId: delayedRequestId,
      role: 'user',
      turnId: delayedTurnId,
      text: photo.name,
      presentation: { kind: 'attachment', imageKey, imageSource: 'input', name: photo.name },
    },
  );
  publishHistory();
  await preview.waitFor({ state: 'detached' });
  const prompt = transcript.locator('[data-message-id="native-input"]');
  const thumbnail = prompt.getByTestId('turn-images').getByAltText(photo.name);
  await thumbnailRequest;
  await thumbnail.waitFor();
  assert.equal(await thumbnail.getAttribute('data-image-source'), 'local');
  assert.equal(await thumbnail.getAttribute('src'), localSrc);
  releaseThumbnail();
  await prompt.locator('img[data-image-source="native"]').waitFor();
  assert.equal(
    await thumbnail.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
    true,
  );
  const sampled = await hubPage.evaluate(() => {
    const probe = (
      window as Window & {
        thumbnailHandoff?: { frames: number; blank: number; stopped: boolean };
      }
    ).thumbnailHandoff;
    if (!probe) throw new Error('Thumbnail handoff probe was not installed');
    probe.stopped = true;
    return probe;
  });
  assert.ok(sampled.frames > 0);
  assert.equal(sampled.blank, 0);
  assert.equal(await transcript.getByText(delayedInput, { exact: true }).count(), 1);
}
