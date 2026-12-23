import { useCallback, useEffect, useState } from 'react';
import type { UiLocale } from '../i18n.tsx';
import type { LiveSimMessage } from './live-workbench-data.ts';
import {
  buildRetroItemFromLocalizedMessage,
  createInitialRetroWallItems,
  RETRO_PLUGIN_ID,
  type RetroWallItem,
} from './showcase/retro-wall-source.ts';

export interface LiveRetroWallController {
  readonly enabled: boolean;
  readonly items: readonly RetroWallItem[];
  readonly savedIds: ReadonlySet<string>;
  readonly statusMessage: string;
  readonly sourceOpen: boolean;
  readonly togglePlugin: () => void;
  readonly enablePlugin: () => void;
  readonly disablePlugin: () => void;
  readonly saveMessage: (msg: LiveSimMessage) => void;
  readonly removeItem: (id: string) => void;
  readonly openSource: () => void;
  readonly closeSource: () => void;
  readonly resetAll: () => void;
}

export function useLiveRetroWall(locale: UiLocale): LiveRetroWallController {
  const isEn = locale === 'en';
  const [enabled, setEnabled] = useState(false);
  const [items, setItems] = useState<RetroWallItem[]>(() => createInitialRetroWallItems());
  const [statusMessage, setStatusMessage] = useState('');
  const [sourceOpen, setSourceOpen] = useState(false);

  const flashStatus = useCallback((text: string) => {
    setStatusMessage(text);
  }, []);

  useEffect(() => {
    if (!statusMessage) return;
    const id = window.setTimeout(() => setStatusMessage(''), 3200);
    return () => window.clearTimeout(id);
  }, [statusMessage]);

  const enablePlugin = useCallback(() => {
    setEnabled(true);
    flashStatus(
      isEn
        ? `Mounted ${RETRO_PLUGIN_ID} — theme, bubble pills, actions & Retro Wall live`
        : `已热挂载 ${RETRO_PLUGIN_ID}：主题、气泡胶囊、消息按钮与复盘墙实时生效`,
    );
  }, [flashStatus, isEn]);

  const disablePlugin = useCallback(() => {
    setEnabled(false);
    setSourceOpen(false);
    flashStatus(
      isEn
        ? `Disabled ${RETRO_PLUGIN_ID} — restored pure workbench (saved items retained)`
        : `已关闭 ${RETRO_PLUGIN_ID}，工作台已恢复纯净原貌（已收藏卡片本地保留）`,
    );
  }, [flashStatus, isEn]);

  const togglePlugin = useCallback(() => {
    if (enabled) disablePlugin();
    else enablePlugin();
  }, [disablePlugin, enablePlugin, enabled]);

  const saveMessage = useCallback(
    (msg: LiveSimMessage) => {
      const candidate = buildRetroItemFromLocalizedMessage(msg);
      let duplicated = false;
      setItems((prev) => {
        if (prev.some((item) => item.id === candidate.id)) {
          duplicated = true;
          return prev;
        }
        return [candidate, ...prev];
      });
      flashStatus(
        duplicated
          ? isEn
            ? 'Already in Retro Wall (deduped)'
            : '该结论已在复盘墙中（自动去重）'
          : isEn
            ? 'Saved to Retro Wall'
            : '已收入右侧复盘收藏墙',
      );
    },
    [flashStatus, isEn],
  );

  const removeItem = useCallback(
    (id: string) => {
      setItems((prev) => prev.filter((item) => item.id !== id));
      flashStatus(isEn ? 'Removed from Retro Wall' : '已从复盘收藏墙移出');
    },
    [flashStatus, isEn],
  );

  const resetAll = useCallback(() => {
    setEnabled(false);
    setSourceOpen(false);
    setStatusMessage('');
    setItems(createInitialRetroWallItems());
  }, []);

  const savedIds = new Set(items.map((i) => i.id));

  return {
    enabled,
    items,
    savedIds,
    statusMessage,
    sourceOpen,
    togglePlugin,
    enablePlugin,
    disablePlugin,
    saveMessage,
    removeItem,
    openSource: () => setSourceOpen(true),
    closeSource: () => setSourceOpen(false),
    resetAll,
  };
}
