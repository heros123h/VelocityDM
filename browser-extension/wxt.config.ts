import { defineConfig } from 'wxt';
import { buildExtensionManifest } from './scripts/manifest-config.mjs';

// Keep the production MV3 targets and permissions in the common manifest factory.
export default defineConfig({
  manifest: ({ browser }) => buildExtensionManifest({ browser }),
});
