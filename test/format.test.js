import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceNameFrom, splitLinks } from '../src/ui/lib/format.js';

const links = (text) => splitLinks(text).filter((p) => p.href);

test('splitLinks: plain text stays one part', () => {
  assert.deepEqual(splitLinks('hello world'), [{ text: 'hello world' }]);
  assert.deepEqual(splitLinks(''), []);
});

test('splitLinks: finds http(s) and www links in text', () => {
  assert.deepEqual(splitLinks('see https://example.com/a?b=1#c now'), [
    { text: 'see ' },
    { text: 'https://example.com/a?b=1#c', href: 'https://example.com/a?b=1#c' },
    { text: ' now' },
  ]);
  assert.deepEqual(links('go to www.example.org'), [{ text: 'www.example.org', href: 'https://www.example.org/' }]);
  assert.equal(links('a http://x.io b https://y.io').length, 2);
});

test('splitLinks: leaves sentence punctuation and unmatched brackets out of the link', () => {
  assert.equal(links('Look: https://example.com.')[0].text, 'https://example.com');
  assert.equal(links('(see https://example.com)')[0].text, 'https://example.com');
  assert.equal(links('https://en.wikipedia.org/wiki/Foo_(bar)')[0].text, 'https://en.wikipedia.org/wiki/Foo_(bar)');
});

test('splitLinks: never links other schemes', () => {
  assert.deepEqual(links('javascript:alert(1) data:text/html,x file:///etc/passwd'), []);
});

test('splitLinks: rejoining the parts gives back the text', () => {
  const text = 'a https://x.io/(y), www.z.com! end';
  assert.equal(splitLinks(text).map((p) => p.text).join(''), text);
});

test('deviceNameFrom: browser and system from a user agent', () => {
  const ua = {
    'Chrome on Mac': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    'Safari on iPhone': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    'Firefox on Android': 'Mozilla/5.0 (Android 14; Mobile; rv:130.0) Gecko/130.0 Firefox/130.0',
    'Edge on Windows': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0',
  };
  for (const [name, agent] of Object.entries(ua)) assert.equal(deviceNameFrom(agent), name);
  assert.equal(deviceNameFrom(''), 'New device');
});
