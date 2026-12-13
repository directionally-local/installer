import type { DurableObjectNamespace } from "cloudflare:workers";
import type { StopLossObject, StopLossState } from "./stop-loss-object.js";

/** How long the UI paths wait for the coordinator before treating the test as capped. */
const STATE_TIMEOUT_MS = 750;

/**
 * ENG-514: the stop-loss coordinator's state for the UI and pack paths. A missing binding, a throw
 * or no answer in 750 ms gives undefined, which the effective state reads as capped (the test is
 * only shown as uncapped when the coordinator confirms it is activated and not tripped).
 */
export async function stopLossState(env: { STOPLOSS?: DurableObjectNamespace<StopLossObject> }, now: number): Promise<StopLossState | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const object = env.STOPLOSS?.getByName("deepseek-test");
    if (!object) return undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), STATE_TIMEOUT_MS);
    });
    return await Promise.race([object.state(now), timeout]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
