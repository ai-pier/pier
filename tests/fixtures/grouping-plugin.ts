import type { PierPlugin } from '../../packages/core/src/plugin.ts';

export default {
  protocolVersion: 1,
  id: 'custom-grouping',
  name: 'Custom Grouping',
  exclusiveCapabilities: ['session-grouping'],
  server() {},
} satisfies PierPlugin;
