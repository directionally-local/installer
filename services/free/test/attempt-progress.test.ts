import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DISCONNECT_STAGES, PROGRESS_HEARTBEAT_MS, progressReport, trackAttemptProgress, type AttemptProgressReport, type ProgressTiming } from "../src/attempt-progress.js";

/** Fake interval timers and a mutable clock, so the heartbeat is driven by the test. */
function fakeTimers() {
  let next = 0;
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  const cleared: number[] = [];
  return {
    intervals,
    cleared,
    setInterval: (fn: () => void, ms: number) => {
      const handle = ++next;
      intervals.set(handle, { fn, ms });
      return handle;
    },
    clearInterval: (handle: unknown) => {
      cleared.push(handle as number);
      intervals.delete(handle as number);
    },
    tick: () => {
      for (const { fn } of [...intervals.values()]) fn();
    },
  };
}

describe("ENG-1164: attempt progress", () => {
  it("progressReport omits unobserved fields (never 0)", () => {
    const timing: ProgressTiming = { index: 2 };
    assert.deepEqual(progressReport("reserved", timing, 1000), { stage: "reserved", at: 1000, attemptIndex: 2 });
    timing.startMs = 1100;
    timing.headersMs = 1200;
    timing.firstContentMs = 1300;
    timing.lastContentMs = 1400;
    timing.endMs = 1500;
    assert.deepEqual(progressReport("streaming", timing, 2000), {
      stage: "streaming",
      at: 2000,
      attemptIndex: 2,
      attemptStartMs: 1100,
      headersMs: 1200,
      firstContentMs: 1300,
      lastContentMs: 1400,
      attemptEndMs: 1500,
    });
    // A zero is an observed value, not a default: it is kept.
    assert.deepEqual(progressReport("upstream", { index: 1, startMs: 0 }, 5), { stage: "upstream", at: 5, attemptIndex: 1, attemptStartMs: 0 });
    // Non-finite values are unobserved.
    assert.deepEqual(progressReport("upstream", { index: 1, startMs: Number.NaN, headersMs: Number.POSITIVE_INFINITY }, 5), { stage: "upstream", at: 5, attemptIndex: 1 });
  });

  it("reports stage changes immediately once, with attemptIndex and only observed timing fields", () => {
    const timers = fakeTimers();
    let now = 1000;
    const reports: AttemptProgressReport[] = [];
    const timing: ProgressTiming = { index: 1 };
    const progress = trackAttemptProgress({ report: (report) => reports.push(report), timing, now: () => now, heartbeatMs: 5000, setInterval: timers.setInterval, clearInterval: timers.clearInterval });
    assert.equal(timers.intervals.size, 1);
    assert.equal([...timers.intervals.values()][0]!.ms, 5000);
    assert.equal(reports.length, 0, "no report until a stage change or heartbeat");

    now = 1100;
    timing.startMs = 1100;
    progress.stage("upstream");
    assert.deepEqual(reports, [{ stage: "upstream", at: 1100, attemptIndex: 1, attemptStartMs: 1100 }]);

    // The same stage twice does not double-report.
    progress.stage("upstream");
    assert.equal(reports.length, 1);

    now = 1200;
    timing.headersMs = 1200;
    progress.stage("headers");
    assert.deepEqual(reports[1], { stage: "headers", at: 1200, attemptIndex: 1, attemptStartMs: 1100, headersMs: 1200 });
    assert.equal(reports.length, 2);
    progress.stop();
  });

  it("reports first content at once and throttles later content updates to one per heartbeat", () => {
    const timers = fakeTimers();
    let now = 1000;
    const reports: AttemptProgressReport[] = [];
    const timing: ProgressTiming = { index: 1, startMs: 1000, headersMs: 1100 };
    const progress = trackAttemptProgress({ report: (report) => reports.push(report), timing, now: () => now, heartbeatMs: 5000, setInterval: timers.setInterval, clearInterval: timers.clearInterval });
    progress.stage("streaming");
    assert.equal(reports.length, 1);

    // Undefined first content is ignored.
    progress.content(undefined, undefined);
    assert.equal(reports.length, 1);
    assert.equal(timing.firstContentMs, undefined);

    // First content reports immediately and sets both timestamps.
    now = 2000;
    progress.content(2000, 2000);
    assert.equal(timing.firstContentMs, 2000);
    assert.equal(timing.lastContentMs, 2000);
    assert.equal(reports.length, 2);
    assert.deepEqual(reports[1], { stage: "streaming", at: 2000, attemptIndex: 1, attemptStartMs: 1000, headersMs: 1100, firstContentMs: 2000, lastContentMs: 2000 });

    // Later content within the heartbeat interval updates the timing but does not report.
    now = 3000;
    progress.content(2000, 3000);
    assert.equal(timing.lastContentMs, 3000);
    assert.equal(reports.length, 2);

    now = 6999;
    progress.content(2000, 6999);
    assert.equal(timing.lastContentMs, 6999);
    assert.equal(reports.length, 2);

    // Once the clock advances >= heartbeatMs since the last report, one report carries the latest lastContentMs.
    now = 7000;
    progress.content(2000, 7000);
    assert.equal(reports.length, 3);
    assert.deepEqual(reports[2], { stage: "streaming", at: 7000, attemptIndex: 1, attemptStartMs: 1000, headersMs: 1100, firstContentMs: 2000, lastContentMs: 7000 });

    // Another update right after is throttled again.
    now = 7100;
    progress.content(2000, 7100);
    assert.equal(reports.length, 3);
    assert.equal(timing.lastContentMs, 7100);
    progress.stop();
  });

  it("the heartbeat reports the current stage and timing; stop() clears the interval and suppresses later reports", () => {
    const timers = fakeTimers();
    let now = 1000;
    const reports: AttemptProgressReport[] = [];
    const timing: ProgressTiming = { index: 3, startMs: 1000 };
    const progress = trackAttemptProgress({ report: (report) => reports.push(report), timing, now: () => now, heartbeatMs: 5000, setInterval: timers.setInterval, clearInterval: timers.clearInterval });
    progress.stage("upstream");
    assert.equal(reports.length, 1);

    now = 6000;
    timers.tick();
    assert.equal(reports.length, 2);
    assert.deepEqual(reports[1], { stage: "upstream", at: 6000, attemptIndex: 3, attemptStartMs: 1000 });

    progress.stop();
    assert.equal(timers.intervals.size, 0);
    assert.equal(timers.cleared.length, 1);
    // Safe to call more than once.
    progress.stop();
    assert.equal(timers.cleared.length, 2);

    now = 12000;
    progress.stage("headers");
    progress.content(12000, 12000);
    timers.tick();
    assert.equal(reports.length, 2, "no reports after stop()");
    assert.equal(timing.firstContentMs, undefined, "content after stop() is ignored");
  });

  it("a throwing report never escapes into the request path", () => {
    const timers = fakeTimers();
    let now = 1000;
    const progress = trackAttemptProgress({
      report: () => {
        throw new Error("older AccountObject");
      },
      timing: { index: 1 },
      now: () => now,
      heartbeatMs: 5000,
      setInterval: timers.setInterval,
      clearInterval: timers.clearInterval,
    });
    assert.doesNotThrow(() => progress.stage("upstream"));
    assert.doesNotThrow(() => progress.content(1000, 1000));
    assert.doesNotThrow(() => timers.tick());
    progress.stop();
  });

  it("unrefs an object timer handle and tolerates a numeric one", () => {
    let unrefs = 0;
    const handle = { unref: () => { unrefs += 1; } };
    const progress = trackAttemptProgress({
      report: () => undefined,
      timing: { index: 1 },
      now: () => 1000,
      setInterval: () => handle,
      clearInterval: () => undefined,
    });
    assert.equal(unrefs, 1);
    progress.stop();

    const numeric = trackAttemptProgress({
      report: () => undefined,
      timing: { index: 1 },
      now: () => 1000,
      setInterval: () => 7,
      clearInterval: () => undefined,
    });
    numeric.stop();
  });

  it("exports the stage list and default heartbeat", () => {
    assert.deepEqual([...DISCONNECT_STAGES], ["reserved", "upstream", "headers", "streaming", "buffering"]);
    assert.equal(PROGRESS_HEARTBEAT_MS, 5_000);
  });
});
