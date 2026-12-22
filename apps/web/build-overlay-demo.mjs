const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,48}$/;
const MATTER_SCOPES = new Set(['matter_a', 'matter_b']);
const TODO_TONES = new Set(['warn', 'good', 'info']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseDemoChannelTab(rawTab, parseLocalizedText) {
  if (rawTab === undefined) return undefined;
  if (!isPlainObject(rawTab)) {
    throw new Error('Overlay field "demoChannelTab" must be an object.');
  }
  if (typeof rawTab.id !== 'string' || !ID_PATTERN.test(rawTab.id.trim())) {
    throw new Error('Overlay field "demoChannelTab.id" must match /^[a-z0-9][a-z0-9_-]{1,48}$/.');
  }
  if (!isPlainObject(rawTab.subTabLabels)) {
    throw new Error('Overlay field "demoChannelTab.subTabLabels" must be an object.');
  }
  const subTabLabels = {
    todos: parseLocalizedText(rawTab.subTabLabels.todos, 'demoChannelTab.subTabLabels.todos'),
    rules: parseLocalizedText(rawTab.subTabLabels.rules, 'demoChannelTab.subTabLabels.rules'),
    activity: parseLocalizedText(
      rawTab.subTabLabels.activity,
      'demoChannelTab.subTabLabels.activity',
    ),
  };

  const todos = [];
  if (rawTab.todos !== undefined) {
    if (!Array.isArray(rawTab.todos)) {
      throw new Error('Overlay field "demoChannelTab.todos" must be an array.');
    }
    for (let i = 0; i < rawTab.todos.length; i++) {
      const item = rawTab.todos[i];
      const prefix = `demoChannelTab.todos[${i}]`;
      if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id.trim()) {
        throw new Error(`Overlay field "${prefix}.id" must be a non-empty string.`);
      }
      if (item.statusTone !== undefined && !TODO_TONES.has(item.statusTone)) {
        throw new Error(`Overlay field "${prefix}.statusTone" must be warn | good | info.`);
      }
      todos.push({
        id: item.id.trim(),
        title: parseLocalizedText(item.title, `${prefix}.title`),
        source: parseLocalizedText(item.source, `${prefix}.source`),
        statusBadge: parseLocalizedText(item.statusBadge, `${prefix}.statusBadge`),
        ...(item.statusTone ? { statusTone: item.statusTone } : {}),
        detail: parseLocalizedText(item.detail, `${prefix}.detail`),
        ...(item.actionLabel !== undefined
          ? { actionLabel: parseLocalizedText(item.actionLabel, `${prefix}.actionLabel`) }
          : {}),
        ...(typeof item.targetSessionId === 'string' && item.targetSessionId.trim()
          ? { targetSessionId: item.targetSessionId.trim() }
          : {}),
      });
    }
  }

  if (!Array.isArray(rawTab.rules) || rawTab.rules.length === 0) {
    throw new Error('Overlay field "demoChannelTab.rules" must be a non-empty array.');
  }
  const rules = [];
  for (let i = 0; i < rawTab.rules.length; i++) {
    const item = rawTab.rules[i];
    const prefix = `demoChannelTab.rules[${i}]`;
    if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id.trim()) {
      throw new Error(`Overlay field "${prefix}.id" must be a non-empty string.`);
    }
    if (item.targetMatterId !== undefined && !MATTER_SCOPES.has(item.targetMatterId)) {
      throw new Error(`Overlay field "${prefix}.targetMatterId" must be matter_a or matter_b.`);
    }
    if (!isPlainObject(item.simulatedEvent)) {
      throw new Error(`Overlay field "${prefix}.simulatedEvent" must be an object.`);
    }
    const ev = item.simulatedEvent;
    rules.push({
      id: item.id.trim(),
      title: parseLocalizedText(item.title, `${prefix}.title`),
      modeBadge: parseLocalizedText(item.modeBadge, `${prefix}.modeBadge`),
      summary: parseLocalizedText(item.summary, `${prefix}.summary`),
      triggerLabel: parseLocalizedText(item.triggerLabel, `${prefix}.triggerLabel`),
      ...(typeof item.targetSessionId === 'string' && item.targetSessionId.trim()
        ? { targetSessionId: item.targetSessionId.trim() }
        : {}),
      ...(item.targetMatterId ? { targetMatterId: item.targetMatterId } : {}),
      simulatedEvent: {
        title: parseLocalizedText(ev.title, `${prefix}.simulatedEvent.title`),
        detail: parseLocalizedText(ev.detail, `${prefix}.simulatedEvent.detail`),
        statusBadge: parseLocalizedText(ev.statusBadge, `${prefix}.simulatedEvent.statusBadge`),
        resolvedBadge: parseLocalizedText(
          ev.resolvedBadge,
          `${prefix}.simulatedEvent.resolvedBadge`,
        ),
        coordinatorContext: parseLocalizedText(
          ev.coordinatorContext,
          `${prefix}.simulatedEvent.coordinatorContext`,
        ),
        ...(ev.jumpLabel !== undefined
          ? { jumpLabel: parseLocalizedText(ev.jumpLabel, `${prefix}.simulatedEvent.jumpLabel`) }
          : {}),
      },
    });
  }

  const activities = [];
  if (rawTab.activities !== undefined) {
    if (!Array.isArray(rawTab.activities)) {
      throw new Error('Overlay field "demoChannelTab.activities" must be an array.');
    }
    for (let i = 0; i < rawTab.activities.length; i++) {
      const item = rawTab.activities[i];
      const prefix = `demoChannelTab.activities[${i}]`;
      if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id.trim()) {
        throw new Error(`Overlay field "${prefix}.id" must be a non-empty string.`);
      }
      activities.push({
        id: item.id.trim(),
        time: parseLocalizedText(item.time, `${prefix}.time`),
        title: parseLocalizedText(item.title, `${prefix}.title`),
        detail: parseLocalizedText(item.detail, `${prefix}.detail`),
        ...(item.badge !== undefined
          ? { badge: parseLocalizedText(item.badge, `${prefix}.badge`) }
          : {}),
      });
    }
  }

  return {
    id: rawTab.id.trim(),
    tabLabel: parseLocalizedText(rawTab.tabLabel, 'demoChannelTab.tabLabel'),
    pageTitle: parseLocalizedText(rawTab.pageTitle, 'demoChannelTab.pageTitle'),
    pageSubtitle: parseLocalizedText(rawTab.pageSubtitle, 'demoChannelTab.pageSubtitle'),
    ...(rawTab.safetyBanner !== undefined
      ? { safetyBanner: parseLocalizedText(rawTab.safetyBanner, 'demoChannelTab.safetyBanner') }
      : {}),
    subTabLabels,
    todos,
    rules,
    activities,
  };
}
