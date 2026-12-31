/**
 * Tool keys: dl's free tokens in any OpenAI- or Anthropic-compatible tool (Cursor, Cline, Roo,
 * Kilo, Continue, Zed, Aider, OpenCode…). A tool key is a `dlk_` key of kind "tool"
 * (account-object.ts KEY_KINDS) that a person makes with `dl api-key` (POST /v1/keys
 * {name, kind: "tool"}) and pastes into the tool with one of the base URLs:
 *
 *   OpenAI-style tools     <service>/v1             (POST /v1/chat/completions, GET /v1/models)
 *   Anthropic-style tools  <service>/anthropic      (POST /anthropic/v1/messages; DeepSeek answers)
 *
 * Who may make one: any account in good standing, the people the sign-up checks gave free
 * tokens to (not blocked or suspended, not below the bar with no free tokens). What a tool key
 * gets is what another coding agent dl launches gets: the same weekly allowance, on the share
 * other agents may use (`otherHarnessShare`); every model but GPT-6 (Autopilot only while
 * `gpt6Clients` is "autopilot"); and every guard (moderation, the allocator, account-pooling
 * routers, the caps, blocks). It is never refused as dl_only. Each key has its own rate limit
 * (`toolKeyRequestsPerMinute`) under the person's; `toolKeys` off refuses them all.
 *
 * Which tool sent a request is read, first, from dl's own `x-dl-harness` header when it names a
 * known dl agent (dl pi and dl codex set it), and otherwise from its User-Agent (and the
 * `X-Title`/`HTTP-Referer` headers OpenRouter-style clients send). It is kept as the request's
 * client, `tool:<name>`, so usage and refusals show which tools people use. An unknown client's
 * tool is `tool:other/<token>` where <token> is a short normalized product token (lowercased
 * letters, digits, ".", "_", "-", at most 24 characters), never the header as sent. A
 * library-shaped request (openai-sdk, ai-sdk, node, …) that carries an X-Title gets
 * `tool:<library>/<title-token>` so the admin tool report can show which app is behind the
 * library's User-Agent. Names only: a short normalized product token, never the header as sent.
 *
 * The common `tool:other/<token>` clients seen in /admin/tool-usage after 22 Dec are named here
 * as real agents: hermes (Hermes Agent), workbuddy, axonhub and manescode. Browsers (mozilla) and
 * HTTP libraries (go-http-client) stay `other/<token>` and do not count as coding agents.
 */

/** Known tools, in the order they are tested; the first match names the request. */
const TOOLS: ReadonlyArray<readonly [name: string, pattern: RegExp]> = [
  ["autopilot", /autopilot/i],
  ["t3", /t3[ -]?code|^t3\//i],
  ["zcode", /^zcode\b/i],
  ["cursor", /cursor/i],
  ["kilo", /kilo/i],
  ["roo", /roo[-_ ]?(code|cline)|roocode/i],
  ["cline", /cline/i],
  ["continue", /continue/i],
  ["zed", /\bzed\b|zed\.dev/i],
  ["aider", /aider/i],
  ["opencode", /opencode/i],
  ["claude-code", /claude-cli|claude-code|claude code/i],
  ["claude", /^claude\//i],
  ["codex", /codex/i],
  ["grok", /grok/i],
  ["goose", /goose/i],
  ["crush", /crush/i],
  ["openhands", /openhands/i],
  ["windsurf", /windsurf|codeium/i],
  ["jetbrains", /jetbrains|intellij/i],
  ["qwen", /qwen/i],
  ["kimi", /kimi/i],
  ["copilot", /copilot/i],
  ["gemini", /gemini/i],
  ["omp", /\bomp\b|oh[-_ ]my[-_ ]pi/i],
  ["pi", /\bpi\b|\bpi[-_]?(agent|cli)\b/i],
  ["deepseek-harness", /deepseek[-_ ]?harness/i],
  ["hermes", /hermes[-_ ]?agent|\bhermes\b/i],
  ["workbuddy", /workbuddy|work[-_ ]?buddy/i],
  ["axonhub", /axonhub/i],
  ["manescode", /manescode/i],
  ["minimax-code", /minimax/i],
  ["ai-sdk", /\bai-sdk\b/i],
  ["litellm", /litellm/i],
  ["langchain", /langchain/i],
  ["openai-sdk", /^openai\//i],
  ["anthropic-sdk", /^anthropic\//i],
  ["curl", /^curl\//i],
  ["python", /python|aiohttp|httpx/i],
  ["node", /node|undici|axios/i],
];

/** Library-shaped tools: a User-Agent that names a library, where an X-Title can name the app behind it. */
const LIBRARY_TOOLS = new Set(["ai-sdk", "litellm", "langchain", "openai-sdk", "anthropic-sdk", "curl", "python", "node"]);

/**
 * dl's own agents, which say who they are with dl's `x-dl-harness` header (dl pi and dl codex set
 * it on every request). One list, here, so this file and agent-picks.ts (router tracking) name
 * them the same way.
 */
export const HARNESS_HINTS: ReadonlySet<string> = new Set(["autopilot", "claude-code", "opencode", "pi", "codex", "grok", "cline", "t3", "crush"]);

/** dl's `x-dl-harness` hint, lowercased, when it names a known dl agent; anything else is ignored. */
export function harnessHint(headers: Headers): string | undefined {
  const hint = headers.get("x-dl-harness")?.trim().toLowerCase();
  return hint !== undefined && HARNESS_HINTS.has(hint) ? hint : undefined;
}

export const TOOL_CLIENT_PREFIX = "tool:";

/** The tool a request came from, as a short name ("other" when none is known). */
export function toolName(headers: Headers): string {
  // dl's own agents say who they are (dl pi sends `openai/...` too): trust that ahead of the guess.
  const hint = harnessHint(headers);
  if (hint !== undefined) return hint;
  const seen = [headers.get("x-title"), headers.get("http-referer"), headers.get("user-agent")].filter((value): value is string => Boolean(value));
  for (const value of seen) {
    for (const [name, pattern] of TOOLS) if (pattern.test(value.slice(0, 300))) return name;
  }
  return "other";
}

/**
 * A short normalized product token from the `x-title` header (never the header as sent): trimmed,
 * lowercased, at most 24 chars of [a-z0-9._-]; undefined when missing or shorter than 2 chars.
 */
export function titleToken(headers: Headers): string | undefined {
  const title = headers.get("x-title")?.trim().toLowerCase();
  if (!title) return undefined;
  const token = title
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 24)
    .replace(/[-._]+$/g, "");
  return token.length >= 2 ? token : undefined;
}

/**
 * A short normalized product token for an unknown client (never the header as sent): from `x-title`
 * when it has one, else the first token of the `user-agent`, at most 24 chars of [a-z0-9._-].
 */
export function unknownToolToken(headers: Headers): string | undefined {
  const title = titleToken(headers);
  if (title !== undefined) return title;
  const userAgent = headers.get("user-agent");
  if (userAgent) {
    const token = (userAgent.split(/[\s/;:()]/, 1)[0] ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "")
      .slice(0, 24)
      .replace(/[-._]+$/g, "");
    if (token.length >= 2) return token;
  }
  return undefined;
}

/**
 * The tool a request came from: a known name; `other/<token>` for an unknown client; or
 * `<library>/<title-token>` for a library-shaped request that carries an X-Title, so the admin
 * tool report can show which app is behind the library's User-Agent.
 */
export function toolLabel(headers: Headers): string {
  const name = toolName(headers);
  if (name === "other") {
    const token = unknownToolToken(headers);
    return token === undefined ? "other" : `other/${token}`;
  }
  if (LIBRARY_TOOLS.has(name)) {
    const title = titleToken(headers);
    if (title !== undefined && title !== name) return `${name}/${title}`;
  }
  return name;
}

/** The client recorded on a tool key's requests: `tool:<label>`. */
export function toolClient(headers: Headers): `tool:${string}` {
  return `tool:${toolLabel(headers)}`;
}

export const TOOL_KEYS_OFF_MESSAGE = "API keys for other tools are turned off on the free tier for now. Use your own provider key in that tool.";
export const TOOL_KEY_NOT_HERE_MESSAGE = "This is an API key for other tools: it works on /v1/chat/completions, /v1/models, /v1/me and /anthropic/v1/messages only.";
export const TOOL_KEYS_UNAVAILABLE_MESSAGE =
  "API keys for other tools are for accounts with free tokens. This account has none right now: run dl to see why, or type /request in dl to ask for access.";

/** A tool key's share of the allowance is used up (402 harness_limit, as other agents get). */
export function toolLimitMessage(share: number, resetsAt: string | undefined, plan: "free" | "pro" = "free"): string {
  const part = share >= 1 ? "all" : share <= 0 ? "none" : share === 0.5 ? "half" : `${Math.round(share * 100)}%`;
  const when = resetsAt ? ` It resets at ${resetsAt}.` : "";
  const allowance = plan === "pro" ? "Pro" : "free";
  return `Other tools on a dl API key get ${part} of your ${allowance} allowance, and that part is used up.${when}`;
}

/**
 * A refusal written for Autopilot, reworded for a tool on a dl API key: dl's slash commands are
 * typed in dl, and the model is picked in the tool.
 */
export function forTool(message: string): string {
  return message
    .replace(/: \/upgrade$/, ": run dl and type /upgrade")
    .replace(/Type \/request in dl/g, "Run dl and type /request")
    .replace(/switch with \/model, or get dl Pro\./, "pick it in the tool's model setting, or get dl Pro: run dl and type /upgrade.")
    .replace(/switch with \/model\./, "pick it in the tool's model setting.")
    .replace(/use your own key: \/provider\./, "use your own provider key in the tool.");
}
