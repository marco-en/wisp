// React side of image blobs: status, object URLs, and "is it near the screen".

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useServices } from './services.jsx';

const REVOKE_DELAY_MS = 30_000; // keep a URL a while, so reopening the viewer or scrolling back is instant

// One object URL per blob, shared by every component showing it.
// hash -> { promise: Promise<string|null>, url, users, timer }
const urls = new Map();

function acquire(media, hash, type) {
  let slot = urls.get(hash);
  if (!slot) {
    slot = { url: null, users: 0, timer: null, promise: null };
    slot.promise = media.bytes(hash).then((bytes) => {
      if (!bytes) {
        urls.delete(hash); // evicted meanwhile: try again next time
        return null;
      }
      slot.url = URL.createObjectURL(new Blob([bytes], { type }));
      return slot.url;
    });
    urls.set(hash, slot);
  }
  clearTimeout(slot.timer);
  slot.users++;
  return slot.promise;
}

function release(hash) {
  const slot = urls.get(hash);
  if (!slot || --slot.users > 0) return;
  slot.timer = setTimeout(() => {
    if (slot.users > 0) return;
    if (slot.url) URL.revokeObjectURL(slot.url);
    urls.delete(hash);
  }, REVOKE_DELAY_MS);
}

/**
 * Object URLs for image versions ({ hash, type }, or null), fetching each from
 * peers where `load` is true (one boolean, or one per version). Returns
 * [{ url, status }] in the same order; url is null until the blob is here.
 */
export function useBlobUrls(variants, { load = true } = {}) {
  const { media } = useServices();
  const loads = variants.map((v, i) => Boolean(v) && (Array.isArray(load) ? Boolean(load[i]) : load));
  const hashes = variants.map((v) => v?.hash ?? '');
  const hashKey = hashes.join('|');

  const subscribe = useCallback(
    (onChange) => {
      const watched = new Set(hashKey.split('|').filter(Boolean));
      return watched.size ? media.on('change', (hash) => watched.has(hash) && onChange()) : () => {};
    },
    [media, hashKey],
  );
  const statusKey = useSyncExternalStore(subscribe, () => hashes.map((h) => (h ? media.status(h) : 'idle')).join('|'));
  const statuses = statusKey.split('|');

  const requestKey = hashes.map((h, i) => (loads[i] && statuses[i] === 'idle' ? h : '')).join('|');
  useEffect(() => {
    for (const hash of requestKey.split('|')) if (hash) media.request(hash);
  }, [media, requestKey]);

  // "hash type" for every version that is here and wanted.
  const readyKey = variants.map((v, i) => (loads[i] && statuses[i] === 'ready' ? `${v.hash} ${v.type}` : '')).join('|');
  const [urls, setUrls] = useState({});
  useEffect(() => {
    const ready = readyKey.split('|').filter(Boolean).map((item) => item.split(' '));
    let live = true;
    for (const [hash, type] of ready) {
      acquire(media, hash, type).then((url) => live && url && setUrls((prev) => (prev[hash] === url ? prev : { ...prev, [hash]: url })));
    }
    return () => {
      live = false;
      for (const [hash] of ready) release(hash);
    };
  }, [media, readyKey]);

  return variants.map((v, i) => ({
    url: v && loads[i] && statuses[i] === 'ready' ? (urls[v.hash] ?? null) : null,
    status: statuses[i],
  }));
}

/** useBlobUrls for one version: { url, status }. */
export const useBlobUrl = (variant, options) => useBlobUrls([variant], options)[0];

/**
 * [ref, near]: near turns true (and stays true) once the element comes within
 * `margin` of the viewport.
 */
export function useNearScreen(margin = '800px') {
  const ref = useRef(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (near || !element) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), { rootMargin: margin });
    observer.observe(element);
    return () => observer.disconnect();
  }, [near, margin]);
  return [ref, near];
}

/** A base64url placeholder as a data: URL the browser can show. */
export const thumbUrl = (thumb) => `data:image/webp;base64,${thumb.replace(/-/g, '+').replace(/_/g, '/')}`;
