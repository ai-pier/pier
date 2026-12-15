export const demoScenarios = {
  context: {
    id: 'context',
    label: '样板间 · 跨设备上下文直供（Mac Codex ↔ 开发机 Agy）',
    title: '跨设备 @ 会话传递上下文与多端协同工作台',
    eyebrow: 'Cross-Device Context Handoff · Mac Codex ↔ Linux Devbox Agy App',
    goal: '在 Mac 的 Codex 会话里直接 @ 开发机上的 Agy App 排查会话传递上下文，零复制粘贴接力修 Bug，同时支持注意力分流、HTML 交互看板与断线补读。',
    action: '跨设备接力验证修复',
    task: '请结合开发机 Agy 会话定位的流式刷新根因，汇总修复结果与压测对比。',
    report:
      '已承接开发机 Agy App 会话上下文并完成修复验证：支付回调流式输出的帧缓冲已改为按块即时 flush，P99 首字节延迟从 74ms 降至 42ms，千级会话压测与断线重连回归全部通过。',
  },
  mesh: {
    id: 'mesh',
    label: '样板间 · 全会话网状协作（All-to-All Mesh）',
    title: '跨设备全会话互查与多模型 Review 网络',
    eyebrow: 'Mesh Collaboration · All-to-All Discovery, Read & Cross-Review',
    goal: '打破孤立会话：让分散在多台设备、不同模型运行时上的会话互相检索上下文、传递截图并交叉评审，汇总超集结论。',
    action: '发起跨模型交叉 Review',
    task: '请读取 Mac 交互会话和 Linux 压测会话的最新上下文，发起交叉 Review 并汇总超集结论。',
    report:
      '已完成跨设备全网上下文互查与多模型交叉 Review：Mac 端交互变更与本机接口契约一致，Linux 压测确认 P99 延迟下降 42%，安全审校节点已复核幂等键边界无回归。',
  },
} as const;

export type DemoScenarioId = keyof typeof demoScenarios;

export const demoScenarioOptions = Object.values(demoScenarios).map(({ id, label }) => ({
  id: id as DemoScenarioId,
  label,
}));
