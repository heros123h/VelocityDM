import type { BackendConnectionState } from '../connection';
import { useI18n } from '../i18n';

interface ConnectionBadgeProps {
  state: BackendConnectionState;
}

/**
 * Shows connection state as visible text. The dot is decorative and the text
 * carries the meaning. role="status" lets screen readers announce later changes.
 */
export function ConnectionBadge({ state }: ConnectionBadgeProps) {
  const { messages } = useI18n();
  const copy = messages.connection[state];
  return (
    <div className={`connection connection--${state}`} role="status" title={copy.detail}>
      <span className="connection__dot" aria-hidden="true" />
      <span className="connection__label">{copy.label}</span>
      <span className="visually-hidden">. {copy.detail}</span>
    </div>
  );
}
