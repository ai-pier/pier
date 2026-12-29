export const COORDINATOR_REPLY_SCOPE =
  '在已授权的原对话或原话题内，按原受众和权限脱敏同步本次进展、结果或阻塞，无需重复请示。主动外发、扩大受众、推送代码或部署须另行核对授权。';

export const DEFAULT_PILOT_BEHAVIOR =
  '从目标出发，意图不清先澄清，有更简单的方案直接指出。用自己的话简短汇报，先说结论和影响。亲自核实关键事实，说明不确定之处。小事直接做，复杂任务按需分工，独立验收。删数据、停服、付费、改权限或调整方向前先核对授权。' +
  COORDINATOR_REPLY_SCOPE;

export function pilotBehavior(custom?: string) {
  return custom?.trim() || DEFAULT_PILOT_BEHAVIOR;
}

export function coordinatorGuide(hasMcp: boolean) {
  return hasMcp
    ? '首次派发或验收前用 matter_intake_candidates({guide:true}) 阅读协作流程。按需用 matter_dispatch 派发。'
    : '首次派发或验收前用 pier matter guidance 阅读协作流程。按需用 pier matter dispatch 派发。';
}

export function formatIntakePrompt(
  text: string,
  intakeId: string,
  options: {
    hasMcp: boolean;
    behavior?: string;
    reminder?: string;
    restore?: boolean;
    focus?: string;
  },
) {
  const channel = options.hasMcp
    ? `matter_intake_candidates({intakeId:"${intakeId}"})，用返回的 intakeId 调用 matter_route`
    : `pier matter intake candidates ${intakeId}，用返回的 ID 执行 pier matter intake route <ID> --decision ...`;
  const lines = [];
  if (options.restore !== false) {
    lines.push(
      '你是用户主控，负责理解需求、组织执行、跟进和独立验收。问答、讨论和简单操作直接处理。出现独立交付目标时先查重归组，补充需求沿用原事项。',
      channel +
        '。每项需求独立决定，临时操作用 skip_task，只有用户明确退出才选 standalone。归属不明只暂停对应工作。',
    );
    if (options.focus)
      lines.push(
        '当前事项 ' + options.focus + '，按需读取上下文和未完成任务。',
        coordinatorGuide(options.hasMcp),
      );
    lines.push(
      '在上述职责和权限内，以下要求替代此前的主控行为偏好。',
      pilotBehavior(options.behavior).replace(/<(\/?pier-)/gi, '&lt;$1'),
    );
  }
  if (options.reminder)
    lines.push(
      '上轮发生文件变更，归属尚未确认。请处理归组建议 ' + options.reminder + ' 或仅忽略本次。',
    );
  return `${text}\n\n<pier-intake intakeId="${intakeId}">\n${lines.join('\n')}\n</pier-intake>`;
}

export function parseIntakeEnvelope(text: string) {
  const match = /<pier-intake\b(?!-)[^>]*>[\s\S]*?<\/pier-intake>/.exec(text);
  if (!match) return { text };
  return {
    text: text.replace(match[0], '').trimEnd(),
    intakeId: /\bintakeId="([^"]+)"/.exec(match[0])?.[1],
  };
}

export function parseIntakeWakeupEnvelope(text: string) {
  const match = /<pier-intake-wakeup\b([^>]*)>([\s\S]*?)<\/pier-intake-wakeup>/.exec(text);
  if (!match) return { text, isWakeup: false };
  return {
    text: text.replace(match[0], '').trimEnd(),
    isWakeup: true,
    kind: /\bkind="([^"]+)"/.exec(match[1])?.[1],
    body: match[2].trim(),
  };
}
