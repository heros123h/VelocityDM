import { useId } from 'react';
import { useI18n } from '../i18n';
import { Icon, type IconName } from './Icon';

export interface ToolbarAction {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  /** If omitted, the action is shown disabled. */
  readonly onInvoke?: () => void;
  /** Tooltip explaining why a disabled action is unavailable. */
  readonly disabledTitle?: string;
}

interface ToolbarProps {
  actions: readonly ToolbarAction[];
  /**
   * Visible note shown while any action is unavailable. Defaults to the
   * "engine not connected" note.
   */
  unavailableNote?: string | undefined;
}

/**
 * Quick action bar. A button is enabled only when it has a real handler.
 * When any action is unavailable, a visible note explains why.
 */
export function Toolbar({ actions, unavailableNote }: ToolbarProps) {
  const { messages } = useI18n();
  const noteId = useId();
  const anyUnavailable = actions.some((action) => !action.onInvoke);

  return (
    <div className="toolbar-wrap">
      <div
        className="toolbar"
        role="toolbar"
        aria-label={messages.toolbar.label}
        aria-describedby={anyUnavailable ? noteId : undefined}
      >
        {actions.map((action) => {
          const available = Boolean(action.onInvoke);
          return (
            <button
              key={action.id}
              type="button"
              className="toolbar__button"
              disabled={!available}
              title={available ? action.label : (action.disabledTitle ?? messages.toolbar.unavailableTitle)}
              onClick={action.onInvoke}
            >
              <Icon name={action.icon} />
              <span>{action.label}</span>
            </button>
          );
        })}
      </div>
      {anyUnavailable && (
        <p id={noteId} className="toolbar__note">
          {unavailableNote ?? messages.toolbar.unavailableNote}
        </p>
      )}
    </div>
  );
}
