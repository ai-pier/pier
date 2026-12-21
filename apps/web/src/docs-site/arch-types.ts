import type { IconName } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { DocSlug } from './catalog.ts';

export type Localized = Readonly<Record<UiLocale, string>>;
export type LocalizedList = Readonly<Record<UiLocale, readonly string[]>>;

export type ArchViewId = 'layers' | 'topology' | 'intrusion' | 'invariants';

export type LayerId = 'presentation' | 'orchestration' | 'extensions' | 'core';

export type ArchTone = 'neutral' | 'running' | 'mesh' | 'attention' | 'danger';

export interface ArchViewMeta {
  readonly id: ArchViewId;
  readonly index: string;
  readonly icon: IconName;
  readonly label: Localized;
  readonly shortLabel: Localized;
  readonly headline: Localized;
  readonly subtitle: Localized;
}

export interface LayerPackageChip {
  readonly id: string;
  readonly name: string;
  readonly note: Localized;
}

export interface ArchLayerItem {
  readonly id: LayerId;
  readonly tier: string;
  readonly icon: IconName;
  readonly tone: ArchTone;
  readonly title: Localized;
  readonly tagline: Localized;
  readonly packages: readonly LayerPackageChip[];
  readonly responsibilities: LocalizedList;
  readonly exportsList: readonly string[];
  readonly boundaryRedline: Localized;
  readonly docSlug: DocSlug;
  readonly docLabel: Localized;
}

export interface OfficialPluginBrief {
  readonly id: string;
  readonly pkg: string;
  readonly icon: IconName;
  readonly summary: Localized;
}

export type TopologyNodeId =
  | 'clients'
  | 'hub'
  | 'wss-tunnel'
  | 'device-nodes'
  | 'runtime-broker'
  | 'native-agents';

export interface TopologyNode {
  readonly id: TopologyNodeId;
  readonly step: string;
  readonly icon: IconName;
  readonly tone: ArchTone;
  readonly title: Localized;
  readonly subtitle: Localized;
  readonly protocolTags: readonly string[];
  readonly owns: Localized;
  readonly stores: Localized;
  readonly onFailure: Localized;
  readonly highlights: LocalizedList;
  readonly docSlug: DocSlug;
  readonly docLabel: Localized;
}

export interface TopologyHop {
  readonly id: string;
  readonly index: string;
  readonly label: Localized;
  readonly nodeId: TopologyNodeId;
  readonly edgeNote: Localized;
}

export type IntrusionModeId = 'standalone' | 'matters';

export type IntrusionStageId = 'prompt' | 'storage' | 'retrieval' | 'native-switch';

export interface IntrusionMetric {
  readonly label: Localized;
  readonly value: Localized;
  readonly tone: ArchTone;
}

export interface IntrusionStageDetail {
  readonly id: IntrusionStageId;
  readonly icon: IconName;
  readonly title: Localized;
  readonly badge: Localized;
  readonly tone: ArchTone;
  readonly summary: Localized;
  readonly wireSampleLabel: Localized;
  readonly wireSample: Localized;
  readonly bullets: LocalizedList;
  readonly primitives: readonly string[];
}

export interface IntrusionModeSpec {
  readonly id: IntrusionModeId;
  readonly label: Localized;
  readonly badge: Localized;
  readonly summary: Localized;
  readonly tone: ArchTone;
  readonly metrics: readonly IntrusionMetric[];
  readonly stages: readonly IntrusionStageDetail[];
  readonly docSlug: DocSlug;
  readonly docLabel: Localized;
}

export interface InvariantItem {
  readonly id: string;
  readonly num: string;
  readonly icon: IconName;
  readonly tone: ArchTone;
  readonly badge: Localized;
  readonly title: Localized;
  readonly summary: Localized;
  readonly layers: readonly LayerId[];
  readonly mechanism: LocalizedList;
  readonly codeAnchors: readonly string[];
  readonly prevents: Localized;
  readonly docSlug: DocSlug;
  readonly docLabel: Localized;
}
