/**
 * Degenerate output from an upstream: a model that streams its own special tokens
 * (`<|place_holder_mm_span_0442|>` over and over, seen live from Open Relay's DeepSeek V4.1 Flash
 * on 27 Nov 2026 for tens of thousands of tokens with no tool call) or one short piece of text
 * repeated without end. Such a turn never finishes usefully: the agent sits on "Reasoning…" while
 * the person's allowance and our credit pay for junk.
 *
 * `guardStream` reads the head of a stream before anything reaches the client, so a stream that
 * starts degenerate can be dropped and the turn retried on the next upstream; past the head it
 * keeps watching and cuts the stream with an error the moment it degenerates. Only counts and the
 * reason leave this module, never the text.
 */

import { hasContent, outputText } from "./sse.js";

export type DegenerateReason = "special_tokens" | "repetition";

export interface DegenerateInfo {
  reason: DegenerateReason;
  /** Characters of output (text, reasoning, tool calls) the upstream had sent when it was caught. */
  outputChars: number;
}

/**
 * A model's control token as text: `<|…|>`, or DeepSeek's full-width `<｜…｜>`. Legitimate output
 * can mention one (a chat template, a tokenizer test), so one alone never counts: see `degenerate`.
 */
const SPECIAL_TOKEN = /<[|｜][^|｜<>\s]{1,64}[|｜]>/g;
/** How much recent output is judged at once. */
const WINDOW = 4096;
/** Special tokens in the window, and their share of it, that make it junk rather than a mention. */
const MIN_SPECIAL_TOKENS = 8;
const MIN_SPECIAL_SHARE = 0.5;
/** A run this long of one piece of text (up to MAX_PERIOD characters) repeated is junk. */
const REPEAT_RUN = 2048;
const MAX_PERIOD = 64;
/**
 * Output read before the first byte goes to the client. Junk shows from the first token in every
 * case seen (8 special tokens is about 230 characters), so 512 catches it while delaying a good
 * stream's first visible text by only a fraction of a second.
 */
export const HEAD_CHARS = 512;
/** A head with this many bytes and still too little output (only empty chunks) is let through as it is. */
const HEAD_MAX_BYTES = 256 * 1024;
/**
 * The longest the head is held back for a stream that has not produced reasoning yet: a model
 * that thinks quietly before its first token (or an upstream that goes silent) still gets its
 * response to the client, which can then give up and cancel; that stream is watched as it passes
 * instead (no retry, but cut on junk). Once reasoning deltas arrive in `"no-visible"` mode,
 * `REASONING_HOLD_MS` caps the hold instead.
 */
export const HEAD_WAIT_MS = 3_000;
/**
 * How long a reasoning-only head is held back before it is passed to the client (ENG-922); data
 * point: over 24 h 140/56,941 attempts outside a spike ended with no visible content, 34% ended
 * within 500 ms of headers and 86% within 1 s, so this is the cap on holding reasoning before the
 * client sees it; empty/truncated failover still applies to streams that finish with no visible
 * content inside the hold.
 */
export const REASONING_HOLD_MS = 500;
/**
 * Autoloops only (ENG-378): the longest the head may wait for visible content (text or a tool
 * call) after the caller asked for reasoning. It still buffers past HEAD_CHARS until visible
 * content, finish_reason, `[DONE]`/end or the byte cap, but a stream that only sends reasoning
 * deltas (or stalls after them) is cancelled at this deadline and reported as a timeout, so the
 * turn can fail fast and retry elsewhere. A normal reasoning response that reaches visible
 * content within the window is left alone.
 */
export const EMPTY_VISIBLE_WAIT_MS = 60_000;
/** Default maximum gap with no stream progress after headers before the upstream is cancelled. */
export const STREAM_IDLE_TIMEOUT_MS = 60_000;
/**
 * Default maximum time from stream start to visible content or finish when the head had none.
 * A high safety net only (0 disables it): reasoning streams that make progress are bounded by the
 * idle timeout instead.
 */
export const STREAM_VISIBLE_TIMEOUT_MS = 600_000;
/** The user-facing sentence a stream cut for a timeout ends with. */
export const STREAM_TIMEOUT_ERROR_MESSAGE = "Our model provider stopped responding, so the response was stopped. Try again.";
export type StreamTimeoutReason = "idle" | "no_visible_content";
export interface StreamTimeoutInfo {
  reason: StreamTimeoutReason;
  outputChars: number;
}

/** Why `text` (recent output) is degenerate, or undefined when it isn't. */
export function degenerate(text: string): DegenerateReason | undefined {
  const window = text.length > WINDOW ? text.slice(-WINDOW) : text;
  let count = 0;
  let chars = 0;
  for (const match of window.matchAll(SPECIAL_TOKEN)) {
    count += 1;
    chars += match[0].length;
  }
  if (count >= MIN_SPECIAL_TOKENS && chars >= window.length * MIN_SPECIAL_SHARE) return "special_tokens";
  if (window.length >= REPEAT_RUN && repeats(window.slice(-REPEAT_RUN))) return "repetition";
  return undefined;
}

/** Whether `run` is one piece of at most MAX_PERIOD characters repeated. */
function repeats(run: string): boolean {
  for (let period = 1; period <= MAX_PERIOD; period += 1) {
    let same = true;
    for (let index = period; index < run.length; index += 1) {
      if (run.charCodeAt(index) !== run.charCodeAt(index - period)) {
        same = false;
        break;
      }
    }
    if (same) return true;
  }
  return false;
}

/** Recent output of one stream, judged as it grows. */
export class DegenerateWatch {
  #tail = "";
  #chars = 0;
  #caught: DegenerateInfo | undefined;

  /** Adds output; the verdict once it is degenerate (and from then on). */
  push(text: string): DegenerateInfo | undefined {
    if (this.#caught || text.length === 0) return this.#caught;
    this.#chars += text.length;
    this.#tail = (this.#tail + text).slice(-WINDOW);
    const reason = degenerate(this.#tail);
    if (reason) this.#caught = { reason, outputChars: this.#chars };
    return this.#caught;
  }

  get chars(): number {
    return this.#chars;
  }
}

/**
 * Reads SSE `data:` lines out of byte chunks and hands each chunk's output text to `onText`.
 *
 * The idle timer resets only on real token progress: a parsed data chunk with content,
 * reasoning/reasoning_content, tool_calls, finish_reason, usage, `[DONE]`, or an error — exactly
 * what `push` returns true for. SSE comment lines (`:`), blank lines and role-only deltas do NOT
 * reset it, on purpose: a provider that sends keepalives with no token progress is treated as
 * stalled and cut at the idle timeout.
 */
class SseText {
  #decoder = new TextDecoder();
  #buffer = "";
  /** The stream said it is finished: a finish reason, usage, or `[DONE]`. */
  finished = false;
  /** The last finish_reason seen, if any. */
  finishReason: string | undefined;
  /** Whether any visible assistant content was emitted (non-empty content or tool_calls; reasoning does not count). */
  hasVisibleContent = false;
  /** Whether any reasoning delta was emitted (non-empty reasoning_content or reasoning). */
  hasReasoning = false;

  constructor(private readonly onText: (text: string) => void) {}

  push(bytes: Uint8Array | undefined): boolean {
    this.#buffer += bytes ? this.#decoder.decode(bytes, { stream: true }) : this.#decoder.decode();
    const lines = this.#buffer.split("\n");
    this.#buffer = bytes ? (lines.pop() ?? "") : "";
    // A line this long without a newline isn't SSE worth reading; drop it rather than grow.
    if (this.#buffer.length > HEAD_MAX_BYTES * 4) this.#buffer = "";
    let progressed = false;
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") {
        this.finished = true;
        progressed = true;
        continue;
      }
      if (!data) continue;
      let parsed: { choices?: Array<{ delta?: Record<string, unknown>; finish_reason?: unknown }>; usage?: unknown; error?: unknown } | undefined;
      try {
        parsed = JSON.parse(data) as typeof parsed;
      } catch {
        continue;
      }
      if (hasContent(parsed) || parsed?.error) progressed = true;
      const text = outputText(parsed);
      if (text) this.onText(text);
      const choices = parsed?.choices;
      if (Array.isArray(choices)) {
        for (const choice of choices) {
          const delta = choice?.delta;
          if (delta) {
            if (typeof delta.content === "string" && delta.content.length > 0) this.hasVisibleContent = true;
            if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) this.hasVisibleContent = true;
            if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) this.hasReasoning = true;
            if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) this.hasReasoning = true;
          }
          if (typeof choice?.finish_reason === "string") {
            this.finishReason = choice.finish_reason;
            this.finished = true;
            progressed = true;
          }
        }
      }
      if (parsed?.usage) {
        this.finished = true;
        progressed = true;
      }
    }
    return progressed;
  }
}

/** The SSE event a cut stream ends with: an OpenAI-style error, then `[DONE]`. */
export const DEGENERATE_ERROR_MESSAGE = "The model started repeating junk instead of answering, so the response was stopped. Try again.";
/** The code of dl's own stream error chunk (the degeneracy cut); its message is dl's, not an upstream's. */
export const DEGENERATE_ERROR_CODE = "degenerate_stream";
const cutEvent = (): Uint8Array =>
  new TextEncoder().encode(`data: ${JSON.stringify({ error: { message: DEGENERATE_ERROR_MESSAGE, type: "upstream_error", code: DEGENERATE_ERROR_CODE } })}\n\ndata: [DONE]\n\n`);
const timeoutEvent = (reason: StreamTimeoutReason): Uint8Array =>
  new TextEncoder().encode(`data: ${JSON.stringify({ error: { message: STREAM_TIMEOUT_ERROR_MESSAGE, type: "upstream_error", code: "stream_timeout", reason } })}\n\ndata: [DONE]\n\n`);

export type GuardResult = { degenerate: DegenerateInfo } | { empty: true; timedOut?: boolean } | { stream: ReadableStream<Uint8Array> };

/**
 * Reads the head of `body` (HEAD_CHARS of output, or the stream's end or finish, whichever is
 * first). A degenerate head is cancelled and returned as `{ degenerate }`, with nothing sent on;
 * otherwise `{ stream }` replays the head and passes the rest through, and if it degenerates
 * later it calls `onDegenerate`, cancels the upstream and ends with an error event and `[DONE]`.
 *
 * When `emptyOnTruncated` is true (Autoloops only), the head loop keeps buffering until it sees
 * visible assistant content, a finish_reason, `[DONE]`/end, or the byte cap — regardless of
 * HEAD_CHARS and the one-shot HEAD_WAIT_MS deadline — so a stream that ends with
 * `finish_reason: "length"` and no visible content can be returned as `{ empty: true }`. ENG-378:
 * that wait is bounded by `emptyWaitMs` (default EMPTY_VISIBLE_WAIT_MS); if no visible content /
 * finish / end arrives in time, the upstream is cancelled and `{ empty: true, timedOut: true }`
 * is returned (reasoning-only or stalled streams fail fast instead of holding the caller silent).
 *
 * `"no-visible"` (every upstream but OpenRouter, ENG-385) reads the same way, but also returns
 * `{ empty: true }` for a stream that ended with no visible content once its head is in (the
 * stream ended or sent `[DONE]`), and for one that sent no content and no finish reason at all —
 * an empty 200 is a failure, not an answer. A stream that errors while its head is being read is
 * not retried: the failure surfaces as the stream's own. It keeps the one-shot HEAD_WAIT_MS for a
 * stream that has not produced reasoning yet: a model that thinks silently for longer is passed
 * through (its first byte reaches the client, and a client that cancels is handled) rather than
 * held with no response at all. Once reasoning deltas arrive, the head is held at most
 * `reasoningHoldMs` (default REASONING_HOLD_MS, 500 ms) before it is passed through, so reasoning
 * reaches the client instead of arriving in a burst at the first content chunk (ENG-922); a
 * stream that finishes with no visible content inside the hold still returns `{ empty: true }`.
 */
export async function guardStream(body: ReadableStream<Uint8Array>, options: { onDegenerate: (info: DegenerateInfo) => void; headChars?: number; headWaitMs?: number; emptyWaitMs?: number; emptyOnTruncated?: boolean | "no-visible"; reasoningHoldMs?: number; idleTimeoutMs?: number; visibleWaitMs?: number; firstContentWaitMs?: number; onTimeout?: (info: StreamTimeoutInfo) => void }): Promise<GuardResult> {
  const headChars = options.headChars ?? HEAD_CHARS;
  const emptyWaitMs = options.emptyWaitMs ?? EMPTY_VISIBLE_WAIT_MS;
  const emptyOnTruncated = options.emptyOnTruncated ?? false;
  // ENG-1036: in "no-visible" mode, firstContentWaitMs bounds the wait for ANY content (text,
  // reasoning or a tool call; hasContent) instead of HEAD_WAIT_MS; when nothing at all has
  // arrived by then, the upstream is cancelled and treated as empty+timedOut so the turn fails
  // over. A stream that is already making progress (reasoning deltas) is never cut at this limit:
  // it passes through after reasoningHoldMs (ENG-922) and is bounded afterwards by the idle
  // timeout. (Cutting reasoning-only streams at firstContentWaitMs failed 237 live requests in
  // 1,000 on 23 Dec.)
  const firstContentWaitMs = options.firstContentWaitMs;
  const visibleGuard = emptyOnTruncated === "no-visible" && firstContentWaitMs !== undefined;
  const headWaitMs = options.headWaitMs ?? (visibleGuard ? firstContentWaitMs : HEAD_WAIT_MS);
  const reasoningHoldMs = options.reasoningHoldMs ?? REASONING_HOLD_MS;
  // Both modes wait for visible content (or the stream's end) instead of HEAD_CHARS.
  const waitForContent = emptyOnTruncated !== false;
  const reader = body.getReader();
  const watch = new DegenerateWatch();
  let caught: DegenerateInfo | undefined;
  const sse = new SseText((text) => {
    caught = watch.push(text);
  });
  /** Whether any content at all has arrived (text, reasoning or a tool call): the firstContentWaitMs deadline clears. */
  const hasAnyContent = () => sse.hasVisibleContent || sse.hasReasoning;

  const head: Uint8Array[] = [];
  let headBytes = 0;
  let ended = false;
  let lastProgressAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let emptyTimer: ReturnType<typeof setTimeout> | undefined;
  let reasoningTimer: ReturnType<typeof setTimeout> | undefined;
  let reasoningDeadline: Promise<"reasoning-hold"> | undefined;
  const armReasoningDeadline = () => {
    if (reasoningDeadline) return;
    reasoningDeadline = new Promise<"reasoning-hold">((resolve) => {
      reasoningTimer = setTimeout(() => resolve("reasoning-hold"), reasoningHoldMs);
    });
  };
  const deadline = new Promise<"wait">((resolve) => {
    timer = setTimeout(() => resolve("wait"), headWaitMs);
  });
  const emptyDeadline = new Promise<"empty-timeout">((resolve) => {
    if (emptyOnTruncated === true) emptyTimer = setTimeout(() => resolve("empty-timeout"), emptyWaitMs);
  });
  const startedAt = Date.now();
  const guard: ReplayGuard = {
    sse,
    onCaught: () => caught,
    onDegenerate: options.onDegenerate,
    startedAt,
    lastProgressAt,
    waitForContent,
    idleTimeoutMs: options.idleTimeoutMs,
    visibleWaitMs: options.visibleWaitMs,
    onTimeout: options.onTimeout,
    outputChars: () => watch.chars,
  };
  try {
    while (!caught && !sse.finished && (waitForContent ? !sse.hasVisibleContent : watch.chars < headChars) && headBytes < HEAD_MAX_BYTES) {
      // ENG-378: the timer alone can be starved by a fast chunk flood; check the wall clock too.
      if (emptyOnTruncated === true && Date.now() - startedAt >= emptyWaitMs) {
        await reader.cancel("empty-timeout").catch(() => undefined);
        return { empty: true, timedOut: true };
      }
      // ENG-1036: nothing at all within the first-content limit (not even reasoning): give up.
      // Once reasoning has arrived the stream is making progress; the idle timer bounds it after
      // the head instead (below, and in replay()).
      if (visibleGuard && !hasAnyContent() && Date.now() - startedAt >= headWaitMs) {
        await reader.cancel("visible-timeout").catch(() => undefined);
        return { empty: true, timedOut: true };
      }
      const pending = reader.read();
      let result: ReadableStreamReadResult<Uint8Array> | "wait" | "empty-timeout" | "reasoning-hold";
      try {
        // Only Autoloops keeps buffering until visible content (`true`), bounded by emptyWaitMs;
        // every other mode puts the shorter head wait first so a thinking model's first byte
        // reaches the client and a cancel during the head is not a deadlock. In "no-visible" mode
        // the reasoning hold joins the race once reasoning has arrived (ENG-922).
        const racing: Array<Promise<ReadableStreamReadResult<Uint8Array> | "wait" | "empty-timeout" | "reasoning-hold">> =
          emptyOnTruncated === true ? [pending, emptyDeadline] : [pending, deadline];
        if (emptyOnTruncated === "no-visible" && reasoningDeadline) racing.push(reasoningDeadline);
        result = await Promise.race(racing);
      } catch (error) {
        // A failed read in the head: replay what came and let the failure surface as before.
        return { stream: replay(head, reader, undefined, { failure: error }) };
      }
      if (result === "empty-timeout") {
        // ENG-378: only reasoning deltas arrived (or the stream stalled) and no visible content in time.
        await reader.cancel("empty-timeout").catch(() => undefined);
        return { empty: true, timedOut: true };
      }
      // Too slow to judge before answering: the read still under way is the stream's next chunk.
      // This only applies when not in emptyOnTruncated mode (Autoloops).
      if (result === "wait") {
        if (visibleGuard && !hasAnyContent()) {
          await reader.cancel("visible-timeout").catch(() => undefined);
          return { empty: true, timedOut: true };
        }
        // Reasoning arrived and the head timer fired: pass it through and keep watching, as the
        // reasoning hold does (ENG-1036); the idle timeout bounds it from here.
        return { stream: replay(head, reader, guard, { pending }) };
      }
      // ENG-922: reasoning has been held long enough; pass it through and keep watching the rest.
      if (result === "reasoning-hold") return { stream: replay(head, reader, guard, { pending }) };
      if (result.done) {
        sse.push(undefined);
        ended = true;
        break;
      }
      head.push(result.value);
      headBytes += result.value.byteLength;
      if (sse.push(result.value)) {
        lastProgressAt = Date.now();
        guard.lastProgressAt = lastProgressAt;
      }
      // ENG-1036: once any content (including reasoning) has arrived the first-content deadline
      // has been met; clear it so it cannot cut a reasoning stream that just started.
      if (visibleGuard && hasAnyContent() && timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (emptyOnTruncated === "no-visible" && sse.hasReasoning) armReasoningDeadline();
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(emptyTimer);
    clearTimeout(reasoningTimer);
  }
  if (caught) {
    await reader.cancel("degenerate").catch(() => undefined);
    return { degenerate: caught };
  }
  if (emptyOnTruncated === true && sse.finishReason === "length" && !sse.hasVisibleContent) {
    await reader.cancel("empty").catch(() => undefined);
    return { empty: true };
  }
  const noVisible = sse.hasVisibleContent === false;
  if (emptyOnTruncated === "no-visible" && noVisible) {
    // Nothing visible when the stream is over: retried before any byte went out.
    await reader.cancel(ended ? "ended" : "empty").catch(() => undefined);
    return { empty: true };
  }
  if (ended) return { stream: replay(head, reader, undefined) };
  return { stream: replay(head, reader, guard) };
}

interface ReplayGuard {
  sse: SseText;
  onCaught: () => DegenerateInfo | undefined;
  onDegenerate: (info: DegenerateInfo) => void;
  startedAt: number;
  /** Last real token progress seen while reading the head, so replay's idle timer starts from it. */
  lastProgressAt?: number;
  waitForContent: boolean;
  idleTimeoutMs?: number;
  visibleWaitMs?: number;
  onTimeout?: (info: StreamTimeoutInfo) => void;
  outputChars: () => number;
}

/** `head` again, then the rest of `reader`, watched by `guard` when given. */
function replay(
  head: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  guard: ReplayGuard | undefined,
  options: { failure?: unknown; pending?: Promise<ReadableStreamReadResult<Uint8Array>> } = {},
): ReadableStream<Uint8Array> {
  let index = 0;
  let cut = false;
  const { failure } = options;
  let pending = options.pending;
  let lastProgressAt = guard?.lastProgressAt ?? guard?.startedAt ?? Date.now();
  let activeTimer: ReturnType<typeof setTimeout> | undefined;
  const clearActiveTimer = () => {
    if (activeTimer !== undefined) {
      clearTimeout(activeTimer);
      activeTimer = undefined;
    }
  };
  const nextDeadline = (): { at: number; reason: StreamTimeoutReason } | undefined => {
    if (!guard) return undefined;
    let best: { at: number; reason: StreamTimeoutReason } | undefined;
    if (guard.idleTimeoutMs !== undefined) best = { at: lastProgressAt + guard.idleTimeoutMs, reason: "idle" };
    if (guard.visibleWaitMs !== undefined && guard.waitForContent && !guard.sse.hasVisibleContent && !guard.sse.finished) {
      const at = guard.startedAt + guard.visibleWaitMs;
      if (!best || at < best.at) best = { at, reason: "no_visible_content" };
    }
    return best;
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (index < head.length) {
          controller.enqueue(head[index]!);
          index += 1;
          return;
        }
        if (failure !== undefined) {
          controller.error(failure);
          return;
        }
        if (cut) {
          controller.close();
          return;
        }
        const next = pending ?? reader.read();
        pending = undefined;
        const deadline = nextDeadline();
        let result: ReadableStreamReadResult<Uint8Array> | "timeout";
        try {
          if (deadline) {
            const delay = Math.max(0, deadline.at - Date.now());
            const timeout = new Promise<"timeout">((resolve) => {
              activeTimer = setTimeout(() => resolve("timeout"), delay);
            });
            result = await Promise.race([next, timeout]);
          } else {
            result = await next;
          }
        } catch (error) {
          clearActiveTimer();
          controller.error(error);
          return;
        }
        clearActiveTimer();
        if (result === "timeout") {
          // Abandon the read still in flight; a later rejection must not go unhandled.
          next.catch(() => undefined);
          const reason = deadline!.reason;
          const cancelReason = reason === "idle" ? "idle-timeout" : "visible-timeout";
          // Do not let a hanging upstream cancel hold the client open.
          void reader.cancel(cancelReason).catch(() => undefined);
          cut = true;
          guard!.onTimeout?.({ reason, outputChars: guard!.outputChars() });
          controller.enqueue(timeoutEvent(reason));
          return;
        }
        if (result.done) {
          controller.close();
          return;
        }
        if (guard) {
          const progressed = guard.sse.push(result.value);
          if (progressed) lastProgressAt = Date.now();
          const caught = guard.onCaught();
          if (caught) {
            // The junk chunk itself isn't passed on: the client gets the error instead.
            cut = true;
            guard.onDegenerate(caught);
            await reader.cancel("degenerate").catch(() => undefined);
            controller.enqueue(cutEvent());
            return;
          }
        }
        controller.enqueue(result.value);
      },
      async cancel(reason) {
        clearActiveTimer();
        await reader.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

/** One structured count of a timed-out stream, by upstream, for Workers logs (`free.stream_timeout`). */
export function logStreamTimeout(input: { upstream: string; model: string; reason: StreamTimeoutReason; outputChars: number }): void {
  console.error(
    JSON.stringify({
      event: "free.stream_timeout",
      upstream: input.upstream,
      model: input.model,
      reason: input.reason,
      outputChars: input.outputChars,
    }),
  );
}

/** One structured count of a degenerate stream, by upstream, for Workers logs (`free.degenerate_stream`). */
export function logDegenerate(input: { upstream: string; model: string; stage: "head" | "stream" | "response"; info: DegenerateInfo; retried: boolean }): void {
  console.error(
    JSON.stringify({
      event: "free.degenerate_stream",
      upstream: input.upstream,
      model: input.model,
      stage: input.stage,
      reason: input.info.reason,
      outputChars: input.info.outputChars,
      retried: input.retried,
    }),
  );
}
