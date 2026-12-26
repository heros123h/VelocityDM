import type { IconName } from './components/Icon';

/**
 * Toolbar actions shown in the downloads view. Labels come from the i18n
 * dictionaries. DownloadsView attaches handlers: Add opens the dialog; Pause
 * and Resume act on the selected download while the engine is connected;
 * Delete has no handler yet and renders disabled.
 */
export type DownloadActionId = 'add' | 'resume' | 'pause' | 'remove';

export interface DownloadActionDefinition {
  readonly id: DownloadActionId;
  readonly icon: IconName;
}

export const DOWNLOAD_ACTIONS: readonly DownloadActionDefinition[] = [
  { id: 'add', icon: 'add' },
  { id: 'resume', icon: 'resume' },
  { id: 'pause', icon: 'pause' },
  { id: 'remove', icon: 'remove' },
];
