import type { UserManifest } from 'wxt';

export type ExtensionIdentityMode = 'local' | 'release';
export type ExtensionManifestTarget = 'chromium' | 'firefox';

export interface PackagingIdentityConfig {
  readonly identityMode: ExtensionIdentityMode;
  readonly chromiumPublicKey: string | undefined;
  readonly identityDescription: string;
}

export interface VelocityExtensionManifest {
  name: string;
  description: string;
  version: string;
  permissions: NonNullable<UserManifest['permissions']>;
  host_permissions: string[];
  key?: string;
  browser_specific_settings?: {
    gecko: {
      id: string;
      strict_min_version: string;
      data_collection_permissions: {
        required: Array<'none'>;
      };
    };
  };
}

export interface ValidateOutputManifestOptions {
  readonly target: ExtensionManifestTarget;
  readonly expectedVersion?: string;
  readonly expectedChromiumKey?: string | undefined;
}

export interface ReadAndValidateOutputManifestsOptions {
  readonly extensionRoot: string;
  readonly expectedVersion?: string;
  readonly expectedChromiumKey?: string | undefined;
  readonly readJsonFile?: (filePath: string) => unknown;
}

export interface ValidatedOutputManifestsResult {
  readonly chromiumManifestPath: string;
  readonly firefoxManifestPath: string;
  readonly chromiumManifest: Record<string, unknown>;
  readonly firefoxManifest: Record<string, unknown>;
}

export declare const EXTENSION_NAME: 'VelocityDM';
export declare const EXTENSION_DESCRIPTION: string;
export declare const EXTENSION_VERSION: '1.0.0';
export declare const EXTENSION_PERMISSIONS: readonly string[];
export declare const EXTENSION_HOST_PERMISSIONS: readonly string[];
export declare const FIREFOX_GECKO_ID: 'velocitydm@velocitydm.org';
export declare const FIREFOX_GECKO_STRICT_MIN_VERSION: '115.0';
export declare const FIREFOX_DATA_COLLECTION_REQUIRED: readonly ['none'];
export declare const IDENTITY_MODE_ENV_VAR: 'VELOCITYDM_EXTENSION_IDENTITY_MODE';
export declare const CHROMIUM_PUBLIC_KEY_ENV_VAR: 'VELOCITYDM_CHROMIUM_PUBLIC_KEY';
export declare const VALID_IDENTITY_MODES: readonly ['local', 'release', 'distributor'];
export declare const MIN_CHROMIUM_RSA_MODULUS_BITS: 2048;

export declare function isChromiumBrowserTarget(browser: string): boolean;
export declare function parseIdentityMode(rawMode: unknown): ExtensionIdentityMode;
export declare function describeIdentityMode(
  identityMode: ExtensionIdentityMode,
  hasChromiumPublicKey: boolean,
): string;
export declare function validateChromiumPublicKey(rawKey: unknown): string;
export declare function deriveChromiumExtensionId(rawKey: unknown): string;
export declare function resolvePackagingIdentityConfig(
  env?: Readonly<Record<string, string | undefined>>,
): PackagingIdentityConfig;
export declare function buildExtensionManifest(
  target: { readonly browser: string },
  env?: Readonly<Record<string, string | undefined>>,
): VelocityExtensionManifest;
export declare function validateOutputManifest(
  manifest: unknown,
  options: ValidateOutputManifestOptions,
): Record<string, unknown>;
export declare function readAndValidateOutputManifests(
  options: ReadAndValidateOutputManifestsOptions,
): ValidatedOutputManifestsResult;
