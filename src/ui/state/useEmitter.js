// Bridge between the core's event emitters and React.

import { useCallback, useSyncExternalStore } from 'react';

/** Bursts of events (a peer's catch-up can bring hundreds of messages) cause one render. */
export const RENDER_DELAY_MS = 50;
const CLOCK_TICK_MS = 30_000;

// emitter -> event -> { version, listeners, timer }. The version counts events
// from the first time a component reads it, so an event that fires between a
// render and the subscription (e.g. during another component's unmount) is
// still noticed: useSyncExternalStore compares versions after subscribing.
const channels = new WeakMap();

function channelOf(emitter, event) {
  let byEvent = channels.get(emitter);
  if (!byEvent) channels.set(emitter, (byEvent = new Map()));
  let channel = byEvent.get(event);
  if (!channel) {
    channel = { version: 0, listeners: new Set(), timer: null };
    const ch = channel;
    emitter.on(event, () => {
      ch.version++;
      ch.timer ??= setTimeout(() => {
        ch.timer = null;
        for (const fn of ch.listeners) fn();
      }, RENDER_DELAY_MS);
    });
    byEvent.set(event, channel);
  }
  return channel;
}

/**
 * A number that changes after `emitter` emits any of `events`; components
 * re-render at most once per RENDER_DELAY_MS. Use it to re-render, or as a
 * memo dependency, when data that the emitter owns has changed.
 */
export function useEmitterVersion(emitter, events) {
  const key = events.join(' ');
  const subscribe = useCallback(
    (onChange) => {
      if (!emitter) return () => {};
      const subscribed = key.split(' ').map((event) => channelOf(emitter, event));
      for (const channel of subscribed) channel.listeners.add(onChange);
      return () => {
        for (const channel of subscribed) channel.listeners.delete(onChange);
      };
    },
    [emitter, key],
  );
  const getSnapshot = () => (emitter ? key.split(' ').reduce((sum, event) => sum + channelOf(emitter, event).version, 0) : 0);
  return useSyncExternalStore(subscribe, getSnapshot);
}

// One shared clock for relative times ("5m"), however many components show them.
const clock = { now: Date.now(), timer: null, listeners: new Set() };

function subscribeClock(listener) {
  if (!clock.listeners.size) {
    clock.now = Date.now();
    clock.timer = setInterval(() => {
      clock.now = Date.now();
      for (const fn of clock.listeners) fn();
    }, CLOCK_TICK_MS);
  }
  clock.listeners.add(listener);
  return () => {
    clock.listeners.delete(listener);
    if (!clock.listeners.size) clearInterval(clock.timer);
  };
}

/** The current time, updated every 30 seconds. */
export const useNow = () => useSyncExternalStore(subscribeClock, () => clock.now);
