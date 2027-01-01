/**
 * ENG-1164: progress reports for an in-flight attempt, sent to the AccountObject that holds the
 * reservation so the alarm sweep can record elapsed time, the stage at disconnect and the attempt
 * timings on the abandoned row it writes. Pure module: no cloudflare import.
 */

export const DISCONNECT_STAGES = ["reserved", "upstream", "headers", "streaming", "buffering"] as const;
export type DisconnectStage = (typeof DISCONNECT_STAGES)[number];

/** How often the serving Worker reports progress while a request is in flight. */
export const PROGRESS_HEARTBEAT_MS = 5_000;

/** Same shape as AttemptTiming in app.ts (avoids a circular import). Values are absolute epoch ms. */
export interface ProgressTiming {
  index: number;
  startMs?: number;
  headersMs?: number;
  firstContentMs?: number;
  lastContentMs?: number;
  endMs?: number;
}

export interface AttemptProgressReport {
  stage: DisconnectStage;
  at: number;
  attemptIndex?: number;
  attemptStartMs?: number;
  headersMs?: number;
  firstContentMs?: number;
  lastContentMs?: number;
  attemptEndMs?: number;
}

const finite = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value);

/** Builds a progress report, including each timing field only when it was observed (never 0-default). */
export function progressReport(stage: DisconnectStage, timing: ProgressTiming, at: number): AttemptProgressReport {
  const report: AttemptProgressReport = { stage, at, attemptIndex: timing.index };
  if (finite(timing.startMs)) report.attemptStartMs = timing.startMs;
  if (finite(timing.headersMs)) report.headersMs = timing.headersMs;
  if (finite(timing.firstContentMs)) report.firstContentMs = timing.firstContentMs;
  if (finite(timing.lastContentMs)) report.lastContentMs = timing.lastContentMs;
  if (finite(timing.endMs)) report.attemptEndMs = timing.endMs;
  return report;
}

export interface AttemptProgress {
  stage(next: DisconnectStage): void;
  content(firstContentAt: number | undefined, lastContentAt: number | undefined): void;
  stop(): void;
}

export function trackAttemptProgress(input: {
  report: (report: AttemptProgressReport) => void;
  timing: ProgressTiming;
  now: () => number;
  heartbeatMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}): AttemptProgress {
  const heartbeatMs = input.heartbeatMs ?? PROGRESS_HEARTBEAT_MS;
  const setIntervalFn = input.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clearIntervalFn = input.clearInterval ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
  let current: DisconnectStage = "reserved";
  let stopped = false;
  let lastSentAt = input.now();

  const send = () => {
    const at = input.now();
    try {
      input.report(progressReport(current, input.timing, at));
    } catch {
      // A progress report must never throw into the request path.
    }
    lastSentAt = at;
  };

  const timer = setIntervalFn(send, heartbeatMs);
  if (timer !== null && typeof timer === "object" && typeof (timer as { unref?: unknown }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }

  return {
    stage(next) {
      if (stopped || next === current) return;
      current = next;
      send();
    },
    content(first, last) {
      if (stopped || first === undefined) return;
      const firstTime = input.timing.firstContentMs === undefined;
      input.timing.firstContentMs = first;
      if (last !== undefined) input.timing.lastContentMs = last;
      if (firstTime || input.now() - lastSentAt >= heartbeatMs) send();
    },
    stop() {
      stopped = true;
      clearIntervalFn(timer);
    },
  };
}
