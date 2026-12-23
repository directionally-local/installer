export function parseArgs(argv: string[]): {
  config: string;
  stateFile?: string;
  record: boolean;
  rollback: boolean;
  noSlack: boolean;
  help: boolean;
};
export function readConfig(env?: Record<string, string | undefined>, args?: ReturnType<typeof parseArgs>): {
  config: string;
  wrangler: string;
  stateFile: string;
  slackWebhook: string;
  noSlack: boolean;
  accountId: string;
  apiToken: string;
};
export function recordStagingBaseline(
  config: {
    config: string;
    wrangler: string;
    stateFile: string;
    slackWebhook: string;
    noSlack: boolean;
    accountId?: string;
    apiToken?: string;
  },
  deps?: Record<string, any>,
): Promise<{ ok: boolean; previousVersionId?: string | null; error?: string }>;
export function runStagingRollback(
  config: {
    config: string;
    wrangler: string;
    stateFile: string;
    slackWebhook: string;
    noSlack: boolean;
    accountId?: string;
    apiToken?: string;
  },
  deps?: Record<string, any>,
): Promise<{ ok: boolean; rolledBack: boolean; error?: string }>;
