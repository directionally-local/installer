export const ISSUER: string;
export const SUBKEY_SALT: string;
export const SUBKEY_INFO: string;
export const ADMIN_TTL_SECONDS: number;
export function jwtSigningKey(signingKey: string): Buffer;
export function signAdminToken(input: { signingKey: string; githubId: number | string; login: string; nowSeconds?: number; ttlSeconds?: number; sid?: string }): string;
export function parseArgs(argv: string[]): { out: string; keyEnv: string; idEnv: string; loginEnv: string; help: boolean };
