// End-to-end scenario: two people use the real app in two tabs of one headless
// Chrome. Tabs find each other over BroadcastChannel and the mock tracker
// (never real trackers). Run by scripts/test-browser.js.

import path from 'node:path';
import { createIdentity } from '../../src/core/identity.js';

const js = (value) => JSON.stringify(value);

/** DOM helpers evaluated inside a page. */
function ui(page) {
  return {
    page,
    fill: (selector, value) =>
      page.evaluate(`(() => {
        const el = document.querySelector(${js(selector)});
        if (!el) throw new Error('missing ' + ${js(selector)});
        el.value = ${js(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`),
    click: (selector) =>
      page.evaluate(`(() => {
        const el = document.querySelector(${js(selector)});
        if (!el) throw new Error('missing ' + ${js(selector)});
        el.click();
      })()`),
    go: (hash) => page.evaluate(`location.hash = ${js(hash)}`),
    text: (selector) => page.evaluate(`document.querySelector(${js(selector)})?.textContent ?? null`),
    /** The post card whose text equals `text`, as a selector-friendly check. */
    postExpr: (text, inner = '') =>
      `[...document.querySelectorAll('.post')].find((p) => p.querySelector('.post-text')?.textContent === ${js(text)})${inner}`,
  };
}

async function createProfile(u, name, bio) {
  await u.page.waitFor(`document.querySelector('.welcome input[name=name]')`, { message: `${name}: welcome form` });
  await u.fill('.welcome input[name=name]', name);
  await u.fill('.welcome textarea[name=bio]', bio);
  await u.click('.welcome button[type=submit]');
  await u.page.waitFor(`document.querySelector('.composer textarea')`, { message: `${name}: composer after onboarding` });
}

async function post(u, text) {
  await u.fill('.composer textarea', text);
  await u.click('.composer button[type=submit]');
  await u.page.waitFor(u.postExpr(text), { message: `own post "${text}"` });
}

export async function runAppScenario({ chrome, base, trackerUrl, screenshotDir = null }) {
  const results = [];
  const step = async (name, fn) => {
    const started = Date.now();
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - started });
    } catch (err) {
      results.push({ name, ok: false, error: err.message });
      throw err; // later steps depend on earlier ones
    }
  };
  const shot = async (page, name) => screenshotDir && page.screenshot(path.join(screenshotDir, `${name}.png`));
  const appUrl = (profile) => `${base}/?profile=${profile}&trackers=${encodeURIComponent(trackerUrl)}`;

  let alice, bob, aliceId;
  try {
    await step('alice creates a profile and posts', async () => {
      alice = ui(await chrome.openPage(appUrl('alice')));
      if (screenshotDir) await alice.page.setColorScheme('light'); // headless defaults to dark
      await shot(alice.page, '01-welcome');
      await createProfile(alice, 'Alice', 'Distributed systems enthusiast.');
      await post(alice, 'Hello from Alice! 👋');
      aliceId = await alice.page.evaluate(`document.querySelector('.post .id').title`);
    });

    await step('bob joins and the tabs connect', async () => {
      bob = ui(await chrome.openPage(appUrl('bob')));
      if (screenshotDir) await bob.page.setColorScheme('light');
      await createProfile(bob, 'Bob', 'Here for the gossip.');
      await bob.page.waitFor(`document.querySelector('.net-pill').textContent.includes('1 peer')`, { message: 'bob: 1 peer' });
      await alice.page.waitFor(`document.querySelector('.net-pill').textContent.includes('1 peer')`, { message: 'alice: 1 peer' });
    });

    await step("bob sees alice's post under Everyone, with her name", async () => {
      await bob.go('#/everyone');
      await bob.page.waitFor(bob.postExpr('Hello from Alice! 👋'), { message: "alice's post at bob" });
      const author = await bob.page.evaluate(bob.postExpr('Hello from Alice! 👋', `?.querySelector('.author').textContent`));
      if (author !== 'Alice') throw new Error(`author shown as ${author}`);
    });

    await step('a like reaches the author', async () => {
      await bob.page.evaluate(bob.postExpr('Hello from Alice! 👋', `.querySelector('.like').click()`));
      await bob.page.waitFor(bob.postExpr('Hello from Alice! 👋', `?.querySelector('.like[aria-pressed=true] .like-count')?.textContent === '1'`), {
        message: 'like shown at bob',
      });
      await alice.page.waitFor(alice.postExpr('Hello from Alice! 👋', `?.querySelector('.like-count')?.textContent === '1'`), {
        message: 'like count at alice',
      });
    });

    await step("following puts alice's posts in bob's home feed", async () => {
      await bob.go('#/home');
      await bob.page.waitFor(`document.querySelector('.empty')`, { message: 'empty home before following' });
      await bob.go('#/everyone');
      await bob.page.waitFor(bob.postExpr('Hello from Alice! 👋', `?.querySelector('.follow')`));
      await bob.page.evaluate(bob.postExpr('Hello from Alice! 👋', `.querySelector('.follow').click()`));
      await bob.go('#/home');
      await bob.page.waitFor(bob.postExpr('Hello from Alice! 👋'), { message: "alice's post in bob's home" });
    });

    await step('no stray "null" or "undefined" text in any section', async () => {
      for (const hash of ['#/home', '#/everyone', '#/people', '#/network', '#/me']) {
        await bob.go(hash);
        await new Promise((r) => setTimeout(r, 150));
        const stray = await bob.page.evaluate(
          `[...document.querySelector('.content').childNodes].flatMap((n) => [...n.childNodes]).some((n) => n.nodeType === 3 && /^(null|undefined)$/.test(n.textContent.trim()))`,
        );
        if (stray) throw new Error(`stray text node in ${hash}`);
      }
    });

    await step('alice sees bob in People, with his bio', async () => {
      await alice.go('#/people');
      await alice.page.waitFor(
        `[...document.querySelectorAll('.person-row')].some((r) => r.querySelector('.author').textContent === 'Bob' && r.querySelector('.bio')?.textContent === 'Here for the gossip.')`,
        { message: 'bob in alice people list' },
      );
      await alice.go(`#/u/${aliceId}`); // own id routes to the profile section
      await alice.page.waitFor(`location.hash === '#/u/${aliceId}' && document.querySelector('.profile-form')`, { message: 'own id -> profile' });
    });

    await step('markup in posts is shown as text, never executed', async () => {
      const payload = '<img src=x onerror="window.__pwned=1"><b>bold?</b>';
      await bob.go('#/home');
      await post(bob, payload);
      await alice.go('#/everyone');
      await alice.page.waitFor(alice.postExpr(payload), { message: 'payload post at alice' });
      const unsafe = await alice.page.evaluate(`!!document.querySelector('.post-text img, .post-text b') || window.__pwned === 1`);
      if (unsafe) throw new Error('post markup was interpreted');
    });

    await step('the network section lists the peer and its source', async () => {
      await alice.go('#/network');
      await alice.page.waitFor(
        `[...document.querySelectorAll('.status-list li')].some((li) => li.querySelector('.author')?.textContent === 'Bob' && ['this browser', 'internet'].includes(li.querySelector('.badge')?.textContent))`,
        { message: 'bob in peers list' },
      );
      await alice.page.waitFor(`document.querySelector('.status-list.trackers .dot.open')`, { message: 'mock tracker connected' });
    });

    await step("bob is in alice's author room because he follows her, and in his own", async () => {
      await bob.go('#/me');
      await bob.page.waitFor(`document.querySelector('.full-id')`, { message: "bob's id" });
      const bobId = await bob.text('.full-id');
      await bob.go('#/network');
      const room = (id) => `document.querySelector('.rooms li[data-author="${id}"] .badge')?.textContent`;
      await bob.page.waitFor(`${room(aliceId)} === 'following'`, { message: "alice's room at bob" });
      await bob.page.waitFor(`${room(bobId)} === 'your room'`, { message: "bob's own room" });
      // Alice is connected to bob, who wants her log: her own room counts him.
      await alice.page.waitFor(
        `document.querySelector('.rooms li[data-author="${aliceId}"] .room-count')?.textContent.startsWith('1 connected')`,
        { message: "bob counted in alice's own room" },
      );
    });

    await step("opening an unknown person's profile looks for them in their room", async () => {
      const { id } = await createIdentity(); // nobody has anything from this person
      await bob.go(`#/u/${id}`);
      await bob.page.waitFor(`document.querySelector('.person .searching')?.textContent.startsWith('Looking for their posts')`, {
        message: 'searching notice',
      });
      await bob.go('#/network');
      await bob.page.waitFor(`document.querySelector('.rooms li[data-author="${id}"] .badge')?.textContent === 'viewed recently'`, {
        message: 'on-demand room kept after leaving the profile',
      });
    });

    await step('a second tab with the same profile is refused', async () => {
      const dup = await chrome.openPage(appUrl('alice'));
      await dup.waitFor(`document.querySelector('.fatal h1')?.textContent === 'Already open in another tab'`);
      await dup.close();
    });

    await step('posts and profile survive a reload', async () => {
      await alice.page.evaluate('location.reload()');
      await alice.page.waitFor(`document.querySelector('.me-name')?.textContent === 'Alice'`, { message: 'name after reload' });
      await alice.go('#/everyone');
      await alice.page.waitFor(alice.postExpr('Hello from Alice! 👋'), { message: 'post after reload' });
    });

    if (screenshotDir) {
      await step('screenshots', async () => {
        for (const [hash, name] of [['#/everyone', '02-everyone'], ['#/people', '03-people'], ['#/network', '04-network'], ['#/me', '05-profile']]) {
          await alice.go(hash);
          await new Promise((r) => setTimeout(r, 300));
          await shot(alice.page, name);
        }
        await bob.go(`#/u/${aliceId}`);
        await new Promise((r) => setTimeout(r, 300));
        await shot(bob.page, '06-person');
        await alice.page.setColorScheme('dark');
        await alice.go('#/everyone');
        await new Promise((r) => setTimeout(r, 300));
        await shot(alice.page, '07-dark');
        await alice.page.setColorScheme('light');
        await alice.page.setViewport(390, 844, true);
        await new Promise((r) => setTimeout(r, 300));
        await shot(alice.page, '08-mobile');
      });
    }
  } catch {
    // the failing step is already recorded
  }
  const errors = [...(alice?.page.errors ?? []), ...(bob?.page.errors ?? [])];
  if (errors.length) results.push({ name: 'no page errors', ok: false, error: errors.join('\n') });
  return results;
}
