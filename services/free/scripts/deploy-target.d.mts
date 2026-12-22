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
