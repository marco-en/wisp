// A relay (TURN) the person using the app supplies (DESIGN.md §5).
//
// No relay is ever shipped or fetched: a relay is theirs (self-hosted coturn, a
// paid service, one their employer runs), and with none set the app behaves
// exactly as it did before. We stay a network with no backend we operate.
//
// Two separate things are configured here, and the difference matters:
//
//   servers    added to the ICE servers. A peer whose NAT defeats STUN becomes
//              reachable, which otherwise fails for ~p² of peer pairs. Our own
//              IP is still offered to peers alongside the relay candidate.
//
//   relayOnly  iceTransportPolicy 'relay': gather *nothing* but relay
//              candidates. Peers then see the relay's address and never ours,
//              and the connection survives a network that drops peer-to-peer
//              UDP, because TURN reaches the relay over TCP (and over TLS on
//              443 with a `turns:` address, which looks like any HTTPS
//              connection). The cost is that every byte goes through that one
//              server: slower, and its operator sees who talks to whom and how
//              much. Not what it sees: content. DTLS terminates at the peers,
//              so a relay forwards ciphertext it cannot read.
//
// relayOnly is meaningless without a server and is ignored unless one parses.
// 'relay' with no TURN server gathers no candidates whatsoever, so every
// connection would fail; a settings object from a restored backup or an old
// version must not be able to brick networking that way.

import { DEFAULT_ICE_SERVERS } from './peer.js';

/** Empty configuration: what `settings.turn` holds until somebody fills it in. */
export const NO_TURN = Object.freeze({ urls: '', username: '', credential: '', relayOnly: false });

/**
 * Everything here that is meant to be read by a person carries both its
 * English wording and a `code` naming which complaint it is, so the interface
 * can show it in the reader's language (src/ui/i18n/errors.js). This module
 * stays a plain ES module that knows nothing about languages: it keeps writing
 * the English, and the code is what makes it translatable.
 */
const fault = (message, code, params = {}) => ({ error: message, message, code, params });

/** A testRelay answer that says no, built from the faults that explain it. */
const refusal = (faults) => ({ ok: false, message: faults.map((f) => f.message).join(' '), faults });

/**
 * One TURN address, normalized, as `{ url }`, or `{ error }` saying what is
 * wrong with it in words meant for the person who typed it.
 *
 * RFC 7065: `turn(s):host[:port][?transport=udp|tcp]` — no path, no
 * credentials, and no "//" after the scheme.
 */
export function parseTurnUrl(input) {
  const text = String(input ?? '').trim();
  if (!text) return fault('Empty.', 'turn.empty');

  const colon = text.indexOf(':');
  if (colon < 1) return fault('Has to start with “turns:” or “turn:”.', 'turn.noScheme');
  const scheme = text.slice(0, colon).toLowerCase();
  let rest = text.slice(colon + 1);

  if (scheme === 'stun' || scheme === 'stuns') {
    return fault('That is a STUN address. A relay is a different service, at a “turns:” or “turn:” address.', 'turn.isStun');
  }
  if (scheme !== 'turn' && scheme !== 'turns') {
    return fault(`“${scheme}:” is not a relay address. Use “turns:” (encrypted) or “turn:”.`, 'turn.wrongScheme', { scheme });
  }
  if (rest.startsWith('//')) return fault('No “//” after “turns:”.', 'turn.doubleSlash');
  if (rest.includes('@')) {
    return fault('The user name and password go in their own fields, not in the address.', 'turn.credentialsInUrl');
  }

  let transport = null;
  const query = rest.indexOf('?');
  if (query >= 0) {
    const match = /^transport=(udp|tcp)$/i.exec(rest.slice(query + 1));
    if (!match) return fault('After “?” only “transport=udp” or “transport=tcp” is allowed.', 'turn.badTransport');
    transport = match[1].toLowerCase();
    rest = rest.slice(0, query);
  }
  if (rest.includes('/')) return fault('A relay address has nothing after the host and port.', 'turn.pathInUrl');

  let host;
  let port = '';
  if (rest.startsWith('[')) {
    // IPv6 literal, which has to stay bracketed to keep its colons apart from the port's.
    const close = rest.indexOf(']');
    if (close < 0) return fault('The “[” of the IPv6 address is never closed.', 'turn.unclosedBracket');
    host = rest.slice(0, close + 1);
    const tail = rest.slice(close + 1);
    if (tail && !tail.startsWith(':')) return fault('Expected “:port” after the IPv6 address.', 'turn.portAfterIpv6');
    port = tail.slice(1);
  } else {
    const parts = rest.split(':');
    if (parts.length > 2) return fault('Too many “:” — an IPv6 address has to be written in [brackets].', 'turn.tooManyColons');
    [host, port = ''] = parts;
  }

  if (!host) return fault('No host.', 'turn.noHost');
  if (!/^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)$/i.test(host)) {
    return fault('The host has characters that cannot be in one.', 'turn.badHost');
  }
  if (port !== '' && !(/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) {
    return fault(`“${port}” is not a port number.`, 'turn.badPort', { port });
  }

  const tail = `${port ? `:${Number(port)}` : ''}${transport ? `?transport=${transport}` : ''}`;
  return { url: `${scheme}:${host.toLowerCase()}${tail}` };
}

/**
 * Every address in a block of text (separated by commas, spaces or newlines),
 * as `{ urls, errors, faults }`: the ones that parsed, deduplicated and in
 * order, then a line per one that didn't and the same as a translatable fault.
 *
 * An entry's fault nests the reason inside it, because the line is two pieces —
 * which address, and what is wrong with it — and only the second is a sentence
 * the interface has a translation for.
 */
export function parseTurnUrls(text) {
  const urls = [];
  const errors = [];
  const faults = [];
  for (const entry of String(text ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)) {
    const { url, error, code, params } = parseTurnUrl(entry);
    if (error) {
      errors.push(`${entry} — ${error}`);
      faults.push({ ...fault(`${entry} — ${error}`, 'turn.entry', { entry }), reason: { message: error, code, params } });
    } else if (!urls.includes(url)) urls.push(url);
  }
  return { urls, errors, faults };
}

/**
 * Everything wrong with a relay configuration, as `{ error, code, params }`
 * each: the English line, and which complaint it is. Empty means it can be
 * used.
 */
export function turnFaults(turn) {
  const { urls, faults } = parseTurnUrls(turn?.urls);
  const issues = [...faults];
  // Not a nicety: the WebRTC spec has the RTCPeerConnection constructor throw
  // InvalidAccessError when a turn:/turns: entry is missing either credential,
  // and browsers do. An address saved without them would therefore break every
  // connection the app makes, not merely the relay, so it is not a usable one.
  if (urls.length && !(turn?.username && turn?.credential)) {
    issues.push(fault('A relay needs a user name and a password.', 'turn.needsCredentials'));
  }
  return issues;
}

/** turnFaults as plain English lines. */
export function turnIssues(turn) {
  return turnFaults(turn).map((issue) => issue.error);
}

/**
 * What to hand `Network`: `{ iceServers, iceTransportPolicy }` for a
 * `settings.turn`. With no usable relay this is the STUN-only default and
 * 'all', whatever `relayOnly` says.
 *
 * In relay mode the STUN servers are left out: the agent gathers only relay
 * candidates, so they would contribute nothing and gathering would still wait
 * on any that don't answer.
 *
 * @param {object} [turn]        settings.turn: { urls, username, credential, relayOnly }
 * @param {Array}  [baseServers] the STUN servers to start from
 */
export function turnConfig(turn, baseServers = DEFAULT_ICE_SERVERS) {
  const { urls } = parseTurnUrls(turn?.urls);
  // Anything unusable leaves the default alone. A settings object from an old
  // version or a restored backup must not be able to stop the app connecting.
  if (!urls.length || turnIssues(turn).length) return { iceServers: baseServers, iceTransportPolicy: 'all' };

  const server = { urls, username: String(turn.username), credential: String(turn.credential) };
  const relayOnly = Boolean(turn.relayOnly);
  return {
    iceServers: relayOnly ? [server] : [...baseServers, server],
    iceTransportPolicy: relayOnly ? 'relay' : 'all',
  };
}

// What the relay said when it turned us away. These are STUN error codes
// (RFC 5389/8489) as the browser reports them on an icecandidateerror; 701 is
// not one of them but the browser's own way of saying it never got that far.
const ALLOCATION_ERRORS = {
  400: 'The relay did not understand the request.',
  401: 'The relay rejected the user name and password.',
  403: 'The relay refused the request.',
  437: 'The relay would not open a new allocation. Try again in a moment.',
  441: 'The relay rejected the user name and password.',
  486: 'The relay says this user’s quota is used up.',
  508: 'The relay says it has no capacity left.',
  701: 'The relay could not be reached at all: wrong address or port, or something in between is blocking it.',
};

/**
 * What the relay said, as a fault: `{ message, code, params, detail }`.
 *
 * `detail` is the part that is data rather than language — the relay's own
 * error text and its address — and it is appended as it came, in any language.
 * The sentence in front of it is what gets translated.
 */
function describeError(event) {
  const where = event.url ? `(${event.url})` : '';
  const known = ALLOCATION_ERRORS[event.errorCode];
  if (known) return { message: `${known}${where && ` ${where}`}`, code: `relay.${event.errorCode}`, params: {}, detail: where };
  const detail = [event.errorText, where].filter(Boolean).join(' ');
  return {
    message: `The relay answered with error ${event.errorCode}.${detail && ` ${detail}`}`,
    code: 'relay.unknownCode',
    params: { code: event.errorCode },
    detail,
  };
}

/**
 * Ask the relay for an address, to find out whether it works before trusting
 * it — and to say something useful when it doesn't. Resolves
 * `{ ok, message, faults }`: the English sentence, and the same as faults the
 * interface can translate. It never rejects.
 *
 * The test always gathers relay-only, whatever `relayOnly` says, so the answer
 * is unambiguous: with no other kind of candidate allowed, one candidate means
 * the relay allocated an address for us. A failure arrives as an
 * icecandidateerror carrying the relay's own STUN error code, which is the
 * only place a wrong password is ever visible — a relay that refuses the
 * credentials is otherwise indistinguishable from one that is simply quiet.
 *
 * @param {object}   turn        { urls, username, credential }, as the form holds it
 * @param {object}   [options]
 * @param {number}   [options.timeout]  ms to wait for an address
 * @param {Function} [options.connect]  (config) => RTCPeerConnection, for tests
 */
export function testRelay(turn, { timeout = 10_000, connect } = {}) {
  // Most specific complaint first: what is wrong with the address beats "there
  // is no address", which in turn beats the missing credentials.
  const { urls, faults } = parseTurnUrls(turn?.urls);
  if (faults.length) return Promise.resolve(refusal(faults));
  if (!urls.length) {
    return Promise.resolve({ ok: false, message: 'Fill in a relay address first.', faults: [fault('Fill in a relay address first.', 'relay.noAddress')] });
  }
  const issues = turnFaults(turn);
  if (issues.length) return Promise.resolve(refusal(issues));

  const { iceServers, iceTransportPolicy } = turnConfig({ ...turn, relayOnly: true });
  let pc;
  try {
    pc = (connect ?? ((config) => new RTCPeerConnection(config)))({ iceServers, iceTransportPolicy });
  } catch (err) {
    const reason = String(err?.message ?? err);
    return Promise.resolve(
      refusal([fault(`The browser refused the relay: ${reason}`, 'relay.browserRefused', { reason })]),
    );
  }

  return new Promise((resolve) => {
    const failures = []; // faults from the relay, newest last, no duplicates
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        pc.close();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(
      () => finish(refusal(failures.length ? failures : [fault('The relay did not answer in time.', 'relay.timeout')])),
      timeout,
    );

    pc.onicecandidateerror = (event) => {
      const reported = describeError(event);
      if (!failures.some((f) => f.message === reported.message)) failures.push(reported);
    };
    pc.onicecandidate = (event) => {
      const candidate = event.candidate;
      if (candidate) {
        if (candidate.type === 'relay') {
          const address = candidate.address;
          const at = address ? ` It gave us ${address}.` : '';
          finish({
            ok: true,
            message: `The relay works.${at}`,
            faults: [
              address
                ? fault(`The relay works.${at}`, 'relay.worksAt', { address })
                : fault('The relay works.', 'relay.works'),
            ],
          });
        }
        return;
      }
      // A null candidate ends gathering: no address came, so say why not.
      finish(
        refusal(
          failures.length ? failures : [fault('The relay gave us no address, without saying why.', 'relay.noCandidate')],
        ),
      );
    };

    // Without a channel there is no data section in the offer, and nothing for
    // the agent to gather candidates for.
    try {
      pc.createDataChannel('relay-test');
    } catch {}
    Promise.resolve()
      .then(() => pc.createOffer())
      .then((offer) => pc.setLocalDescription(offer))
      .catch((err) => {
        const reason = String(err?.message ?? err);
        finish(refusal([fault(`The test could not be started: ${reason}`, 'relay.testFailed', { reason })]));
      });
  });
}
