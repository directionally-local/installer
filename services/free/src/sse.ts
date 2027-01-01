import { parseUsage, streamedOutputTokens, type Usage } from "./quota.js";
import { reportedCharge } from "./providers.js";
import { hostOf } from "./routing.js";

/**
 * Passes an OpenRouter server-sent-event stream through unchanged while reading the `usage`
 * object it sends in its last chunk. `onEnd` runs exactly once, before the stream closes, when
 * the upstream ends, fails, or the client goes away, so the reservation is always settled
 * while the request is still alive, with no work deferred past the response. The content is never kept: only the
 * usage counts, the host's name and whether the stream failed leave this function.
 */

export interface StreamOutcome {
  usage: Usage | undefined;
  /** The stream carried an `error` object, failed, or was cancelled before it finished. */
  errored: boolean;
  /**
   * The upstream's fault: an `error` object, a failed read, or an end without `[DONE]`. A
   * client going away is not.
   */
  upstreamFailed: boolean;
  /** The host that served the stream (its chunks' `provider` field), as a slug. */
  host: string | undefined;
  /** When the first chunk with content (text, reasoning or a tool call) passed, by `now`; undefined if none did. */
  firstContentAt: number | undefined;
  /** When the last chunk with content passed, by `now`; undefined if none did. */
  lastContentAt: number | undefined;
  /** Whether any content reached the client. */
  contentSent: boolean;
  /** The client cancelled the stream (the response body's cancel was called). */
  cancelled: boolean;
  /**
   * Output tokens the stream carried (text, reasoning and tool calls), counted from what passed
   * through (quota.ts streamedOutputTokens): what a stream that ends without usage is charged
   * for its output. 0 when no content passed.
   */
  outputTokens: number;
  /** Actual cash charge: Open Relay's `openrelay.cost_nano_usd` or OpenRouter's `usage.cost`; undefined when absent. */
  chargeUsd?: number;
  /** When the stream ended, by `now`. */
  endedAt?: number;
}

/** Whether a stream chunk carries content: text, reasoning or a tool call in any choice's delta. */
export function hasContent(parsed: unknown): boolean {
  const choices = (parsed as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices)) return false;
  return choices.some((choice) => {
    const delta = (choice as { delta?: Record<string, unknown> } | null)?.delta;
    if (!delta || typeof delta !== "object") return false;
    const text = (key: string) => typeof delta[key] === "string" && (delta[key] as string).length > 0;
    return text("content") || text("reasoning") || text("reasoning_content") || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0);
  });
}

/**
 * Characters of output in a chunk's deltas or a completion's messages: text, reasoning, and tool
 * calls' names and arguments. Only the count leaves this function.
 */
export function outputChars(parsed: unknown): number {
  const choices = (parsed as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices)) return 0;
  let total = 0;
  for (const choice of choices) {
    const part = (choice as { delta?: unknown; message?: unknown } | null);
    const fields = (part?.delta ?? part?.message) as Record<string, unknown> | undefined;
    if (!fields || typeof fields !== "object") continue;
    for (const key of ["content", "reasoning", "reasoning_content"]) if (typeof fields[key] === "string") total += (fields[key] as string).length;
    if (Array.isArray(fields.tool_calls)) {
      for (const call of fields.tool_calls) {
        const fn = (call as { function?: { name?: unknown; arguments?: unknown } } | null)?.function;
        if (typeof fn?.name === "string") total += fn.name.length;
        if (typeof fn?.arguments === "string") total += fn.arguments.length;
      }
    }
  }
  return total;
}

/**
 * The output text in a chunk's deltas or a completion's messages (text, reasoning, tool calls'
 * arguments), joined, for the degenerate-output check (degenerate.ts), which keeps only a verdict.
 */
export function outputText(parsed: unknown): string {
  const choices = (parsed as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices)) return "";
  let text = "";
  for (const choice of choices) {
    const part = (choice as { delta?: unknown; message?: unknown } | null);
    const fields = (part?.delta ?? part?.message) as Record<string, unknown> | undefined;
    if (!fields || typeof fields !== "object") continue;
    for (const key of ["reasoning_content", "reasoning", "content"]) if (typeof fields[key] === "string") text += fields[key] as string;
    if (Array.isArray(fields.tool_calls)) {
      for (const call of fields.tool_calls) {
        const args = (call as { function?: { arguments?: unknown } } | null)?.function?.arguments;
        if (typeof args === "string") text += args;
      }
    }
  }
  return text;
}

const MAX_LINE_BUFFER = 4 * 1024 * 1024;

export function meterStream(body: ReadableStream<Uint8Array>, onEnd: (outcome: StreamOutcome) => Promise<void>, now: () => number = () => Date.now(), usageParser: typeof parseUsage = parseUsage, onContent?: (firstContentAt: number, lastContentAt: number) => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let usage: Usage | undefined;
  let errored = false;
  let upstreamFailed = false;
  let done = false;
  let host: string | undefined;
  let firstContentAt: number | undefined;
  let lastContentAt: number | undefined;
  let chars = 0;
  let chunks = 0;
  let chargeUsd: number | undefined;
  let ended = false;
  let cancelled = false;

  const scan = (final: boolean) => {
    const lines = buffer.split("\n");
    buffer = final ? "" : (lines.pop() ?? "");
    if (buffer.length > MAX_LINE_BUFFER) buffer = "";
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") done = true;
      if (!data || data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data) as { usage?: unknown; error?: unknown };
        const found = usageParser(parsed.usage);
        if (found) usage = found;
        host ??= hostOf(parsed);
        chargeUsd = reportedCharge(parsed) ?? chargeUsd;
        if (hasContent(parsed)) {
          const t = now();
          firstContentAt ??= t;
          lastContentAt = t;
          chunks += 1;
          chars += outputChars(parsed);
          onContent?.(firstContentAt!, lastContentAt!);
        }
        if (parsed.error) {
          errored = true;
          upstreamFailed = true;
        }
      } catch {
        // A partial or non-JSON data line carries no usage.
      }
    }
  };

  const finish = async () => {
    if (ended) return;
    ended = true;
    await onEnd({ usage, errored, upstreamFailed, cancelled, host, firstContentAt, lastContentAt, contentSent: firstContentAt !== undefined, outputTokens: firstContentAt === undefined ? 0 : streamedOutputTokens(chars, chunks), ...(chargeUsd !== undefined ? { chargeUsd } : {}), endedAt: now() });
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (error) {
        errored = true;
        upstreamFailed = true;
        await finish();
        controller.error(error);
        return;
      }
      if (result.done) {
        buffer += decoder.decode();
        scan(true);
        if (!done) upstreamFailed = true;
        await finish();
        controller.close();
        return;
      }
      controller.enqueue(result.value);
      buffer += decoder.decode(result.value, { stream: true });
      scan(false);
    },
    async cancel(reason) {
      errored = true;
      cancelled = true;
      await finish();
      await reader.cancel(reason).catch(() => undefined);
    },
    // Read from upstream only as the client reads, so what is counted as streamed is what was
    // handed on, not a chunk read ahead that the client never took.
  }, { highWaterMark: 0 });
}

export interface CollectedChatStream {
  /** The assembled chat.completion body (when there was no stream error). */
  completion: Record<string, unknown>;
  usage: Usage | undefined;
  chargeUsd: number | undefined;
  host: string | undefined;
  /** The `error` object of an error chunk, if one arrived. */
  error: unknown;
  /** The stream carried an error object, or its read failed. */
  errored: boolean;
  /** The upstream's fault: an error, a failed read, or an end without [DONE]. */
  upstreamFailed: boolean;
  /** A finish reason or [DONE] was seen. */
  finished: boolean;
  firstContentAt: number | undefined;
  lastContentAt: number | undefined;
  endedAt: number;
  outputTokens: number;
  /** The first-content or idle limit hit; the stream was cancelled. */
  timedOut?: "first-content" | "idle";
}

/**
 * ENG-1036: buffers one chat-completions SSE stream into a single chat.completion, for a non-stream
 * client of an upstream we asked to stream. Accumulates deltas per choice (content, reasoning,
 * refusal, tool calls), the last usage object and reported cost. `firstContentMs` bounds the wait
 * for the first visible content (non-empty content or a tool call) from the start; `idleMs` bounds
 * a gap without progress. On timeout the stream is cancelled and timedOut is set.
 */
export async function collectChatStream(
  body: ReadableStream<Uint8Array>,
  options: { firstContentMs?: number; idleMs?: number; now?: () => number; usageParser?: typeof parseUsage; fallbackModel?: string; fallbackCreated?: number } = {},
): Promise<CollectedChatStream> {
  const now = options.now ?? (() => Date.now());
  const usageParser = options.usageParser ?? parseUsage;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const startedAt = now();
  let buffer = "";
  let id = "";
  let model = "";
  let created: number | undefined;
  let rawUsage: Record<string, unknown> | undefined;
  let usage: Usage | undefined;
  let chargeUsd: number | undefined;
  let host: string | undefined;
  let error: unknown;
  let errored = false;
  let done = false;
  let sawFinish = false;
  let firstContentAt: number | undefined;
  let lastContentAt: number | undefined;
  let chunks = 0;
  let chars = 0;
  let lastProgressAt = startedAt;
  let endedAt = 0;
  let timedOut: "first-content" | "idle" | undefined;
  interface ChoiceState { role: string; content: string; reasoningContent: string; reasoning: string; refusal: string; finishReason: string | undefined; toolCalls: Map<number, { id: string; type: string; name: string; arguments: string }> }
  const choices = new Map<number, ChoiceState>();
  const choiceOf = (index: number): ChoiceState => {
    let state = choices.get(index);
    if (!state) {
      state = { role: "assistant", content: "", reasoningContent: "", reasoning: "", refusal: "", finishReason: undefined, toolCalls: new Map() };
      choices.set(index, state);
    }
    return state;
  };

  const scan = (final: boolean) => {
    const lines = buffer.split("\n");
    buffer = final ? "" : (lines.pop() ?? "");
    if (buffer.length > MAX_LINE_BUFFER) buffer = "";
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      if (data === "[DONE]") { done = true; lastProgressAt = now(); continue; }
      let parsed: Record<string, unknown>;
      try {
        const value = JSON.parse(data) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        parsed = value as Record<string, unknown>;
      } catch { continue; }
      let progressed = false;
      if (typeof parsed.id === "string" && !id) id = parsed.id;
      if (typeof parsed.model === "string" && !model) model = parsed.model;
      if (typeof parsed.created === "number" && created === undefined) created = parsed.created;
      const found = usageParser(parsed.usage);
      if (found) { usage = found; progressed = true; }
      if (parsed.usage && typeof parsed.usage === "object") rawUsage = parsed.usage as Record<string, unknown>;
      host ??= hostOf(parsed);
      chargeUsd = reportedCharge(parsed) ?? chargeUsd;
      if (parsed.error) { errored = true; error = parsed.error; progressed = true; }
      if (hasContent(parsed)) {
        const t = now();
        firstContentAt ??= t;
        lastContentAt = t;
        chunks += 1;
        chars += outputChars(parsed);
        progressed = true;
      }
      const list = parsed.choices;
      if (Array.isArray(list)) {
        for (const choice of list) {
          if (!choice || typeof choice !== "object") continue;
          const c = choice as Record<string, unknown>;
          const state = choiceOf(typeof c.index === "number" ? c.index : 0);
          if (typeof c.finish_reason === "string") { state.finishReason = c.finish_reason; sawFinish = true; progressed = true; }
          const d = c.delta && typeof c.delta === "object" ? (c.delta as Record<string, unknown>) : undefined;
          if (!d) continue;
          if (typeof d.role === "string") state.role = d.role;
          if (typeof d.content === "string" && d.content.length > 0) state.content += d.content;
          if (typeof d.reasoning_content === "string" && d.reasoning_content.length > 0) state.reasoningContent += d.reasoning_content;
          if (typeof d.reasoning === "string" && d.reasoning.length > 0) state.reasoning += d.reasoning;
          if (typeof d.refusal === "string" && d.refusal.length > 0) state.refusal += d.refusal;
          if (Array.isArray(d.tool_calls) && d.tool_calls.length > 0) {
            for (const item of d.tool_calls) {
              if (!item || typeof item !== "object") continue;
              const call = item as Record<string, unknown>;
              const pos = typeof call.index === "number" ? call.index : 0;
              const entry = state.toolCalls.get(pos) ?? { id: "", type: "function", name: "", arguments: "" };
              state.toolCalls.set(pos, entry);
              if (typeof call.id === "string" && call.id) entry.id = call.id;
              if (typeof call.type === "string" && call.type) entry.type = call.type;
              const fn = call.function && typeof call.function === "object" ? (call.function as Record<string, unknown>) : undefined;
              if (fn && typeof fn.name === "string" && fn.name) entry.name += fn.name;
              if (fn && typeof fn.arguments === "string" && fn.arguments) entry.arguments += fn.arguments;
            }
          }
        }
      }
      if (progressed) lastProgressAt = now();
    }
  };

  try {
    while (timedOut === undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let reason: "first-content" | "idle" | undefined;
      let timeout: Promise<"timeout"> | undefined;
      const deadlines: Array<{ at: number; reason: "first-content" | "idle" }> = [];
      // ENG-1036: the first-content limit bounds a stream that has produced nothing at all yet;
      // reasoning deltas count as progress (hasContent), as the streaming guard lets them through.
      if (options.firstContentMs !== undefined && firstContentAt === undefined) deadlines.push({ at: startedAt + options.firstContentMs, reason: "first-content" });
      if (options.idleMs !== undefined) deadlines.push({ at: lastProgressAt + options.idleMs, reason: "idle" });
      if (deadlines.length > 0) {
        deadlines.sort((a, b) => a.at - b.at);
        const next = deadlines[0]!;
        reason = next.reason;
        const delay = Math.max(0, next.at - now());
        timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), delay); });
      }
      const result = await Promise.race(timeout ? [reader.read(), timeout] : [reader.read()]);
      if (timer !== undefined) clearTimeout(timer);
      if (result === "timeout") {
        timedOut = reason;
        void reader.cancel(timedOut).catch(() => undefined);
        break;
      }
      if (result.done) {
        buffer += decoder.decode();
        scan(true);
        endedAt = now();
        break;
      }
      buffer += decoder.decode(result.value, { stream: true });
      scan(false);
    }
  } catch {
    errored = true;
    endedAt = now();
  }
  if (!endedAt) endedAt = now();
  const assembled: Record<string, unknown>[] = [...choices.entries()].sort((a, b) => a[0] - b[0]).map(([index, state]) => {
    const toolCalls = [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => ({ id: call.id, type: call.type || "function", function: { name: call.name, arguments: call.arguments } }));
    const message: Record<string, unknown> = { role: state.role || "assistant" };
    message.content = state.content.length > 0 ? state.content : toolCalls.length > 0 ? null : "";
    if (state.reasoningContent) message.reasoning_content = state.reasoningContent;
    if (state.reasoning) message.reasoning = state.reasoning;
    if (state.refusal) message.refusal = state.refusal;
    if (toolCalls.length > 0) message.tool_calls = toolCalls;
    return { index, message, finish_reason: state.finishReason ?? "stop" };
  });
  const completion: Record<string, unknown> = {
    id,
    object: "chat.completion",
    created: created ?? options.fallbackCreated ?? 0,
    model: model || options.fallbackModel || "",
    choices: assembled,
    ...(rawUsage !== undefined ? { usage: rawUsage } : {}),
  };
  return {
    completion,
    usage,
    chargeUsd,
    host,
    error,
    errored: errored || timedOut !== undefined,
    upstreamFailed: errored || !done || timedOut !== undefined,
    finished: done || sawFinish,
    firstContentAt,
    lastContentAt,
    endedAt,
    outputTokens: firstContentAt === undefined ? 0 : streamedOutputTokens(chars, chunks),
    ...(timedOut !== undefined ? { timedOut } : {}),
  };
}
