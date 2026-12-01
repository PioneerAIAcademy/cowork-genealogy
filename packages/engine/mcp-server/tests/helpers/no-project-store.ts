import {
  runWithProjectStore,
  unboundProjectStore,
  type ProjectStore,
} from "../../src/store/project-store.js";

/** An unbound store (every method rejects) that records the name of each method called. */
function watchedUnboundStore(calls: string[]): ProjectStore {
  const unbound = unboundProjectStore("this tool must not use the project store");
  return new Proxy(unbound, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as ProjectStore;
}

/**
 * Run `fn` with `unboundProjectStore` installed, so any call to the project store
 * rejects, and report every store method `fn` called.
 *
 * A rejection alone proves little: a tool that catches it and carries on would pass.
 * The recorder is the proof, so assert `calls` is empty rather than only that the
 * tool resolved.
 */
export async function settleWithNoProjectStore<T>(
  fn: () => Promise<T>,
): Promise<{ outcome: PromiseSettledResult<T>; calls: string[] }> {
  const calls: string[] = [];
  const [outcome] = await Promise.allSettled([runWithProjectStore(watchedUnboundStore(calls), fn)]);
  return { outcome, calls };
}

/** As `settleWithNoProjectStore`, for a call that is expected to resolve: a rejection is rethrown. */
export async function withNoProjectStore<T>(fn: () => Promise<T>): Promise<{ result: T; calls: string[] }> {
  const { outcome, calls } = await settleWithNoProjectStore(fn);
  if (outcome.status === "rejected") throw outcome.reason;
  return { result: outcome.value, calls };
}
