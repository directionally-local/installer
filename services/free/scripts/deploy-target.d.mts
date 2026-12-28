export const DEPLOY_PATH_PATTERN: string;
export function pathTouchesDeploy(file: string): boolean;
export function anyTouchesDeploy(files: readonly string[]): boolean;
export interface ChooseTargetInput {
  eventName?: string;
  head: string;
  tip?: string | null;
  headParent?: string | null;
  headIsAncestor?: boolean;
  newerChanged?: readonly string[];
  changed?: readonly string[];
}
export interface TargetChoice {
  target: string;
  base: string | null;
  run: boolean;
  skip: boolean;
  fatal: boolean;
  reason: string;
  log: string[];
}
export function chooseTarget(input: ChooseTargetInput): TargetChoice;
export interface DecideDeployInput extends ChooseTargetInput {
  fullDeployInput?: string;
  targetMessage?: string;
  migrationsChanged?: boolean | null;
  /** Durable Object RPC method changed between base and target; null = unknown (full deploy); undefined = false. */
  doMethodsChanged?: boolean | null;
}
export interface DeployDecision {
  run: boolean;
  target: string;
  migrations: boolean;
  base: string | null;
  skip: boolean;
  fatal: boolean;
  reason: string;
  log: string[];
}
export function decideDeploy(input: DecideDeployInput): DeployDecision;
export function runDeployTarget(options?: { cwd?: string; env?: Record<string, string | undefined> }): DeployDecision;

/** Public RPC method signatures of a DO class: { [name]: "name(params): returnType" } sorted; null when unknown. */
export function durableObjectMethods(source: string, className: string): Record<string, string> | null;
/**
 * Whether any Durable Object class's public RPC methods changed between baseRev and targetRev
 * (read from git in cwd; classNames defaults to the wrangler config's durable_objects.bindings
 * at targetRev). null when unknown (forces the full deploy); details names each class and the
 * added, removed or changed methods.
 */
export function doMethodsChangedAt(
  cwd: string,
  baseRev: string | null | undefined,
  targetRev: string | null | undefined,
  classNames?: readonly string[] | null,
): { changed: boolean; details: string[] } | null;
