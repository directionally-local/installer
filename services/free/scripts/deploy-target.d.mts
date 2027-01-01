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
  /** ENG-1280: source sha of the last successful production deploy (verified ancestor of the target). */
  deployedBase?: string | null;
  /** Diff from deployedBase to the candidate target; used instead of `changed` when deployedBase is set. */
  pendingChanged?: readonly string[];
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
  /** True when the last-deployed-source lookup was attempted and failed; forces the full deploy. */
  deployedBaseUnknown?: boolean;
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
export interface LastDeployedSource {
  sha: string | null;
  runId: number | null;
  attempted: boolean;
  error: string | null;
}
/**
 * ENG-1280: source sha of the last successful production deploy (newest successful deploy-free.yml
 * run with a successful `prod` job), from the GitHub Actions API. sha null with attempted false
 * when the lookup cannot run (no GITHUB_TOKEN/GITHUB_REPOSITORY); attempted true with error set
 * when the API call failed (the caller forces the full deploy).
 */
export function lastDeployedSourceSha(options?: {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}): Promise<LastDeployedSource>;
export function runDeployTarget(options?: { cwd?: string; env?: Record<string, string | undefined> }): Promise<DeployDecision>;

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
