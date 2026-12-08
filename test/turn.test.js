import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTurnUrl, parseTurnUrls, turnIssues, turnConfig, testRelay, NO_TURN } from '../src/net/turn.js';

const STUN = [{ urls: ['stun:stun.example.com:3478'] }];
const url = (input) => parseTurnUrl(input).url ?? null;
const errorOf = (input) => parseTurnUrl(input).error ?? null;

test('parseTurnUrl keeps turn: and turns: addresses, normalized', () => {
  assert.equal(url('turns:relay.example.com:443'), 'turns:relay.example.com:443');
  assert.equal(url('turn:relay.example.com'), 'turn:relay.example.com');
  assert.equal(url('  TURNS:Relay.Example.COM:443  '), 'turns:relay.example.com:443');
  assert.equal(url('turns:relay.example.com:443?transport=TCP'), 'turns:relay.example.com:443?transport=tcp');
  assert.equal(url('turn:relay.example.com:03478'), 'turn:relay.example.com:3478');
  assert.equal(url('turn:[2001:db8::1]:3478'), 'turn:[2001:db8::1]:3478');
  assert.equal(url('turn:[2001:db8::1]'), 'turn:[2001:db8::1]');
});

test('parseTurnUrl explains what is wrong, in words for the person who typed it', () => {
  // The mistake worth catching well: a STUN address in the relay field. It
  // would parse as nothing and silently leave relayOnly impossible.
  assert.match(errorOf('stun:stun.example.com:3478'), /STUN/);
  assert.match(errorOf('stuns:stun.example.com:5349'), /STUN/);
  // The other common ones: a scheme copied from a web address, and "//".
  assert.match(errorOf('https://relay.example.com'), /not a relay address/);
  assert.match(errorOf('turns://relay.example.com:443'), /“\/\/”/);
  assert.match(errorOf('turn:user:pass@relay.example.com'), /own fields/);
  assert.match(errorOf('turns:relay.example.com:443/announce'), /nothing after the host/);
  assert.match(errorOf('turns:relay.example.com:443?transport=sctp'), /transport=udp/);
  assert.match(errorOf('turns:relay.example.com:0'), /not a port number/);
  assert.match(errorOf('turns:relay.example.com:70000'), /not a port number/);
  assert.match(errorOf('turns:relay.example.com:https'), /not a port number/);
  assert.match(errorOf('turn:2001:db8::1'), /\[brackets\]/);
  assert.match(errorOf('turn:[2001:db8::1:3478'), /never closed/);
  assert.match(errorOf('turns:'), /No host/);
  assert.match(errorOf('relay.example.com'), /start with/);
  assert.match(errorOf(''), /Empty/);
  assert.match(errorOf(undefined), /Empty/);
});

test('parseTurnUrls splits on space, comma and newline, deduplicates, and reports each bad one', () => {
  const { urls, errors } = parseTurnUrls('turns:a.example:443\n turn:b.example, turns:A.Example:443\nnope:c.example');
  assert.deepEqual(urls, ['turns:a.example:443', 'turn:b.example']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^nope:c\.example — /);
  assert.deepEqual(parseTurnUrls('').urls, []);
  assert.deepEqual(parseTurnUrls(undefined).urls, []);
});

test('turnConfig without a usable relay is the STUN default, and never relay-only', () => {
  for (const turn of [undefined, NO_TURN, { urls: '   ' }, { urls: 'stun:stun.example.com:3478' }]) {
    assert.deepEqual(turnConfig(turn, STUN), { iceServers: STUN, iceTransportPolicy: 'all' });
  }
  // The important one: relayOnly on with no relay would gather no candidates
  // at all, so a saved or restored settings object cannot brick networking.
  assert.deepEqual(turnConfig({ urls: '', relayOnly: true }, STUN), { iceServers: STUN, iceTransportPolicy: 'all' });
  assert.deepEqual(turnConfig({ urls: 'rubbish', relayOnly: true }, STUN), { iceServers: STUN, iceTransportPolicy: 'all' });
});

test('turnConfig adds the relay beside STUN, with credentials when given', () => {
  const config = turnConfig({ urls: 'turns:relay.example.com:443', username: 'u', credential: 'p' }, STUN);
  assert.equal(config.iceTransportPolicy, 'all');
  assert.deepEqual(config.iceServers, [...STUN, { urls: ['turns:relay.example.com:443'], username: 'u', credential: 'p' }]);
});

// A browser throws from the RTCPeerConnection constructor when a turn: entry
// has no credentials, which would break every connection the app makes — not
// only the relay. An address without them is therefore not a usable relay.
test('a relay without credentials is refused, not passed to the browser', () => {
  for (const half of [
    { username: '', credential: '' },
    { username: 'u', credential: '' },
    { username: '', credential: 'p' },
    {},
  ]) {
    const turn = { urls: 'turns:relay.example.com:443', ...half };
    assert.match(turnIssues(turn).join(' '), /needs a user name and a password/i, JSON.stringify(half));
    assert.deepEqual(turnConfig(turn, STUN), { iceServers: STUN, iceTransportPolicy: 'all' }, JSON.stringify(half));
  }
});

test('turnIssues is quiet about credentials when there is no address to need them', () => {
  assert.deepEqual(turnIssues(NO_TURN), []);
  assert.deepEqual(turnIssues({ urls: '' }), []);
  assert.deepEqual(turnIssues(undefined), []);
  assert.deepEqual(turnIssues({ urls: 'turns:relay.example.com:443', username: 'u', credential: 'p' }), []);
});

test('turnIssues reports a bad address and missing credentials together', () => {
  const issues = turnIssues({ urls: 'turns:good.example:443\nstun:bad.example:3478' });
  assert.equal(issues.length, 2);
  assert.match(issues[0], /STUN/);
  assert.match(issues[1], /user name and a password/);
});

test('relay-only mode drops the STUN servers, which would gather nothing', () => {
  const config = turnConfig({ urls: 'turns:relay.example.com:443', username: 'u', credential: 'p', relayOnly: true }, STUN);
  assert.equal(config.iceTransportPolicy, 'relay');
  assert.deepEqual(config.iceServers, [{ urls: ['turns:relay.example.com:443'], username: 'u', credential: 'p' }]);
});

test('every relay address is offered to one ICE server entry', () => {
  const turn = { urls: 'turns:a.example:443\nturn:b.example:3478', username: 'u', credential: 'p', relayOnly: true };
  const { iceServers } = turnConfig(turn, STUN);
  assert.deepEqual(iceServers, [{ urls: ['turns:a.example:443', 'turn:b.example:3478'], username: 'u', credential: 'p' }]);
});

// ---------------------------------------------------------------- testRelay

const RELAY = { urls: 'turns:relay.example.com:443', username: 'u', credential: 'p' };

/**
 * A stand-in RTCPeerConnection that replays ICE events once the offer is set.
 * `script` entries are { candidate } or { error }; end with { candidate: null }
 * for "gathering finished", or leave it out to go quiet and let the test time out.
 */
function fakeConnections(script) {
  const made = [];
  const connect = (config) => {
    const pc = {
      config,
      closed: false,
      channels: [],
      createDataChannel: (label) => pc.channels.push(label),
      createOffer: async () => ({ type: 'offer', sdp: 'v=0' }),
      setLocalDescription: async () => {
        for (const event of script) {
          if (event.error) pc.onicecandidateerror?.(event.error);
          else pc.onicecandidate?.({ candidate: event.candidate });
        }
      },
      close: () => {
        pc.closed = true;
      },
    };
    made.push(pc);
    return pc;
  };
  return { connect, made };
}

test('testRelay says what is wrong before opening a connection', async () => {
  const { connect, made } = fakeConnections([]);
  assert.match((await testRelay(NO_TURN, { connect })).message, /Fill in a relay address/);
  // A STUN address is not an empty field: say which mistake it is.
  assert.match((await testRelay({ urls: 'stun:x.example:3478' }, { connect })).message, /STUN/);
  // Testing without credentials would only reproduce the constructor's throw.
  assert.match((await testRelay({ urls: 'turns:relay.example.com:443' }, { connect })).message, /user name and a password/);
  assert.equal(made.length, 0, 'nothing is dialed for a relay that cannot be used');
});

test('testRelay reports success on a relay candidate, and closes the connection', async () => {
  const { connect, made } = fakeConnections([{ candidate: { type: 'relay', address: '198.51.100.7' } }]);
  const result = await testRelay(RELAY, { connect });
  assert.equal(result.ok, true);
  assert.match(result.message, /works/);
  assert.match(result.message, /198\.51\.100\.7/);
  assert.equal(made[0].closed, true);
  assert.deepEqual(made[0].channels, ['relay-test'], 'a channel, or nothing would be gathered');
});

test('testRelay always gathers relay-only, so the answer is unambiguous', async () => {
  const { connect, made } = fakeConnections([{ candidate: { type: 'relay' } }]);
  // relayOnly is off in the settings, but the test must still force it.
  await testRelay({ ...RELAY, relayOnly: false }, { connect });
  assert.equal(made[0].config.iceTransportPolicy, 'relay');
  assert.deepEqual(made[0].config.iceServers, [{ urls: [RELAY.urls], username: 'u', credential: 'p' }]);
});

test('testRelay turns the relay’s own error code into something readable', async () => {
  const cases = [
    [401, /rejected the user name and password/],
    [441, /rejected the user name and password/],
    [701, /could not be reached at all/],
    [486, /quota/],
    [508, /no capacity/],
  ];
  for (const [errorCode, expected] of cases) {
    const { connect } = fakeConnections([{ error: { errorCode } }, { candidate: null }]);
    const result = await testRelay(RELAY, { connect });
    assert.equal(result.ok, false);
    assert.match(result.message, expected, `code ${errorCode}`);
  }
});

test('testRelay passes an unknown error code through with its text and server', async () => {
  const { connect } = fakeConnections([
    { error: { errorCode: 599, errorText: 'Weird', url: 'turns:relay.example.com:443' } },
    { candidate: null },
  ]);
  const { ok, message } = await testRelay(RELAY, { connect });
  assert.equal(ok, false);
  assert.match(message, /599/);
  assert.match(message, /Weird/);
  assert.match(message, /turns:relay\.example\.com:443/);
});

test('testRelay admits it when gathering ends with no address and no explanation', async () => {
  const { connect } = fakeConnections([{ candidate: null }]);
  const { ok, message } = await testRelay(RELAY, { connect });
  assert.equal(ok, false);
  assert.match(message, /no address, without saying why/);
});

test('testRelay ignores candidates that are not relays, and keeps waiting', async () => {
  const { connect } = fakeConnections([{ candidate: { type: 'srflx' } }, { candidate: null }]);
  assert.equal((await testRelay(RELAY, { connect })).ok, false);
});

test('testRelay gives up on a silent relay, keeping what it was told on the way', async () => {
  const quiet = fakeConnections([]);
  const result = await testRelay(RELAY, { connect: quiet.connect, timeout: 20 });
  assert.equal(result.ok, false);
  assert.match(result.message, /did not answer in time/);
  assert.equal(quiet.made[0].closed, true);

  const errored = fakeConnections([{ error: { errorCode: 701 } }]); // error, then silence
  const second = await testRelay(RELAY, { connect: errored.connect, timeout: 20 });
  assert.match(second.message, /could not be reached/, 'the error beats the timeout message');
});

test('testRelay reports a browser that refuses the configuration instead of throwing', async () => {
  const result = await testRelay(RELAY, {
    connect: () => {
      throw new Error('bad ICE server');
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /browser refused the relay: bad ICE server/);
});

test('testRelay never settles twice, however many events arrive', async () => {
  const { connect } = fakeConnections([
    { candidate: { type: 'relay', address: '198.51.100.7' } },
    { error: { errorCode: 401 } },
    { candidate: null },
  ]);
  const result = await testRelay(RELAY, { connect });
  assert.equal(result.ok, true, 'the first answer stands');
});
