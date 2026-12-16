import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { ScreenPluginOptions } from './model.ts';
import { registerScreenNode } from './node.ts';
import { registerScreenServer } from './server.ts';

export * from './model.ts';
export * from './client.ts';
export * from './rfb-filter.ts';
export { registerScreenNode } from './node.ts';
export { registerScreenServer } from './server.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);
const readSkillBody = () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');

const screenSkillSummary = [
  '## Cross-Device Remote Screen (`@ai-pier/plugin-screen`)',
  '',
  '- Check loopback VNC endpoints across local Hub and paired devices with `pier screen status [sessionId]` or `pier screen status --device <deviceId>`.',
  '- Open the **Screen** side-pane tab to view or interact with RFB 3.3 / 3.7 / 3.8 desktops over zero-inbound-port outbound WSS tunnels and capture screenshots into the Composer draft.',
].join('\n');

export function createScreenPlugin(options: ScreenPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'screen',
    name: 'Cross-Device Remote Screen (VNC)',
    description:
      'Cross-device loopback-only VNC/RFB (3.3 / 3.7 / 3.8) desktop viewer and controller with outbound WSS tunneling, server-enforced read-only filtering, and one-click Composer screenshot capture.',
    version: manifest.version,
    cli: registerCli,
    skill: readSkillBody,
    skillSummary: screenSkillSummary,
    skills: [
      {
        name: 'pier-screen',
        description:
          'Inspect loopback VNC desktop endpoints across AI Pier devices via pier screen status and observe/capture remote screens in the side pane.',
        body: readSkillBody,
      },
    ],
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    node(host) {
      return registerScreenNode(host, options);
    },
    server(host) {
      return registerScreenServer(host, options);
    },
  };
}

export const screenPlugin = createScreenPlugin();
export default screenPlugin;
