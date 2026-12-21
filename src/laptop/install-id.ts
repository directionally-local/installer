import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * ENG-889: the random id the install script writes (install.sh keep_install_id) and keeps for
 * dl's sign-in, so the funnel can join install_finished → cli_started → account_created →
 * key_created → first_request for one person. 16 random bytes as 32 lowercase hex characters;
 * it names the install, never the person: no hostname, IP, login or email.
 */

type Env = Record<string, string | undefined>;

/** The id's shape: 32 lowercase hex characters (install.sh writes the same). */
export const INSTALL_ID = /^[0-9a-f]{32}$/;

/** Where the install id lives: ${XDG_CONFIG_HOME:-~/.config}/directionallylocal/install-id. */
export function installIdPath(env: Env = process.env): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), ".config");
  return join(configHome, "directionallylocal", "install-id");
}

/** The saved install id, or undefined (none, unreadable, or not the right shape). Never throws. */
export async function readInstallId(env: Env = process.env, path: string = installIdPath(env)): Promise<string | undefined> {
  try {
    const id = (await readFile(path, "utf8")).trim();
    return INSTALL_ID.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The environment variable dl hands plain Autopilot: the install id, to send with its device sign-in. */
export const INSTALL_ID_ENV = "DL_INSTALL_ID";

/** The environment for plain Autopilot: DL_INSTALL_ID set to the id, or removed when there's none. */
export function withInstallId(env: NodeJS.ProcessEnv, installId: string | undefined): NodeJS.ProcessEnv {
  const { [INSTALL_ID_ENV]: _dropped, ...rest } = env;
  return installId ? { ...rest, [INSTALL_ID_ENV]: installId } : rest;
}
