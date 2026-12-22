import {
  getLiveMatter,
  STAGE3_RESEARCH_PROMPT,
  STAGE4_CROSS_DEVICE_PROMPT,
  STAGE4_MENTION_PEEK,
  type LiveSimMessage,
  type LiveTreeNode,
  type OverlayStage4Option,
} from './live-workbench-data.ts';

/* ---------------- Stage 3: Matter 2 (Isolated Memory & PDF) ---------------- */

export function createStage3Nodes(phase: 'ready' | 'running' | 'done'): LiveTreeNode[] {
  const coordTitle = { zh: '主控 · Q1 竞品调研', en: 'Lead · Q1 Research' };
  if (phase === 'ready') {
    return [
      {
        id: 'coord-b',
        title: coordTitle,
        badge: { zh: '待命', en: 'Ready' },
        status: 'idle',
        isCoordinator: true,
      },
    ];
  }
  const done = phase === 'done';
  return [
    {
      id: 'coord-b',
      title: coordTitle,
      badge: done ? { zh: '已出 PDF', en: 'PDF Ready' } : { zh: '并行调研', en: 'Working' },
      status: done ? 'done' : 'running',
      isCoordinator: true,
    },
    {
      id: 's3-data',
      title: { zh: '核对一手竞品资料', en: 'Gather Competitor Data' },
      meta: { zh: '调研', en: 'Research' },
      badge: done ? { zh: '已完成', en: 'Done' } : { zh: '运行中', en: 'Running' },
      ...(done ? { badgeTone: 'good' as const } : {}),
      status: done ? 'done' : 'running',
    },
    {
      id: 's3-draft',
      title: { zh: '撰写对比一页纸 & 导出 PDF', en: 'Draft 1-Pager & Export PDF' },
      meta: { zh: '文档', en: 'Brief' },
      badge: done ? { zh: '已完成', en: 'Done' } : { zh: '运行中', en: 'Running' },
      ...(done ? { badgeTone: 'good' as const } : {}),
      status: done ? 'done' : 'running',
    },
  ];
}

export function createStage3UserMsg(): LiveSimMessage {
  return {
    id: 's3-user',
    role: 'user',
    text: STAGE3_RESEARCH_PROMPT,
  };
}

export function createStage3DispatchMsg(done = false): LiveSimMessage {
  const status = done ? 'done' : 'running';
  return {
    id: 's3-dispatch',
    role: 'coordinator',
    text: {
      zh: '收到，按「Q1 竞品调研与推广」自己的专属记忆（纯一手数据 · 结论先行 · 产物出 PDF）并行整理：',
      en: "On it — using Q1 Research's own isolated memory (first-hand data · takeaways first · PDF output):",
    },
    dispatchChips: [
      {
        id: 's3-data',
        label: { zh: '核对一手竞品资料', en: 'Gather Competitor Data' },
        status,
      },
      {
        id: 's3-draft',
        label: { zh: '撰写对比一页纸 & 导出 PDF', en: 'Draft 1-Pager & Export PDF' },
        status,
      },
    ],
  };
}

export function createStage3DoneMsg(): LiveSimMessage {
  const matterB = getLiveMatter('matter_b');
  return {
    id: 's3-done',
    role: 'coordinator',
    text: {
      zh: '一页纸整理好了，已自动按本事项记忆导出 PDF（完全不受事项 1 研发规矩影响），点下方卡片即可预览：',
      en: 'One-pager ready and exported to PDF per this Matter’s isolated memory (zero leak from Matter 1). Click below to preview:',
    },
    verifyBanner: {
      zh: '✓ 记忆彻底隔离：仅引用「Q1 竞品调研」专属口径，未混入研发事项规则',
      en: '✓ Strictly isolated memory: used Q1 Research rules only, zero engineering leak',
    },
    artifactLabel: matterB.pdfArtifact.fileName,
  };
}

/* ---------------- Stage 4: Multi-Device @session + Overlay Bridge ---------------- */

export function createStage4Nodes(phase: 'ready' | 'running' | 'done'): LiveTreeNode[] {
  const done = phase === 'done';
  return [
    {
      id: 'coord',
      title: { zh: '主控 · 星海网关', en: 'Lead · Starlight' },
      badge:
        phase === 'running'
          ? { zh: '跨机合流', en: 'Merging' }
          : done
            ? { zh: '已合流', en: 'Merged' }
            : { zh: '2 台在线', en: '2 Online' },
      status: phase === 'running' ? 'running' : 'done',
      isCoordinator: true,
    },
    {
      id: 's4-linux-bench',
      title: { zh: '流式回归 · 1,005 并发', en: 'Streaming · 1,005 Load' },
      meta: { zh: 'Linux 压测机', en: 'Linux Bench' },
      badge:
        phase === 'running' ? { zh: '跨机直读中', en: 'Pulling' } : { zh: '已连接', en: 'Linked' },
      badgeTone: phase === 'running' ? 'info' : 'good',
      status: phase === 'running' ? 'running' : 'done',
    },
  ];
}

export function createStage4CrossDeviceUserMsg(): LiveSimMessage {
  return {
    id: 's4-user-mention',
    role: 'user',
    text: STAGE4_CROSS_DEVICE_PROMPT,
    mentionPeek: STAGE4_MENTION_PEEK,
  };
}

export function createStage4CrossDeviceDoneMsg(): LiveSimMessage {
  return {
    id: 's4-done-mention',
    role: 'coordinator',
    text: {
      zh: '已零复制粘贴直读 Linux 压测机的 1,005 并发压测结论，并合并进发布清单：',
      en: 'Pulled the 1,005-session load test results directly from the Linux box with zero copy-paste and merged into the release checklist:',
    },
    verifyBanner: {
      zh: '✓ 跨设备 @session 零粘贴合流完成（点上方蓝色芯片可透视远端会话）',
      en: '✓ Cross-device @session merged with zero copy-paste (click the blue chip above to peek)',
    },
    bullets: [
      {
        zh: 'Linux 压测机实测：1,005 并发流式回调 P99 42ms、弱网 0 丢帧、后台安静轻占用。',
        en: 'Linux Bench verified: 1,005 concurrent streaming callbacks at P99 42ms, 0 drops, quiet background footprint.',
      },
      {
        zh: '已自动合并进「星海网关优化」发布清单，随时可在手机上打开抽屉视图一眼拍板。',
        en: 'Merged into the Starlight Gateway release checklist — check or sign off anytime from the mobile drawer.',
      },
    ],
    mobileHint: {
      zh: '试试右上角「手机视图」，体验通勤单手抽屉随时拍板',
      en: 'Try "Mobile View" top-right to preview one-handed drawer control',
    },
  };
}

export interface Stage4OverlayPlan {
  readonly targetMatterId: 'matter_a' | 'matter_b';
  readonly runningNodes: LiveTreeNode[];
  readonly doneNodes: LiveTreeNode[];
  readonly inboundMsg: LiveSimMessage;
  readonly doneMsg: LiveSimMessage;
  readonly revokedAckText: { zh: string; en: string };
}

export function buildStage4OverlayPlan(option: OverlayStage4Option): Stage4OverlayPlan {
  const ov = option.overlayRule;
  const targetMatterId = option.targetMatterId ?? 'matter_a';
  const coordTitle =
    targetMatterId === 'matter_b'
      ? { zh: '主控 · Q1 竞品调研', en: 'Lead · Q1 Research' }
      : { zh: '主控 · 星海网关', en: 'Lead · Starlight' };
  const inboundId = `s4-ov-inbound-${option.id}`;
  return {
    targetMatterId,
    runningNodes: [
      {
        id: 'coord',
        title: coordTitle,
        badge: { zh: '直达排查', en: 'Handling' },
        status: 'running',
        isCoordinator: true,
      },
      {
        id: `s4-ov-node-${option.id}`,
        title: ov.round2ChildNodeTitle,
        badge: ov.round2AckAttached,
        badgeTone: 'warn',
        memoryTag: true,
        status: 'running',
      },
    ],
    doneNodes: [
      {
        id: 'coord',
        title: coordTitle,
        badge: { zh: '已收口', en: 'Done' },
        status: 'done',
        isCoordinator: true,
      },
      {
        id: `s4-ov-node-${option.id}`,
        title: ov.round2ChildNodeTitle,
        badge: ov.round2ChildNodeDoneBadge,
        badgeTone: 'good',
        memoryTag: true,
        status: 'done',
      },
    ],
    inboundMsg: {
      id: inboundId,
      role: 'inbound',
      text: ov.round2InboundBubble,
      inboundMeta: ov.round2InboundMeta,
      inboundAckState: 'attached',
      inboundAckText: ov.round2AckAttached,
    },
    doneMsg: {
      id: `s4-ov-done-${option.id}`,
      role: 'coordinator',
      text: ov.round2CoordinatorSummary,
      verifyBanner: ov.round2VerifyBanner,
    },
    revokedAckText: ov.round2AckRevoked,
  };
}
