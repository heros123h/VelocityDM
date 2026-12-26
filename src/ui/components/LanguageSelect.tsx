import { useId, type ChangeEvent } from 'react';
import { LOCALES, LOCALE_NAMES, isLocale, useI18n } from '../i18n';
import { Icon } from './Icon';

/**
 * UI language picker. A native <select> gives full keyboard support (Tab to
 * focus, arrows or type-ahead to choose) and is announced as a combobox.
 * It changes display text only; nothing is saved or sent anywhere.
 */
export function LanguageSelect() {
  const { locale, setLocale, messages } = useI18n();
  const selectId = useId();

  const handleChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const next = event.target.value;
    if (isLocale(next)) setLocale(next);
  };

  return (
    <div className="language">
      <label htmlFor={selectId} className="visually-hidden">
        {messages.language.label}
      </label>
      <span className="language__icon">
        <Icon name="globe" size={16} />
      </span>
      <select
        id={selectId}
        className="language__select"
        value={locale}
        title={messages.language.label}
        onChange={handleChange}
      >
        {LOCALES.map((code) => (
          <option key={code} value={code} lang={code}>
            {LOCALE_NAMES[code]}
          </option>
        ))}
      </select>
    </div>
  );
}
