import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { editorValue, waitForEditorValue } from './fixtures/editor.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type NativeChange,
  type NativeSession,
  type PendingQuestion,
  type QuestionResponse,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

test(
  'Web answers native questions independently of chat and interrupt',
  { timeout: 35_000 },
  async () => {
    const session: NativeSession = {
      nativeId: 'native',
      cwd: '/tmp/pier-questions',
      title: '假期计划',
      updatedAt: new Date().toISOString(),
      activity: { state: 'running' },
    };
    const asyncRequest: PendingQuestion = {
      key: 'async',
      turnId: 'turn1',
      blocking: false,
      skip: 'local',
      questions: [
        {
          id: 'where',
          title: '去哪儿？',
          options: [
            { label: '在家', value: 'home' },
            { label: '去海边', value: 'sea', description: '可以游泳' },
          ],
          allowCustom: true,
        },
        { id: 'when', title: '什么时候？', allowCustom: true },
      ],
    };
    const blockingRequest: PendingQuestion = {
      key: 'blocking',
      turnId: 'turn1',
      blocking: true,
      skip: 'decline',
      questions: [
        { ...asyncRequest.questions[0], multiple: true, allowCustom: false, required: false },
      ],
    };
    let publish!: (change: NativeChange) => void;
    let pending: PendingQuestion[] = [];
    let canQueue = true;
    const answers: QuestionResponse[] = [];
    let interrupts = 0;
    const sends: string[] = [];
    const queued: { id: string; text: string; clientMessageId: string }[] = [];
    function update(...questions: PendingQuestion[]) {
      pending = questions;
      session.activity = { state: pending.some((q) => q.blocking) ? 'waiting-input' : 'running' };
      publish({ nativeId: session.nativeId, scope: 'session' });
    }
    const adapter: Adapter = {
      agent: 'codex',
      supportsTurnDelivery: true,
      async observe(listener) {
        publish = listener;
        return () => {};
      },
      async list() {
        return [session];
      },
      async lookup() {
        return session;
      },
      async read() {
        return {
          session,
          access: pending.some((q) => q.blocking)
            ? { mode: 'read-only', reason: '正在等待答复' }
            : { mode: 'reply' },
          messages: [{ id: 'list', role: 'assistant', text: '去哪儿？\n\n- 在家\n- 去海边' }],
          interruptibleTurnId: 'turn1',
          steerableTurnId: 'turn1',
          queueableTurnId: canQueue ? 'turn1' : undefined,
          queuedMessages: queued,
          pendingQuestions: pending,
        };
      },
      async send(_id, text, _images, _settings, context) {
        assert.ok(context?.delivery);
        assert.equal(context.delivery.turnId, 'turn1');
        if (context.delivery.mode === 'queue') {
          queued.push({ id: context.requestId, text, clientMessageId: context.requestId });
          return {
            nativeId: session.nativeId,
            queuedId: context.requestId,
            clientMessageId: context.requestId,
          };
        }
        assert.equal(context.delivery.mode, 'steer');
        sends.push(text);
        return { nativeId: session.nativeId };
      },
      async interrupt() {
        interrupts++;
      },
      async answerQuestion(id, response) {
        assert.equal(id, session.nativeId);
        answers.push(response);
        if (response.key === 'uncertain') throw new PierError('delivery_unknown', '结果未知', 502);
        pending = pending.filter((request) => request.key !== response.key);
        if (response.key === 'stale') throw new PierError('question_stale', '其他设备已回答', 409);
      },
    };
    const state = await mkdtemp(join(tmpdir(), 'pier-questions-'));
    const journal = new SendJournal(state);
    const server = buildServer({
      journal,
      service: new PierService([{ adapter, source: 'questions' }], () => true),
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let browser;
    try {
      const address = await server.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      // Drive browser recognition events without recording audio or contacting a speech service.
      await page.addInitScript(() => {
        // A silent, controllable microphone exercises the real Web Audio analyser.
        navigator.mediaDevices.getUserMedia = async () => {
          const audio = new AudioContext();
          const mic = audio.createMediaStreamDestination();
          const tone = audio.createOscillator();
          const gain = audio.createGain();
          gain.gain.value = 0;
          tone.connect(gain).connect(mic);
          tone.start();
          Object.assign(window, { gain, audio, track: mic.stream.getAudioTracks()[0] });
          return mic.stream;
        };
        class Speech {
          onend!: () => void;
          start(track?: MediaStreamTrack) {
            Reflect.set(window, 'starts', (Reflect.get(window, 'starts') ?? 0) + 1);
            Reflect.set(window, 'speech', this);
            Reflect.set(window, 'recognitionTrack', track);
          }
          stop() {
            this.onend();
          }
          abort() {
            Reflect.set(window, 'aborted', true);
          }
        }
        Object.assign(window, { SpeechRecognition: undefined, webkitSpeechRecognition: Speech });
      });
      const dictate = (...words: string[]) =>
        page.evaluate((words) => {
          const speech = Reflect.get(window, 'speech');
          speech.onresult({
            results: words.map((transcript, index) => ({
              0: { transcript },
              isFinal: index < words.length - 1,
            })),
          });
        }, words);
      const released = async () => {
        assert.equal(await page.evaluate(() => Reflect.get(window, 'track').readyState), 'ended');
        await page.evaluate(() => Reflect.get(window, 'audio').close());
      };
      const resume = async (silent: boolean) => {
        const starts = await page.evaluate((silent) => {
          const count = Reflect.get(window, 'starts');
          const speech = Reflect.get(window, 'speech');
          if (silent) speech.onerror({ error: 'no-speech' });
          speech.onend();
          return count;
        }, silent);
        await page.waitForFunction((n) => Reflect.get(window, 'starts') > n, starts);
        assert.equal(await page.evaluate(() => Reflect.get(window, 'track').readyState), 'live');
      };
      await page.goto(address + '/?open=1#invite=' + journal.issueAccessLink());
      await page.getByTestId('session-row').first().click();
      const draft = page.getByTestId('reply-input');
      const card = page.getByTestId('question-card');
      const send = card.getByRole('button', { name: '发送' });
      const skip = card.getByRole('button', { name: '跳过' });
      const mic = page.getByRole('button', { name: '语音输入', exact: true });
      const stop = page.getByRole('button', { name: '停止语音输入' });
      const submit = page.getByTestId('send');
      const settings = page.getByRole('button', { name: '设置', exact: true });
      const preferences = page.getByRole('main', { name: '设置' });
      const delivery = preferences.getByRole('radiogroup', { name: '后续消息处理方式' });
      const steer = delivery.getByRole('radio', { name: /引导/ });
      const queue = delivery.getByRole('radio', { name: /排队/ });
      // At 390px the detail layer hides the tab bar; reach Settings through
      // the synthesized list root and the More page.
      const openMobileSettings = async () => {
        await page.locator('.thread-head .back').click();
        await page.getByTestId('mobile-tab-more').waitFor();
        await page.getByTestId('mobile-tab-more').click();
        await page.getByTestId('mobile-more-page').waitFor();
        await page.getByTestId('mobile-more-page').getByRole('button', { name: '设置' }).click();
        await preferences.waitFor();
      };
      await draft.fill('已有内容');
      assert.equal(await mic.count(), 0);
      assert.equal(await submit.getAttribute('aria-label'), '直接插入');
      assert.equal(
        await page.getByTestId('composer-delivery-direct').getAttribute('aria-pressed'),
        'true',
      );
      assert.equal(
        await page.getByTestId('composer-delivery-queue').getAttribute('aria-pressed'),
        'false',
      );
      await draft.fill('');
      await draft.press('Enter');
      assert.equal(await stop.count(), 0);
      const buttonBox = await mic.boundingBox();
      await mic.click();
      assert.equal(await page.getByText(/正在听写|取消听写|正在启动麦克风/).count(), 0);
      const wave = page.locator('.dictation-wave path');
      await wave.waitFor();
      assert.deepEqual(await stop.boundingBox(), buttonBox);
      assert.ok(
        await page.evaluate(
          () => Reflect.get(window, 'track') === Reflect.get(window, 'recognitionTrack'),
        ),
      );
      assert.ok(await page.evaluate(() => Reflect.get(window, 'speech').interimResults));
      assert.equal(await page.evaluate(() => Reflect.get(window, 'speech').lang), 'zh-CN');
      assert.ok(await wave.evaluate((node) => node.getBoundingClientRect().height < 4));
      await page.evaluate(() => (Reflect.get(window, 'gain').gain.value = 0.25));
      await page.waitForFunction(
        () => document.querySelector('.dictation-wave path')!.getBoundingClientRect().height > 8,
      );
      await dictate('海');
      await waitForEditorValue(page, '#reply', '海');
      await dictate('海边', '散步');
      await waitForEditorValue(page, '#reply', '海边散步');
      assert.equal(await submit.count(), 0);
      await dictate('长句测试'.repeat(160), '末尾');
      await page.waitForFunction(() => {
        const input = document.querySelector<HTMLElement>('#reply');
        if (!input) return false;
        const scroller =
          input instanceof HTMLTextAreaElement ? input : input.closest<HTMLElement>('.cm-scroller');
        if (!scroller) return false;
        const text = input instanceof HTMLTextAreaElement ? input.value : (input.textContent ?? '');
        return (
          text.endsWith('末尾') &&
          scroller.scrollTop > 0 &&
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2
        );
      });
      await page.keyboard.press('Escape');
      await released();
      assert.equal(await wave.count(), 0);
      assert.equal(await editorValue(draft), '');
      assert.equal(await page.evaluate(() => Reflect.get(window, 'aborted')), true);
      await dictate('迟到的识别结果');
      assert.equal(await editorValue(draft), '');
      await mic.click();
      await wave.waitFor();
      await page.evaluate(() => Reflect.get(window, 'speech').onerror({ error: 'not-allowed' }));
      await page.getByText(/麦克风权限/).waitFor();
      await released();
      assert.equal(await editorValue(draft), '');
      await mic.click();
      await wave.waitFor();
      await resume(true);
      await dictate('今天天气不错');
      const expectDraft = (text: string) => waitForEditorValue(page, '#reply', text);
      await expectDraft('今天天气不错，');
      await dictate('今天天气不错我们去散步');
      await expectDraft('今天天气不错，我们去散步');
      await resume(false);
      await resume(true);
      await expectDraft('今天天气不错，我们去散步。');
      await dictate('然后吃饭');
      await expectDraft('今天天气不错，我们去散步。然后吃饭，');
      await dictate('然后吃饭？');
      await stop.click();
      await released();
      assert.equal(await editorValue(draft), '今天天气不错，我们去散步。然后吃饭？');
      await draft.fill('');
      await mic.click();
      await wave.waitFor();
      await dictate('普通草稿');
      await stop.click();
      await released();
      assert.equal(await editorValue(draft), '普通草稿');
      assert.equal(await mic.count(), 0);
      assert.ok(await submit.isEnabled());
      assert.deepEqual(sends, []);
      await draft.focus();
      assert.equal(await card.count(), 0, 'Markdown lists are not native questions');

      update(asyncRequest);
      await card.getByText('可以游泳').waitFor();
      assert.equal(await draft.isVisible(), true, 'chat stays available alongside questions');
      assert.ok(await draft.evaluate((el) => el === document.activeElement));
      assert.equal(await card.getByRole('button', { name: '语音输入' }).count(), 0);
      await page.keyboard.press('2');
      assert.equal(await editorValue(draft), '普通草稿2');
      assert.equal(await card.getByRole('button', { name: '下一题' }).isDisabled(), true);
      await draft.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
      assert.equal(await card.isVisible(), true);
      await draft.press('Escape');
      await page.getByRole('button', { name: '展开问题' }).click();
      await page.keyboard.press('2');
      await card.getByRole('button', { name: '下一题' }).click();
      await card.getByRole('textbox').fill('明天');
      assert.equal(await editorValue(draft), '普通草稿2');
      assert.ok(await send.isEnabled());
      assert.equal(await send.textContent(), '');
      await card.getByRole('textbox').dispatchEvent('keydown', { key: 'Enter', isComposing: true });
      await draft.focus();
      await page.keyboard.press('3');
      await draft.press('Enter');
      await page.waitForFunction(() => {
        const input = document.querySelector<HTMLElement>('#reply');
        if (!input) return false;
        if (input instanceof HTMLTextAreaElement) return !input.disabled && !input.value;
        return (
          input.getAttribute('aria-disabled') !== 'true' &&
          input.getAttribute('data-empty') === 'true'
        );
      });
      assert.deepEqual(sends, ['普通草稿23']);
      assert.deepEqual(answers, []);
      assert.equal(await mic.count(), 0, 'no dictation while a question is open');
      await settings.click();
      assert.ok(await steer.isChecked());
      await queue.check();
      await page.goBack();
      await preferences.waitFor({ state: 'hidden' });
      assert.ok(await card.isVisible());
      assert.equal(await card.getByRole('textbox').inputValue(), '明天');
      await draft.fill('保留草稿');
      await send.click();
      await card.waitFor({ state: 'hidden' });
      assert.equal(await editorValue(draft), '保留草稿');
      assert.deepEqual(answers, [
        { key: 'async', action: 'submit', answers: { where: ['sea'], when: ['明天'] } },
      ]);

      update({ ...asyncRequest, key: 'dismiss' });
      await card.waitFor();
      await page.setViewportSize({ width: 390, height: 640 });
      const bounds = await draft.boundingBox();
      assert.ok(bounds && bounds.y + bounds.height <= 640);
      const transcript = await page.getByTestId('transcript').boundingBox();
      assert.ok(transcript && transcript.height > 50);
      await skip.click();
      await card.waitFor({ state: 'hidden' });
      await page.reload();
      await draft.waitFor();
      assert.equal(await card.count(), 0);
      assert.equal(answers.length, 1, 'local skip survives reload and sends nothing');

      update(blockingRequest);
      await card.waitFor();
      await draft.fill('下一轮再开始');
      // Settings is a separate view on mobile; the draft survives via the
      // session-scoped persistence and is restored when the session reopens.
      await openMobileSettings();
      assert.ok(await queue.isChecked(), 'delivery mode survives reload');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.getByRole('button', { name: '返回应用' }).click();
      await page.getByTestId('mobile-more-page').waitFor();
      await page.goBack();
      await page.getByTestId('session-row').first().click();
      await card.waitFor();
      await draft.waitFor();
      assert.equal(await editorValue(draft), '下一轮再开始');
      await submit.click();
      await page.getByTestId('reply-queue').locator('summary').getByText('下一轮再开始').waitFor();
      assert.equal(queued.length, 1);
      assert.equal(await page.getByTestId('transcript').getByText('下一轮再开始').count(), 0);
      assert.equal(await editorValue(draft), '');
      assert.equal(await card.getByText(/选填/).count(), 0);
      assert.equal(await card.getByRole('textbox').count(), 0);
      assert.equal(await mic.count(), 0);
      assert.equal(await send.isDisabled(), true);
      await card.getByText('在家').click();
      await card.getByText('去海边').click();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await send.click();
      await card.waitFor({ state: 'hidden' });
      assert.deepEqual(answers[1], {
        key: 'blocking',
        action: 'submit',
        answers: { where: ['home', 'sea'] },
      });

      await draft.fill('也要排队');
      await draft.press('Enter');
      await page.getByTestId('reply-queue').getByText('已排队 2 条', { exact: false }).waitFor();
      assert.deepEqual(
        queued.map((item) => item.text),
        ['下一轮再开始', '也要排队'],
      );
      canQueue = false;
      update({ ...asyncRequest, key: 'later' }, { ...blockingRequest, key: 'decline' });
      await card.getByText(/另有 1 组待答/).waitFor();
      // Without native queueableTurnId, daemon queue still honors the queue preference
      // while the inline delivery switcher lets the user steer immediately on demand.
      await draft.fill('宿主排队兜底');
      await submit.click();
      await page.getByTestId('reply-queue').getByText('已排队 3 条', { exact: false }).waitFor();
      assert.equal(queued.length, 2);
      assert.deepEqual(sends, ['普通草稿23']);
      await page.getByTestId('composer-delivery-direct').click();
      await draft.fill('仅支持引导');
      await submit.click();
      await page.waitForFunction(() => {
        const input = document.querySelector<HTMLElement>('#reply');
        if (!input) return false;
        if (input instanceof HTMLTextAreaElement) return !input.disabled && !input.value;
        return (
          input.getAttribute('aria-disabled') !== 'true' &&
          input.getAttribute('data-empty') === 'true'
        );
      });
      assert.deepEqual(sends, ['普通草稿23', '仅支持引导']);
      assert.equal(queued.length, 2);
      await page.getByTestId('composer-delivery-queue').click();
      canQueue = true;
      await skip.click();
      await card.getByRole('button', { name: '下一题' }).waitFor();
      await skip.click();
      await card.waitFor({ state: 'hidden' });
      assert.deepEqual(answers[2], { key: 'decline', action: 'skip' });
      update({ ...blockingRequest, key: 'stale' });
      await skip.click();
      await page.getByText(/其他设备已回答/).waitFor();
      await card.waitFor({ state: 'hidden' });

      update({
        ...blockingRequest,
        key: 'optional',
        skip: 'none',
        questions: [
          blockingRequest.questions[0],
          {
            ...asyncRequest.questions[0],
            id: 'location',
            customId: 'location_other',
            required: false,
          },
        ],
      });
      await card.getByRole('button', { name: '下一题' }).click();
      assert.equal(await skip.count(), 0);
      assert.equal(await send.isDisabled(), true);
      await card.getByRole('textbox').fill('sea');
      await send.click();
      await card.waitFor({ state: 'hidden' });
      assert.deepEqual(answers[4], {
        key: 'optional',
        action: 'submit',
        answers: { location_other: ['sea'] },
      });

      update({ ...blockingRequest, key: 'uncertain' });
      await skip.click();
      await card.getByText(/核对原会话/).waitFor();
      await page.reload();
      await card.getByText(/核对原会话/).waitFor();
      assert.equal(await skip.isDisabled(), true);
      await card.getByRole('button', { name: '已核对未送达，重新编辑' }).click();
      assert.equal(await skip.isDisabled(), false);
      assert.equal(answers.length, 6);
      assert.equal(interrupts, 0);
      assert.deepEqual(sends, ['普通草稿23', '仅支持引导']);
      await openMobileSettings();
      assert.ok(await queue.isChecked(), 'a steer-only session keeps the queue preference');
      await page.getByRole('button', { name: '返回应用' }).click();

      await page.goto(address + '/examples/');
      // On the 390px list root the home composer is hidden behind the layer
      // split; New chat opens the compose layer that owns it.
      await page.getByTestId('mobile-new-chat-fab').click();
      const home = page.getByTestId('home-composer');
      await home.waitFor();
      const first = home.getByLabel('首条消息');
      const firstMic = home.getByRole('button', { name: '语音输入' });
      await page.evaluate(() => {
        Reflect.set(window, 'SpeechRecognition', Reflect.get(window, 'webkitSpeechRecognition'));
        Reflect.deleteProperty(window, 'webkitSpeechRecognition');
      });
      await firstMic.click();
      await home.locator('.dictation-wave').waitFor();
      await dictate('新任务');
      await waitForEditorValue(page, '#new-session-prompt', '新任务');
      assert.equal(await first.isEditable(), false);
      assert.equal(await editorValue(first), '新任务');
      await resume(false);
      await home.getByRole('button', { name: '停止语音输入' }).click();
      await released();
      await page.waitForFunction(() => {
        const input = document.querySelector<HTMLElement>('#new-session-prompt');
        if (!input) return false;
        if (input instanceof HTMLTextAreaElement)
          return !input.readOnly && input.value === '新任务';
        return (
          input.getAttribute('aria-readonly') !== 'true' &&
          input.getAttribute('contenteditable') === 'true' &&
          (input.textContent ?? '') === '新任务'
        );
      });
      assert.equal(await editorValue(first), '新任务');
      await page.evaluate(() => Reflect.set(window, 'SpeechRecognition', undefined));
      assert.equal(await firstMic.count(), 0);
      assert.ok(await home.getByRole('button', { name: '创建并发送' }).isVisible());
      await first.fill('');
      await firstMic.click();
      await home.getByText(/不支持语音识别/).waitFor();
      assert.ok(await first.isEditable());
    } finally {
      await browser?.close();
      await server.close();
      await rm(state, { force: true, recursive: true });
    }
  },
);

test(
  'Web renders answered and skipped question cards inline in conversation flow across viewports and themes',
  { timeout: 30_000 },
  async () => {
    const session: NativeSession = {
      nativeId: 'qa-history',
      cwd: '/tmp/pier-qa-history',
      title: '设计风格确认',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };
    const adapter: Adapter = {
      agent: 'agy',
      async list() {
        return [session];
      },
      async lookup() {
        return session;
      },
      async send() {
        return { nativeId: session.nativeId };
      },
      async read() {
        return {
          session,
          access: { mode: 'reply' },
          messages: [
            { id: 'u1', turnId: 't1', role: 'user', text: '帮我定一下头像画风' },
            {
              id: 'a1',
              turnId: 't1',
              role: 'assistant',
              phase: 'commentary',
              text: '我们先定最关键的比例和画风方向：',
            },
            {
              id: 'qa1',
              turnId: 't1',
              role: 'tool',
              text: '你觉得哪一种比例和画风最舒服？',
              presentation: {
                kind: 'questions',
                status: 'answered',
                items: [
                  {
                    question: '你觉得哪一种比例和画风最舒服？',
                    answers: ['(Recommended) 软萌简约 Q 版（2.5 头身）'],
                  },
                ],
              },
            },
            {
              id: 'tool1',
              turnId: 't1',
              role: 'tool',
              text: 'read_file',
              presentation: { kind: 'tool', name: 'read_file', status: 'completed' },
            },
            {
              id: 'a2',
              turnId: 't1',
              role: 'assistant',
              phase: 'commentary',
              text: '很好，第二个点是眼睛和表情：',
            },
            {
              id: 'qa2',
              turnId: 't1',
              role: 'tool',
              text: '哪种眼睛和表情最亲切？',
              presentation: {
                kind: 'questions',
                status: 'answered',
                items: [
                  {
                    question: '哪种眼睛和表情最亲切？',
                    answers: ['1 2 3 我感觉都行，可以都做一版看看效果'],
                    writeIn: true,
                  },
                  {
                    question: '要保留哪些元素？',
                    answers: ['柔和圆眼', '微笑嘴角'],
                  },
                  {
                    question: '补充备注？',
                    answers: [],
                    skipped: true,
                  },
                ],
              },
            },
            {
              id: 'qa3',
              turnId: 't1',
              role: 'tool',
              text: '是否继续？',
              presentation: {
                kind: 'questions',
                status: 'skipped',
                items: [{ question: '是否继续生成第二组？', answers: [], skipped: true }],
              },
            },
            {
              id: 'a3',
              turnId: 't1',
              role: 'assistant',
              phase: 'final_answer',
              text: '方向已确认，开始绘制。',
            },
          ],
          turns: [{ id: 't1', status: 'completed' }],
        };
      },
    };
    const state = await mkdtemp(join(tmpdir(), 'pier-qa-history-'));
    const journal = new SendJournal(state);
    const server = buildServer({
      journal,
      service: new PierService([{ adapter, source: 'qa-history' }], () => true),
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let browser;
    try {
      const address = await server.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      page.setDefaultTimeout(6000);
      await page.goto(address + '/?open=1#invite=' + journal.issueAccessLink());
      await page.getByTestId('session-row').first().click();

      const cards = page.getByTestId('question-answer-card');
      await cards.first().waitFor({ state: 'visible' });
      assert.equal(await cards.count(), 3);

      // Card 1: single answered question
      assert.match((await cards.nth(0).textContent()) ?? '', /1 个问题/);
      assert.match((await cards.nth(0).textContent()) ?? '', /软萌简约 Q 版/);
      assert.equal(await cards.nth(0).getAttribute('data-status'), 'answered');

      // Card 2: multi-question with write-in, multi-select, and partial skip
      const secondText = (await cards.nth(1).textContent()) ?? '';
      assert.match(secondText, /3 个问题/);
      assert.match(secondText, /（自填）/);
      assert.match(secondText, /柔和圆眼/);
      assert.match(secondText, /微笑嘴角/);
      assert.match(secondText, /已跳过/);

      // Card 3: fully skipped question card
      assert.equal(await cards.nth(2).getAttribute('data-status'), 'skipped');
      assert.match((await cards.nth(2).textContent()) ?? '', /已跳过/);

      // Cards stay outside collapsed WorkDisclosure and preserve chronological order with text replies
      const orderedIds = await page
        .locator('[data-pier-transcript] > section > article[data-message-id]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-message-id')));
      assert.deepEqual(orderedIds, ['u1', 'a1', 'qa1', 'a2', 'qa2', 'qa3', 'a3']);
      assert.equal(await page.locator('[data-message-id="tool1"]').count(), 0);

      // Dark theme + narrow mobile viewport stay visible with readable colors and zero horizontal overflow
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await page.setViewportSize({ width: 390, height: 844 });
      const darkStyle = await cards.first().evaluate((el) => {
        const bg = getComputedStyle(el).backgroundColor;
        const question = el.querySelector('.flow-qa-question');
        const fg = question ? getComputedStyle(question).color : '';
        return { bg, fg };
      });
      assert.notEqual(darkStyle.bg, 'rgb(255, 255, 255)');
      assert.notEqual(darkStyle.bg, darkStyle.fg);
      assert.notEqual(darkStyle.fg, 'rgb(17, 24, 39)');
      const overflow = await cards.evaluateAll((els) =>
        els.some((el) => el.scrollWidth > el.clientWidth + 1),
      );
      assert.equal(
        overflow,
        false,
        'question-answer cards must not overflow horizontally at 390px',
      );
    } finally {
      await browser?.close();
      await server.close();
      await rm(state, { force: true, recursive: true });
    }
  },
);

test('per-tab question and card markers survive cookie-backed reloads and access-token refreshes, but clear on logout or account switch', async () => {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  const env = await import('../apps/web/src/environment.ts');
  try {
    env.clearAccessToken();

    // 1. Initial sign-in + same-account reload (cookie refresh into fresh in-memory token)
    env.storeToken('access-token-1');
    env.setDraftAccountScope({ workspaceId: 'ws-a', principalId: 'alice', role: 'user' });
    storage.setItem('ai-pier.question.["s1","dismiss"]', 'done');
    storage.setItem('ai-pier.question.["s1","uncertain"]', 'op-123');
    storage.setItem('ai-pier.card.["s1","v1","a1"]', '{"requestId":"c-1"}');

    // Routine access-token rotation within the same session must preserve markers
    env.storeToken('access-token-2');
    assert.equal(storage.getItem('ai-pier.question.["s1","dismiss"]'), 'done');
    assert.equal(storage.getItem('ai-pier.question.["s1","uncertain"]'), 'op-123');
    assert.equal(storage.getItem('ai-pier.card.["s1","v1","a1"]'), '{"requestId":"c-1"}');

    // Same verified account scope after reload preserves markers
    env.setDraftAccountScope({ workspaceId: 'ws-a', principalId: 'alice', role: 'user' });
    assert.equal(storage.getItem('ai-pier.question.["s1","dismiss"]'), 'done');
    assert.equal(storage.getItem('ai-pier.question.["s1","uncertain"]'), 'op-123');

    // 2. Switching to another verified account or workspace clears per-tab markers
    env.setDraftAccountScope({ workspaceId: 'ws-a', principalId: 'bob', role: 'user' });
    assert.equal(storage.getItem('ai-pier.question.["s1","dismiss"]'), null);
    assert.equal(storage.getItem('ai-pier.question.["s1","uncertain"]'), null);
    assert.equal(storage.getItem('ai-pier.card.["s1","v1","a1"]'), null);

    // 3. Explicit logout clears per-tab markers
    storage.setItem('ai-pier.question.["s2","dismiss"]', 'done');
    storage.setItem('ai-pier.card.["s2","v1","a1"]', '{"requestId":"c-2"}');
    env.clearAccessToken();
    assert.equal(storage.getItem('ai-pier.question.["s2","dismiss"]'), null);
    assert.equal(storage.getItem('ai-pier.card.["s2","v1","a1"]'), null);
  } finally {
    env.clearAccessToken();
    if (prevSession) Object.defineProperty(globalThis, 'sessionStorage', prevSession);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  }
});
