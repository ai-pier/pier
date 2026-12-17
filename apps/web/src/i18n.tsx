import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { isStandaloneShowcase } from './environment.ts';

export type UiLocale = 'zh' | 'en';

const LOCALE_STORAGE_KEY = 'ai-pier.showcase-lang';

function parseLocale(raw: string | null | undefined): UiLocale | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  if (lower === 'zh' || lower.startsWith('zh-')) return 'zh';
  return undefined;
}

export function resolveInitialShowcaseLocale(): UiLocale {
  const fromQuery = parseLocale(new URLSearchParams(location.search).get('lang'));
  if (fromQuery) return fromQuery;
  try {
    const stored = parseLocale(localStorage.getItem(LOCALE_STORAGE_KEY));
    if (stored) return stored;
  } catch {
    /* ignore storage restrictions */
  }
  if (isStandaloneShowcase()) {
    const browserLang = navigator.language || navigator.languages?.[0] || '';
    return /^zh\b/i.test(browserLang) ? 'zh' : 'en';
  }
  return 'zh';
}

export interface LocaleContextValue {
  locale: UiLocale;
  isEn: boolean;
  setLocale(next: UiLocale): void;
  toggleLocale(): void;
  pick<T>(zh: T, en: T): T;
}

const defaultValue: LocaleContextValue = {
  locale: 'zh',
  isEn: false,
  setLocale() {},
  toggleLocale() {},
  pick<T>(zh: T) {
    return zh;
  },
};

const LocaleContext = createContext<LocaleContextValue>(defaultValue);

export function LocaleProvider({
  initialLocale,
  syncTitle = true,
  children,
}: {
  initialLocale?: UiLocale;
  syncTitle?: boolean;
  children: ReactNode;
}) {
  const [locale, setLocaleState] = useState<UiLocale>(() => {
    const resolved = initialLocale ?? resolveInitialShowcaseLocale();
    if (typeof document !== 'undefined') {
      document.documentElement.lang = resolved === 'en' ? 'en' : 'zh-CN';
    }
    return resolved;
  });

  const setLocale = useCallback((next: UiLocale) => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = next === 'en' ? 'en' : 'zh-CN';
    }
    setLocaleState(next);
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      /* ignore storage restrictions */
    }
    try {
      const url = new URL(location.href);
      url.searchParams.set('lang', next);
      if (url.hash.includes('example-session-')) {
        url.hash = '';
      }
      history.replaceState(null, '', url);
      if (!url.hash) {
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      }
    } catch {
      /* ignore history restrictions */
    }
  }, []);

  const toggleLocale = useCallback(() => {
    setLocale(locale === 'zh' ? 'en' : 'zh');
  }, [locale, setLocale]);

  useEffect(() => {
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
    if (syncTitle) {
      document.title = locale === 'en' ? 'AI Pier — Interactive Showcase' : 'AI Pier — 能力样板间';
    }
  }, [locale, syncTitle]);

  const value = useMemo<LocaleContextValue>(
    () => ({
      locale,
      isEn: locale === 'en',
      setLocale,
      toggleLocale,
      pick: <T,>(zh: T, en: T) => (locale === 'en' ? en : zh),
    }),
    [locale, setLocale, toggleLocale],
  );

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export function useLocale(): LocaleContextValue {
  return useContext(LocaleContext);
}
