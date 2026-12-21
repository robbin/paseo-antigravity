export const DEFAULT_PROVIDER_ID = "better-paseo-antigravity";
export const CUSTOM_PREFIX = `${DEFAULT_PROVIDER_ID}-`;

export function isOwnedProviderId(providerId: string): boolean {
  return providerId === DEFAULT_PROVIDER_ID || providerId.startsWith(CUSTOM_PREFIX);
}
