import type { IconName } from './components/Icon';

/**
 * Sidebar filters. Ids mirror the CategoryResolver buckets in SPEC 5.1,
 * plus an "all" view. Display labels come from the i18n dictionaries
 * (src/ui/i18n), keyed by these ids.
 */
export type CategoryId =
  | 'all'
  | 'general'
  | 'compressed'
  | 'documents'
  | 'music'
  | 'programs'
  | 'video';

export interface CategoryDefinition {
  readonly id: CategoryId;
  readonly icon: IconName;
}

export const CATEGORIES: readonly CategoryDefinition[] = [
  { id: 'all', icon: 'all' },
  { id: 'general', icon: 'file' },
  { id: 'compressed', icon: 'archive' },
  { id: 'documents', icon: 'document' },
  { id: 'music', icon: 'music' },
  { id: 'programs', icon: 'program' },
  { id: 'video', icon: 'video' },
];

export const DEFAULT_CATEGORY_ID: CategoryId = 'all';

export function getCategory(id: CategoryId): CategoryDefinition {
  return CATEGORIES.find((category) => category.id === id) ?? { id: 'all', icon: 'all' };
}
