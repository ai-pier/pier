export const routingOperations = ['create', 'reply', 'fork'] as const;
export type RoutingOperation = (typeof routingOperations)[number];

export const routingRiskLevels = ['low', 'medium', 'high'] as const;
export type RoutingRiskLevel = (typeof routingRiskLevels)[number];

export const routingNeeds = ['images'] as const;
export type RoutingNeed = (typeof routingNeeds)[number];

export const routingPreferenceActions = ['forbid', 'require', 'prefer', 'capEffort'] as const;
export type RoutingPreferenceAction = (typeof routingPreferenceActions)[number];
