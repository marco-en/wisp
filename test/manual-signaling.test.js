import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeSignal, decodeSignal } from '../src/net/manual-signaling.js';
import { b64url, utf8 } from '../src/core/encoding.js';

// Shaped like a real offer; the content doesn't matter to the codec.
const sdp = ['v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host', 'a=ice-ufrag:abcd', 'a=ice-pwd:0123456789abcdef01234567',
  'a=fingerprint:sha-256 ' + Array(32).fill('AB').join(':'), 'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000', ''].join('\r\n');

async function rawCode(object) {
  const stream = new Blob([utf8(JSON.stringify(object))]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return 'p2ps1.' + b64url(new Uint8Array(await new Response(stream).arrayBuffer()));
}

test('round-trips offers and answers', async () => {
  for (const type of ['offer', 'answer']) {
    const code = await encodeSignal({ type, sdp });
    assert.match(code, /^p2ps1\.[A-Za-z0-9_-]+$/);
    assert.ok(code.length < sdp.length, 'compressed code is shorter than the SDP');
    assert.deepEqual(await decodeSignal(code, type), { type, sdp });
  }
});

test('tolerates whitespace added by copy/paste', async () => {
  const code = await encodeSignal({ type: 'offer', sdp });
  const mangled = `  ${code.slice(0, 20)}\n${code.slice(20, 40)} \r\n${code.slice(40)}\n`;
  assert.deepEqual(await decodeSignal(mangled, 'offer'), { type: 'offer', sdp });
});

test('explains a code of the wrong kind', async () => {
  const answer = await encodeSignal({ type: 'answer', sdp });
  await assert.rejects(decodeSignal(answer, 'offer'), /reply code, not an invite/);
  const offer = await encodeSignal({ type: 'offer', sdp });
  await assert.rejects(decodeSignal(offer, 'answer'), /invite, not a reply code/);
});

test('rejects things that are not invite codes', async () => {
  await assert.rejects(decodeSignal('hello', 'offer'), /not an invite code/);
  await assert.rejects(decodeSignal(null, 'offer'), /not an invite code/);
  await assert.rejects(decodeSignal('p2ps1.' + 'A'.repeat(40000), 'offer'), /not an invite code/);
});

test('rejects damaged codes', async () => {
  const code = await encodeSignal({ type: 'offer', sdp });
  await assert.rejects(decodeSignal(code.slice(0, -10), 'offer'), /damaged/);
  await assert.rejects(decodeSignal('p2ps1.!!!!', 'offer'), /damaged/);
  await assert.rejects(decodeSignal(await rawCode({ t: 'offer', s: 'not sdp' }), 'offer'), /damaged/);
  await assert.rejects(decodeSignal(await rawCode([1, 2]), 'offer'), /damaged/);
});

test('refuses codes that decompress to something huge', async () => {
  const bomb = await rawCode({ t: 'offer', s: 'v=0' + ' '.repeat(10 * 1024 * 1024) });
  assert.ok(bomb.length < 32 * 1024, 'the bomb itself is small');
  await assert.rejects(decodeSignal(bomb, 'offer'), /too large/);
});

test('refuses to encode invalid descriptions', async () => {
  await assert.rejects(encodeSignal({ type: 'offer', sdp: 'nope' }), TypeError);
  await assert.rejects(encodeSignal(null), TypeError);
});
