export const STAGING_NAME: string;
export const STAGING_SITE_URL: string;
export const STAGING_STATUS_PROBE_ORIGIN: string;
export const STAGING_ROUTES: ReadonlyArray<{ pattern: string; zone_name: string }>;
export const DEFAULT_PROD_CONFIG: string;
export const DEFAULT_OUT: string;
export function stagingConfig(prod: Record<string, any>): Record<string, any>;
export function stagingConfigErrors(config: unknown): string[];
export function parseArgs(argv: string[]): { prod: string; out: string; help: boolean };
