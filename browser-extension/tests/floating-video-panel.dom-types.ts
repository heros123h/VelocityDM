import { mountFloatingVideoPanel } from '../utils/floating-video-panel';

/**
 * Compile-only integration contract fixture verifying that
 * `mountFloatingVideoPanel` accepts a real DOM `HTMLElement` container
 * and returns a `() => void` cleanup callback.
 *
 * Intentionally never invoked at runtime.
 */
export function verifyFloatingVideoPanelDomContract(
  container: HTMLElement,
): () => void {
  const cleanup: () => void = mountFloatingVideoPanel({
    container,
    candidateCount: 1,
  });

  return cleanup;
}
