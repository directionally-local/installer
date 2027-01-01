export const STAGING_NAME: string;
export const STAGING_SITE_URL: string;
export const STAGING_STATUS_PROBE_ORIGIN: string;
export const STAGING_SIGNIN_EMAIL_CAPTURE: string;
/** ENG-1204: staging's dl-test heartbeat watcher stays off (its 2-minute cron never posts real alerts). */
export const STAGING_HEARTBEAT_WATCH: string;
export const STAGING_TEST_EMAIL_ALLOWLIST: string;
export const STAGING_ANALYTICS_R2_BUCKET: string;
export const STAGING_ROUTES: ReadonlyArray<{ pattern: string; zone_name: string }>;
export const DEFAULT_PROD_CONFIG: string;
export const DEFAULT_OUT: string;
export function stagingConfig(prod: Record<string, any>): Record<string, any>;
export function stagingConfigErrors(config: unknown): string[];
export function parseArgs(argv: string[]): { prod: string; out: string; help: boolean };
