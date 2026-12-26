import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { DICTIONARIES } from './locale';
import type { Locale, Messages } from './types';

interface I18nContextValue {
  readonly locale: Locale;
  readonly messages: Messages;
  readonly setLocale: (locale: Locale) => void;
}

const I18nContext = createContext<I18nContextValue | null>(null);

interface I18nProviderProps {
  initialLocale: Locale;
  children: ReactNode;
}

/**
 * Holds the current UI language. The choice lasts for this session only:
 * saving it belongs to get_app_settings / save_app_settings, which this
 * shell does not call yet.
 *
 * Switching language only re-renders text. The component tree is not
 * remounted, so keyboard focus stays where it was.
 */
export function I18nProvider({ initialLocale, children }: I18nProviderProps) {
  const [locale, setLocale] = useState<Locale>(initialLocale);

  // Keep <html lang> in sync so screen readers pick the right voice.
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({ locale, messages: DICTIONARIES[locale], setLocale }),
    [locale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error('useI18n must be used inside <I18nProvider>');
  }
  return context;
}
