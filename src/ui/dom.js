// DOM helpers. User content only ever enters the page as text nodes or
// property values: nothing here parses HTML.

/**
 * h('button', { class: 'primary', onclick: fn }, 'Save')
 * Props: class, dataset, on<event>, value/checked/disabled (as properties),
 * anything else as an attribute (true = empty attribute, null/false = omitted).
 * Children: nodes, strings (as text), arrays, null/false (skipped).
 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'value' || key === 'checked' || key === 'disabled') el[key] = value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(el, child);
    else el.append(child instanceof Node ? child : String(child));
  }
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function timeAgo(ts, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 45) return 'now';
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  if (seconds < 7 * 86400) return `${Math.round(seconds / 86400)}d`;
  return new Date(ts).toLocaleDateString();
}

function hueOf(id) {
  let hue = 0;
  for (const c of id) hue = (hue * 31 + c.charCodeAt(0)) % 360;
  return hue;
}

/** Coloured circle with the name's first character; colour derived from the id. */
export function avatar(id, name, size = '') {
  const initial = name ? Array.from(name.trim())[0].toUpperCase() : '?';
  const el = h('span', { class: `avatar ${size}`.trim(), 'aria-hidden': 'true' }, initial);
  el.style.setProperty('--hue', String(hueOf(id))); // CSSOM: allowed by the CSP
  return el;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
