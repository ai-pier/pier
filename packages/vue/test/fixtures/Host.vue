<script setup lang="ts">
import { defineComponent, h, inject, provide, ref } from 'vue';
import {
  formatMentionEnvelope,
  type Activity,
  type ActivityWaitItem,
  type Message,
  type TurnSummary,
} from '@ai-pier/core';
import {
  CardHost,
  HtmlPreview,
  MessageFlow,
  RunningBar,
  TurnImages,
  WaitingLine,
  WorkDisclosure,
  WorkSteps,
  type CardReply,
  type ParsedSessionMention,
  type PierImageLoader,
} from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';

provide('team', '图表组');
const TeamCounter = defineComponent({
  setup() {
    const team = inject<string>('team');
    const count = ref(0);
    return () => h('button', { onClick: () => count.value++ }, team + ' ' + count.value);
  },
});

const card = {
  title: '团队选择',
  fallback: '确认后把选择发到会话',
  sections: [
    {
      items: [
        {
          type: 'button',
          title: '发送选择',
          action: { id: 'select', reply: '选择好了', confirm: '发送这次选择？' },
        },
      ],
    },
  ],
};
const answer = ['**首条回复**', '', '```persona-view', JSON.stringify(card), '```'].join('\n');
function transcript(session: string): Message[] {
  return [
    { id: 'question', turnId: 'work', role: 'user', text: session + ' 的问题' },
    {
      id: 'tool',
      turnId: 'work',
      role: 'tool',
      text: '',
      presentation: {
        kind: 'tool',
        name: '计算',
        status: 'running',
        output: { rows: 1 },
      },
    },
    {
      id: 'answer',
      turnId: 'work',
      role: 'assistant',
      text: answer,
      phase: 'final_answer',
    },
    {
      id: 'mention-question',
      turnId: 'mention',
      role: 'user',
      text: formatMentionEnvelope('请参考 @设计评审 的结论', [
        {
          sessionId: 'codex.ref.' + session,
          title: '设计评审',
          agent: 'codex',
          hasSummary: false,
        },
      ]),
    },
  ];
}
const session = ref('A');
const messages = ref(transcript('A'));
const turns = ref<TurnSummary[]>([{ id: 'work', status: 'completed', durationMs: 61_000 }]);
const activity = ref<Activity>({ state: 'running' });
const waits = ref<readonly ActivityWaitItem[]>([
  {
    kind: 'subagent',
    id: 'vue-agent-1',
    label: 'Code Reviewer',
    since: '2026-12-18T09:59:00.000Z',
  },
  {
    kind: 'task',
    id: 'vue-bash-1',
    label: 'Run targeted tests',
    since: '2026-12-18T10:00:00.000Z',
  },
]);
function clearWaits() {
  waits.value = [];
}
const expanded = ref(false);
const embeddedSteps: Message[] = ['pwd', 'ls'].map((command, index) => ({
  id: 'command:' + index,
  role: 'tool',
  text: '',
  presentation: { kind: 'tool', name: command, status: 'completed', actionKind: 'command' },
}));
function update() {
  const tool = messages.value[1].presentation;
  if (tool?.kind !== 'tool') throw Error('Missing fixture tool');
  (tool.output as { rows: number }).rows = 2;
  tool.status = 'completed';
  turns.value[0].durationMs = 125_000;
  messages.value.push({ id: 'next', turnId: 'next-turn', role: 'assistant', text: '新消息' });
}
function switchSession() {
  session.value = 'B';
  messages.value = transcript('B');
}

const loads = ref<string[]>([]);
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC';
const client: PierImageLoader = {
  async image(id, key, { size, signal }) {
    if (!(signal instanceof AbortSignal)) throw Error('Missing image cancellation signal');
    loads.value.push([id, key, size].join('/'));
    return new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' });
  },
};
const replies = ref<string[]>([]);
function reply(request: CardReply) {
  replies.value.push(request.protocolText);
}
const openedMentions = ref<string[]>([]);
function openMention(mention: ParsedSessionMention) {
  openedMentions.value.push(`${mention.sessionId}:${mention.title}`);
}
const html = '<button onclick="persona.reply(\'继续讨论\')">继续</button>';
</script>

<template>
  <button @click="update">更新消息</button>
  <button @click="switchSession">切换会话</button>
  <CardHost :on-reply="reply">
    <MessageFlow
      :session-id="session"
      :messages="messages"
      :turns="turns"
      agent="codex"
      :on-open-mention="openMention"
    >
      <template #work="{ sessionId, exchange, preset }">
        <section :aria-label="sessionId + ' ' + exchange.id">
          <TeamCounter />
          <component :is="preset" />
        </section>
      </template>
      <template #answer="{ message, preset }">
        <article :aria-label="message.id"><component :is="preset" /></article>
      </template>
    </MessageFlow>
    <HtmlPreview
      v-if="session === 'A'"
      :html="html"
      title="可交互说明"
      component-key="continue"
      view-id="card-17"
    />
  </CardHost>
  <section aria-label="独立工作过程">
    <WorkDisclosure id="embedded-work" v-model:expanded="expanded" :live="false" :duration="3000">
      <WorkSteps :messages="embeddedSteps" />
      <TeamCounter />
    </WorkDisclosure>
  </section>
  <RunningBar :activity="activity">
    <template #leading><strong>团队状态</strong></template>
    <template #trailing
      ><button @click="activity.state = 'waiting-input'">等待用户</button></template
    >
  </RunningBar>
  <section aria-label="等待事件">
    <WaitingLine data-testid="vue-waiting-zh" :waiting="waits" locale="zh" />
    <WaitingLine data-testid="vue-waiting-en" :waiting="waits" locale="en" />
    <button type="button" @click="clearWaits">清空等待</button>
  </section>
  <TurnImages
    :session-id="session"
    :client="client"
    :images="[{ imageKey: 'chart', name: '统计图' }]"
  />
  <output aria-label="图片请求">{{ loads.join(' ') }}</output>
  <output aria-label="原生回复">{{ replies.join('\n') }}</output>
  <output aria-label="打开引用">{{ openedMentions.join(',') }}</output>
</template>
