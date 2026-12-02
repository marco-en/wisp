// Minimal event emitter for browsers and Node.
export class Emitter {
  #listeners = new Map();

  /** Subscribe; returns an unsubscribe function. */
  on(event, fn) {
    let set = this.#listeners.get(event);
    if (!set) this.#listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }

  emit(event, ...args) {
    for (const fn of [...(this.#listeners.get(event) ?? [])]) {
      try {
        fn(...args);
      } catch (err) {
        console.error(`listener for "${event}" failed`, err);
      }
    }
  }
}
