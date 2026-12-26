import { en } from './en';
import { LOCALES, type Locale, type Messages } from './types';
import { vi } from './vi';

export const DICTIONARIES: Readonly<Record<Locale, Messages>> = { vi, en };

/**
 * Each language's own name (endonym), shown the same in every UI language
 * so people can find their language whatever the current one is.
 */
export const LOCALE_NAMES: Readonly<Record<Locale, string>> = {
  vi: 'Tiếng Việt',
  en: 'English',
};

export function isLocale(value: string): value is Locale {
  return (LOCALES as readonly string[]).includes(value);
}

/**
 * Vietnamese when the language tag's primary subtag is `vi` (`vi`, `vi-VN`,
 * `vi_VN`, any case), otherwise English. In WebView2, navigator.language
 * follows the Windows display language.
 */
export function detectInitialLocale(
  language: string | undefined = typeof navigator === 'undefined' ? undefined : navigator.language,
): Locale {
  return language !== undefined && /^vi(?:[-_]|$)/i.test(language) ? 'vi' : 'en';
}
