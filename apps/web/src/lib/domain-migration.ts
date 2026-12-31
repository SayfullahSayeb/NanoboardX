export const LEGACY_APP_HOST = "nanoboard.pages.dev";
export const NEW_APP_URL = "https://sayfullahsayeb.github.io/Nanoboard-X/";
export const DOMAIN_MIGRATION_DISMISS_KEY =
  "nanoboard-x:domain-migration-dismissed";

export function shouldShowDomainMigrationBanner(hostname: string): boolean {
  return hostname.toLowerCase() === LEGACY_APP_HOST;
}
