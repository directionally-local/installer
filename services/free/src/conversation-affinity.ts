/**
 * ENG-815 cache-aware routing: conversation identity for provider affinity.
 *
 * A conversation is the same account asking the same model the same prompt prefix: the system
 * prompt and first user turns stay byte-identical while later turns grow, so hashing a bounded
 * start of the message list yields one stable opaque key per conversation. The prompt text is
 * never stored or logged; only the hash key and the provider that last served it live in the
 * Directory object (`conversation_provider`, `conversation_switches`).
 */

import { sha256Hex } from "../../shared/src/auth.js";

/** How many characters of the opening messages form the conversation's prompt prefix. */
export const CONVERSATION_PREFIX_CHARS = 8000;

/**
 * Why a request was served away from the conversation's home provider:
 * - cooldown: home is in error cooldown; the backup serves this request only and home stays;
 * - not_ready: home is genuinely unavailable (paused, out of credit/week cap, not listed);
 * - floor: home is flagged below its tier floor;
 * - rank: free-tier cash exclusion (home is a cash provider while a prepaid one qualifies).
 */
export type ConversationSwitchReason = "cooldown" | "not_ready" | "floor" | "rank";

/** What a settle records for a conversation: the provider that served it and whether affinity may move there. */
export interface ConversationServe {
  key: string;
  model: string;
  tier: string;
  provider: string;
  /** False on a failover or cooldown substitution: the request is served by the backup and home stays. */
  allowMove: boolean;
  reason: ConversationSwitchReason;
  /** ENG-1038: the last successful serve's cached share of prompt tokens (0-1), when known. */
  cacheShare?: number | null;
}

function messageContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * The fixed opening text of a chat body: every message before the first user turn (the system
 * prompt, if any) plus that first user message. Later turns never enter the prefix, so the key
 * is stable as the conversation grows. Bounded to `maxChars`; undefined when there is none.
 */
export function conversationPrefixText(body: Record<string, unknown>, maxChars = CONVERSATION_PREFIX_CHARS): string | undefined {
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const parts: string[] = [];
  let total = 0;
  for (const raw of messages) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const message = raw as Record<string, unknown>;
    const role = typeof message.role === "string" ? message.role : "";
    const content = messageContent(message.content);
    if (content.length === 0) continue;
    const piece = `${role}:${content}`;
    if (total + piece.length >= maxChars) {
      parts.push(piece.slice(0, Math.max(0, maxChars - total)));
      total = maxChars;
      break;
    }
    parts.push(piece);
    total += piece.length;
    if (role === "user") break;
  }
  if (parts.length === 0) return undefined;
  return parts.join("\n").slice(0, maxChars);
}

/** The opaque conversation key: account + model + prompt-prefix hash. */
export async function conversationKeyFor(githubId: number, modelId: string, body: Record<string, unknown>): Promise<string | undefined> {
  if (!Number.isSafeInteger(githubId) || githubId <= 0) return undefined;
  const prefix = conversationPrefixText(body);
  if (prefix === undefined) return undefined;
  return sha256Hex(`conv:${githubId}:${modelId}:${prefix}`);
}
