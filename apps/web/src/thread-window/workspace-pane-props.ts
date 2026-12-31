import type { ComponentProps } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import type { NewSession } from '../workspace/lazy-views.ts';

type NewSessionProps = ComponentProps<typeof NewSession>;

export interface BuildNewSessionHomePropsParams {
  seedNonce: number;
  client: PierClient;
  sessions: readonly Session[];
  editorMarkdown: boolean;
  deferRichEditor: boolean;
  demo: boolean;
  initialPreset?: NewSessionProps['initialPreset'];
  creationSeed?: {
    deviceId?: string;
    agent?: NewSessionProps['initialAgent'];
    preferredAgent?: NewSessionProps['preferredAgent'];
    preferredPermissionMode?: string;
    text?: string;
    pluginData?: NewSessionProps['initialPluginData'];
    standalone?: boolean;
    cwd?: string;
    sourceSessionId?: string;
    lineageKind?: NewSessionProps['lineageKind'];
    preserveForm?: boolean;
  };
  onManageProviders: () => void;
  onOpenSidebar: () => void;
  onCreated?: NewSessionProps['onCreated'];
}

export function buildNewSessionHomeProps(params: BuildNewSessionHomePropsParams): NewSessionProps {
  const { creationSeed } = params;
  return {
    mode: 'home',
    seedNonce: params.seedNonce,
    client: params.client,
    sessions: params.sessions,
    editorMarkdown: params.editorMarkdown,
    deferRichEditor: params.deferRichEditor,
    demo: params.demo,
    initialPreset: params.initialPreset,
    initialDeviceId: creationSeed?.deviceId,
    initialAgent: creationSeed?.agent,
    preferredAgent: creationSeed?.preferredAgent,
    preferredPermissionMode: creationSeed?.preferredPermissionMode,
    initialText: creationSeed?.text,
    initialPluginData: creationSeed?.pluginData,
    standalone: creationSeed?.standalone,
    initialCwd: creationSeed?.cwd,
    sourceSessionId: creationSeed?.sourceSessionId,
    lineageKind: creationSeed?.lineageKind,
    preserveForm: creationSeed?.preserveForm,
    onManageProviders: params.onManageProviders,
    onOpenSidebar: params.onOpenSidebar,
    onCreated: params.onCreated,
  };
}
