import type { BackendConnectionState } from '../connection';
import { useI18n } from '../i18n';
import { APP_NAME } from '../strings';
import { ConnectionBadge } from './ConnectionBadge';
import { Icon } from './Icon';
import { LanguageSelect } from './LanguageSelect';

interface TitleBarProps {
  connection: BackendConnectionState;
}

/**
 * In-window header. Native window chrome and Mica stay with the Tauri shell
 * (src-tauri/src/ui_shell), which is out of scope for UI-01.
 */
export function TitleBar({ connection }: TitleBarProps) {
  const { messages } = useI18n();
  return (
    <header className="titlebar">
      <div className="titlebar__brand">
        <span className="titlebar__logo">
          <Icon name="logo" size={18} />
        </span>
        <h1 className="titlebar__title">{APP_NAME}</h1>
        <span className="titlebar__tag">{messages.shellTag}</span>
      </div>
      <div className="titlebar__end">
        <ConnectionBadge state={connection} />
        <LanguageSelect />
      </div>
    </header>
  );
}
