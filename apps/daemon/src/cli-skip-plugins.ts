/**
 * Core commands that never require loading external plugins at CLI startup.
 * `mcp` is included because `pier mcp` discovers and invokes plugin MCP tools
 * solely over HTTP against the running daemon (`listPluginAgentTools` /
 * `callPluginAgentTool`) and never uses local plugin instances.
 * Deliberately excludes `serve`, `skill`, `help`/`-h`/`--help`, and any
 * unknown top-level command so plugin CLI registration and skills stay intact.
 */
export const CORE_SKIP_PLUGIN_INIT_COMMANDS: ReadonlySet<string> = new Set([
  '-v',
  '--version',
  // Workspace & daemon lifecycle
  'start',
  'upgrade',
  'connect',
  'autostart',
  'status',
  'disconnect',
  'expose',
  'pair-code',
  'invite-device',
  'join',
  'uplink',
  'devices',
  'restart',
  'settings',
  'permission-default',
  'revoke-device',
  'leave-device',
  'password',
  'open',
  // Sessions, turns, approvals, MCP & sharing
  'mcp',
  'find',
  'workspace-devices',
  'read',
  'list',
  'resolve',
  'show',
  'rename',
  'create',
  'send',
  'queue',
  'fork',
  'interrupt',
  'approvals',
  'approve',
  'answer',
  'permission',
  'attention',
  'events',
  'wait',
  'grant',
  'trace',
  'share',
  // Models, providers, runtimes, routing, diagnostics & auto-update
  'models',
  'provider',
  'runtime',
  'extension',
  'plugin',
  'route',
  'doctor',
  'auto-update',
]);
