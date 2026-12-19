export const REQUIRED_CI_VARS: readonly string[];
export const PROD_OPTIONAL_CI_VARS: readonly string[];
export const REQUIRED_CI_ONE_OF: readonly (readonly string[])[];
export const REQUIRED_WORKER_SECRETS: readonly string[];
export function ciPreflightErrors(env?: Record<string, string | undefined>, options?: { allowNoAdmin?: boolean }): string[];
export function ciPreflightWarnings(env?: Record<string, string | undefined>, options?: { allowNoAdmin?: boolean }): string[];
export function workerSecretErrors(secrets: unknown, required?: readonly string[]): string[];
export function parseArgs(argv: string[]): { ci: boolean; worker: boolean; config: string; help: boolean; allowNoAdmin: boolean };
