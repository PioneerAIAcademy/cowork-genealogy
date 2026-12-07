import { unboundProjectStore, type ProjectStore } from "../../src/store/project-store.js";

/** An unbound store that records the name of every method called on it, in `calls`. */
export function countingStore(message: string, calls: string[]): ProjectStore {
  const inner = unboundProjectStore(message);
  return new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
