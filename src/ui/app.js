// The user interface: a hash-routed single page with plain DOM rendering.
//
// Each section has a "head" (forms and other stateful elements, built when the
// section is opened) and a "body" (derived from the data, rebuilt whenever the
// store, peers or network status change). Inputs only live in heads, so typing
// is never interrupted by incoming data.
//
// Routes: #/home  #/everyone  #/people  #/network  #/me  #/u/<author id>

import { h, plural, timeAgo, avatar, copyText } from './dom.js';
import { buildViews, shortId, sortTime } from '../core/views.js';
import { isAuthorId, LIMITS } from '../core/feed.js';
import { AUTHOR_TOPIC_PREFIX } from '../net/network.js';

const TABS = [
  { id: 'home', label: 'Home' },
  { id: 'everyone', label: 'Everyone' },
  { id: 'people', label: 'People' },
  { id: 'network', label: 'Network' },
  { id: 'me', label: 'Profile' },
];

const PAGE_SIZE = 50;
const RENDER_DELAY_MS = 50;
const CLOCK_TICK_MS = 30_000;

const SOURCE_LABELS = { internet: 'internet', local: 'this browser', manual: 'invite' };
const ROOM_REASONS = { own: 'your room', viewing: 'viewing', follow: 'following', recent: 'viewed recently', leaving: 'leaving' };

function parseRoute(hash) {
  const [section, arg] = hash.replace(/^#\/?/, '').split('/');
  if (section === 'u' && isAuthorId(arg)) return { tab: 'person', id: arg };
  return { tab: TABS.some((t) => t.id === section) ? section : 'home' };
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const nameNode = (name) => (name ? name : h('span', { class: 'unnamed' }, 'Unnamed'));

export class App {
  #root;
  #store;
  #swarm;
  #network;
  #rooms;
  #identity;
  #settings;
  #saveSettings;
  #profileName;

  #views = null;
  #route = { tab: 'home' };
  #limit = PAGE_SIZE;
  #renderTimer = null;
  #headHasProfile = null;

  // Persistent elements (survive re-renders and section changes).
  #nav;
  #head;
  #body;
  #netPill;
  #meLink;
  #toastEl;
  #toastTimer;
  #composerEl = null;
  #inviteEl = null;

  constructor({ root, store, swarm, network, rooms = null, identity, settings, saveSettings, profileName }) {
    this.#root = root;
    this.#store = store;
    this.#swarm = swarm;
    this.#network = network;
    this.#rooms = rooms;
    this.#identity = identity;
    this.#settings = settings;
    this.#saveSettings = saveSettings;
    this.#profileName = profileName;
  }

  get #me() {
    return this.#identity.id;
  }

  start() {
    this.#buildShell();
    window.addEventListener('hashchange', () => this.#onRoute());
    this.#store.on('message', () => this.#scheduleRender());
    this.#swarm.on('peers', () => this.#scheduleRender());
    this.#network.on('status', () => this.#scheduleRender());
    this.#rooms?.on('change', () => this.#scheduleRender());
    setInterval(() => this.#scheduleRender(), CLOCK_TICK_MS);
    this.#onRoute();
  }

  // ------------------------------------------------------------ rendering

  #buildShell() {
    this.#netPill = h('a', { class: 'net-pill', href: '#/network', title: 'Network' });
    this.#meLink = h('a', { class: 'me-link', href: '#/me', title: 'Your profile' });
    this.#nav = h(
      'nav',
      { class: 'tabs', 'aria-label': 'Sections' },
      TABS.map((t) => h('a', { href: `#/${t.id}`, dataset: { tab: t.id } }, t.label)),
    );
    this.#head = h('div', { class: 'head' });
    this.#body = h('div', { class: 'body' });
    this.#toastEl = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
    this.#root.replaceChildren(
      h(
        'header',
        { class: 'topbar' },
        h('a', { class: 'brand', href: '#/home' }, 'p2p', h('span', { class: 'brand-dot' }, '·'), 'social'),
        h('div', { class: 'topbar-right' }, this.#netPill, this.#meLink),
      ),
      h('div', { class: 'layout' }, this.#nav, h('main', { class: 'content' }, this.#head, this.#body)),
      this.#toastEl,
    );
  }

  #onRoute() {
    const route = parseRoute(location.hash);
    this.#route = route.tab === 'person' && route.id === this.#me ? { tab: 'me' } : route;
    this.#rooms?.view(this.#route.tab === 'person' ? this.#route.id : null);
    this.#limit = PAGE_SIZE;
    this.#views = buildViews(this.#store, this.#me);
    this.#renderHead();
    this.#renderShell();
    this.#renderBody();
    window.scrollTo(0, 0);
  }

  #scheduleRender() {
    if (this.#renderTimer) return;
    this.#renderTimer = setTimeout(() => {
      this.#renderTimer = null;
      this.#views = buildViews(this.#store, this.#me);
      // The home head switches from onboarding to the composer once a profile exists.
      if (this.#route.tab === 'home' && this.#hasProfile() !== this.#headHasProfile) this.#renderHead();
      this.#renderShell();
      this.#renderBody();
    }, RENDER_DELAY_MS);
  }

  #hasProfile() {
    return this.#views.profiles.has(this.#me);
  }

  #renderShell() {
    const peers = this.#swarm.peers().filter((p) => p.remote).length;
    const searching = this.#network.internetEnabled || this.#network.localEnabled;
    this.#netPill.replaceChildren(
      h('span', { class: `dot ${peers ? 'open' : searching ? 'connecting' : 'off'}` }),
      plural(peers, 'peer'),
    );
    const name = this.#views.nameOf(this.#me);
    this.#meLink.replaceChildren(avatar(this.#me, name, 'small'), h('span', { class: 'me-name' }, name ?? 'You'));
    for (const link of this.#nav.children) {
      const active = link.dataset.tab === this.#route.tab;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
  }

  #renderHead() {
    const { tab } = this.#route;
    let nodes = [];
    if (tab === 'home') {
      this.#headHasProfile = this.#hasProfile();
      nodes = this.#headHasProfile ? [this.#composer()] : [this.#profileForm({ welcome: true })];
    } else if (tab === 'everyone') {
      nodes = [h('p', { class: 'intro' }, 'Every post that has reached this device, newest first.')];
    } else if (tab === 'people') {
      nodes = [this.#followByIdForm()];
    } else if (tab === 'network') {
      nodes = this.#networkHead();
    } else if (tab === 'me') {
      nodes = [this.#profileForm({ welcome: false }), this.#identityCard()];
    }
    this.#head.replaceChildren(...nodes.filter(Boolean));
  }

  #renderBody() {
    const { tab } = this.#route;
    const v = this.#views;
    let nodes = [];
    if (tab === 'home') {
      nodes = this.#postList(
        v.homeFeed(),
        'Your home feed shows your posts and the people you follow. Find people under Everyone or People.',
      );
    } else if (tab === 'everyone') {
      nodes = this.#postList(v.posts, 'No posts yet. Connect to peers from the Network section, or write the first one.');
    } else if (tab === 'people') {
      nodes = this.#peopleList();
    } else if (tab === 'network') {
      nodes = this.#networkBody();
    } else if (tab === 'me') {
      nodes = [h('h2', { class: 'section-title' }, 'Your posts'), ...this.#postList(v.postsBy(this.#me), "You haven't posted yet.")];
    } else if (tab === 'person') {
      nodes = this.#personPage(this.#route.id);
    }
    // Builders may return null for optional parts; replaceChildren would print "null".
    this.#body.replaceChildren(...nodes.filter(Boolean));
  }

  // ------------------------------------------------------------ actions

  async #publish(type, body) {
    try {
      await this.#store.publish(this.#identity, type, body);
      return true;
    } catch (err) {
      this.#toast(`Could not publish: ${err.message}`, 'error');
      return false;
    }
  }

  #toast(text, kind = 'info') {
    clearTimeout(this.#toastTimer);
    this.#toastEl.textContent = text;
    this.#toastEl.className = `toast visible ${kind}`;
    this.#toastTimer = setTimeout(() => (this.#toastEl.className = 'toast'), 4000);
  }

  // ------------------------------------------------------------ posts

  #composer() {
    if (this.#composerEl) return this.#composerEl;
    const textarea = h('textarea', {
      name: 'text',
      rows: 3,
      maxlength: LIMITS.postLength,
      placeholder: "What's on your mind?",
      'aria-label': 'New post',
    });
    const counter = h('span', { class: 'counter' });
    const button = h('button', { type: 'submit', class: 'primary', disabled: true }, 'Post');
    const update = () => {
      const left = LIMITS.postLength - textarea.value.length;
      counter.textContent = left < 500 ? String(left) : '';
      button.disabled = textarea.value.trim() === '';
    };
    const form = h(
      'form',
      {
        class: 'card composer',
        onsubmit: async (event) => {
          event.preventDefault();
          const text = textarea.value.trim();
          if (!text) return;
          button.disabled = true;
          if (await this.#publish('post', { text })) textarea.value = '';
          update();
        },
      },
      textarea,
      h('div', { class: 'composer-bar' }, h('span', { class: 'hint' }, 'Ctrl/⌘ + Enter to post'), counter, button),
    );
    textarea.addEventListener('input', update);
    textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        form.requestSubmit();
      }
    });
    this.#composerEl = form;
    return form;
  }

  #postList(entries, emptyText) {
    if (!entries.length) return [h('p', { class: 'empty' }, emptyText)];
    const shown = entries.slice(0, this.#limit);
    return [
      h('div', { class: 'posts' }, shown.map((entry) => this.#postCard(entry))),
      entries.length > shown.length
        ? h('button', { class: 'more', onclick: () => ((this.#limit += PAGE_SIZE), this.#renderBody()) }, 'Show more')
        : null,
    ];
  }

  #postCard(entry) {
    const v = this.#views;
    const { author, ts, body } = entry.msg;
    const name = v.nameOf(author);
    const likers = v.likesOf(entry.id);
    const liked = likers.has(this.#me);
    return h(
      'article',
      { class: 'card post', dataset: { id: entry.id } },
      h('a', { href: `#/u/${author}`, class: 'avatar-link', tabindex: '-1' }, avatar(author, name)),
      h(
        'div',
        { class: 'post-main' },
        h(
          'header',
          { class: 'post-head' },
          h('a', { class: 'author', href: `#/u/${author}` }, nameNode(name)),
          h('span', { class: 'id mono', title: author }, shortId(author)),
          h('span', { class: 'time', title: new Date(ts).toLocaleString() }, timeAgo(sortTime(entry))),
        ),
        h('p', { class: 'post-text' }, body.text),
        h(
          'footer',
          { class: 'post-actions' },
          h(
            'button',
            {
              class: liked ? 'like on' : 'like',
              'aria-pressed': String(liked),
              'aria-label': liked ? 'Unlike' : 'Like',
              onclick: () => this.#publish('like', { target: entry.id, value: !liked }),
            },
            h('span', { class: 'heart', 'aria-hidden': 'true' }, liked ? '♥' : '♡'),
            h('span', { class: 'like-count' }, String(likers.size)),
          ),
          author !== this.#me && !v.isFollowing(author) ? this.#followButton(author, 'small') : null,
        ),
      ),
    );
  }

  // ------------------------------------------------------------ people

  #followButton(author, size = '') {
    const on = this.#views.isFollowing(author);
    return h(
      'button',
      {
        class: `follow ${on ? 'on' : ''} ${size}`.trim(),
        'aria-pressed': String(on),
        onclick: () => this.#publish('follow', { target: author, following: !on }),
      },
      on ? 'Following' : 'Follow',
    );
  }

  #followByIdForm() {
    const input = h('input', {
      name: 'id',
      placeholder: "Paste someone's ID",
      'aria-label': 'ID to follow',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    return h(
      'form',
      {
        class: 'card follow-form',
        onsubmit: async (event) => {
          event.preventDefault();
          const id = input.value.trim();
          if (!isAuthorId(id)) return this.#toast('That is not a valid ID: IDs are 43 characters long.', 'error');
          if (id === this.#me) return this.#toast("That's your own ID.", 'error');
          if (await this.#publish('follow', { target: id, following: true })) {
            input.value = '';
            this.#toast(
              this.#searching()
                ? 'Followed. Looking for people who have their posts…'
                : 'Followed. Their posts appear once a connected peer has them.',
            );
          }
        },
      },
      h('label', { class: 'form-label' }, 'Follow by ID'),
      h('div', { class: 'row' }, input, h('button', { type: 'submit', class: 'primary' }, 'Follow')),
    );
  }

  #peopleList() {
    const v = this.#views;
    const people = [...v.knownAuthors()].filter((a) => a !== this.#me);
    if (!people.length) {
      return [h('p', { class: 'empty' }, 'Nobody here yet. Connect to peers from the Network section, or follow someone by ID.')];
    }
    const key = (a) => [v.isFollowing(a) ? 0 : 1, v.nameOf(a) ? 0 : 1, (v.nameOf(a) ?? '').toLocaleLowerCase(), a];
    people.sort((a, b) => {
      const [ka, kb] = [key(a), key(b)];
      for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
      return 0;
    });
    return [h('section', { class: 'card people' }, people.map((a) => this.#personRow(a)))];
  }

  #personRow(author) {
    const v = this.#views;
    const name = v.nameOf(author);
    const bio = v.profiles.get(author)?.bio;
    return h(
      'div',
      { class: 'person-row' },
      avatar(author, name),
      h(
        'div',
        { class: 'person-main' },
        h(
          'div',
          { class: 'person-name' },
          h('a', { class: 'author', href: `#/u/${author}` }, nameNode(name)),
          h('span', { class: 'id mono', title: author }, shortId(author)),
        ),
        bio ? h('p', { class: 'bio' }, bio) : null,
        h('p', { class: 'meta' }, `${plural(v.postCountOf(author), 'post')} · ${plural(v.followersOf(author).size, 'follower')}`),
      ),
      this.#followButton(author),
    );
  }

  #personPage(author) {
    const v = this.#views;
    const name = v.nameOf(author);
    const bio = v.profiles.get(author)?.bio;
    const posts = v.postsBy(author);
    return [
      h(
        'section',
        { class: 'card person' },
        h(
          'div',
          { class: 'person-top' },
          avatar(author, name, 'large'),
          h('div', { class: 'person-title' }, h('h1', null, nameNode(name)), this.#idLine(author)),
          this.#followButton(author),
        ),
        bio ? h('p', { class: 'bio' }, bio) : null,
        h(
          'p',
          { class: 'meta' },
          `${plural(posts.length, 'post')} · ${plural(v.followersOf(author).size, 'follower')} · ${v.followingOf(author).size} following`,
        ),
        this.#store.latest(author) ? null : this.#notReachedYet(author),
      ),
      ...this.#postList(posts, 'No posts yet.'),
    ];
  }

  /** Whether rooms are actively looking for the people we follow and view. */
  #searching() {
    return Boolean(this.#rooms?.enabled && this.#network.internetEnabled);
  }

  #notReachedYet(author) {
    if (!this.#searching() || !this.#network.inRoom(author)) {
      return h('p', { class: 'muted' }, 'Nothing from this person has reached this device yet.');
    }
    const others = this.#network.rooms().find((r) => r.author === author)?.others;
    return h(
      'p',
      { class: 'muted searching' },
      h('span', { class: 'dot connecting' }),
      Number.isFinite(others) && others > 0
        ? `Looking for their posts: ${plural(others, 'peer')} in their room, connecting…`
        : 'Looking for their posts. Nobody who has them is online right now; this page fills in as soon as someone is.',
    );
  }

  #idLine(id) {
    const button = h(
      'button',
      {
        class: 'small',
        onclick: async () => {
          button.textContent = (await copyText(id)) ? 'Copied' : 'Copy failed';
          setTimeout(() => (button.textContent = 'Copy ID'), 1500);
        },
      },
      'Copy ID',
    );
    return h('div', { class: 'id-line' }, h('code', { class: 'mono full-id' }, id), button);
  }

  // ------------------------------------------------------------ profile

  #profileForm({ welcome }) {
    const current = this.#views.profiles.get(this.#me);
    const name = h('input', {
      name: 'name',
      required: true,
      maxlength: LIMITS.nameLength,
      value: current?.name ?? '',
      placeholder: 'Your name',
      autocomplete: 'nickname',
    });
    const bio = h('textarea', { name: 'bio', rows: 3, maxlength: LIMITS.bioLength, placeholder: 'A few words about you (optional)' });
    bio.value = current?.bio ?? '';
    const submit = h('button', { type: 'submit', class: 'primary' }, welcome ? 'Create profile' : 'Save');
    return h(
      'form',
      {
        class: welcome ? 'card profile-form welcome' : 'card profile-form',
        onsubmit: async (event) => {
          event.preventDefault();
          const trimmedName = name.value.trim();
          if (!trimmedName) return;
          const body = { name: trimmedName, enc: this.#identity.encryptionPublicKey };
          if (bio.value.trim()) body.bio = bio.value.trim();
          submit.disabled = true;
          const ok = await this.#publish('profile', body);
          submit.disabled = false;
          if (ok && !welcome) this.#toast('Profile saved.');
        },
      },
      welcome
        ? [
            h('h1', null, 'Welcome to p2p·social'),
            h(
              'p',
              null,
              'There is no account and no server. Your identity is a key pair created in this browser, and posts travel directly between browsers. Pick a name so people recognize you.',
            ),
          ]
        : h('h2', null, 'Your profile'),
      h('label', null, h('span', { class: 'form-label' }, 'Name'), name),
      h('label', null, h('span', { class: 'form-label' }, 'Bio'), bio),
      h('div', { class: 'row end' }, submit),
    );
  }

  #identityCard() {
    return h(
      'section',
      { class: 'card' },
      h('h2', null, 'Your ID'),
      h('p', null, 'Your ID is your public key. Share it so people can follow you.'),
      this.#idLine(this.#me),
      h(
        'p',
        { class: 'muted' },
        `Your keys exist only in this browser (profile slot "${this.#profileName}"). Clearing this site's data deletes your identity; backups arrive in a later version.`,
      ),
    );
  }

  // ------------------------------------------------------------ network

  #networkHead() {
    const settings = this.#settings;
    const toggle = (key, title, description, apply) => {
      const input = h('input', {
        type: 'checkbox',
        name: key,
        checked: settings[key],
        onchange: async () => {
          settings[key] = input.checked;
          apply(input.checked);
          await this.#saveSettings(settings);
        },
      });
      return h(
        'label',
        { class: 'toggle' },
        input,
        h('span', { class: 'toggle-text' }, h('strong', null, title), h('span', { class: 'muted' }, description)),
      );
    };
    return [
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Discovery'),
        toggle(
          'internet',
          'Internet',
          'Find peers through public WebTorrent trackers. Trackers see your IP address and that you use this app, never your posts.',
          (on) => (on ? this.#network.enableInternet() : this.#network.disableInternet()),
        ),
        toggle(
          'rooms',
          'Author rooms',
          "Find the people you follow: join a tracker room for each of them (and for yourself), where everyone who has their posts meets. Trackers learn whose posts your IP address is interested in.",
          (on) => this.#rooms?.setEnabled(on),
        ),
        toggle(
          'local',
          'Tabs in this browser',
          'Connect to other tabs of this browser. Open the app with ?profile=<name> to give a tab its own identity.',
          (on) => (on ? this.#network.enableLocal() : this.#network.disableLocal()),
        ),
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Invite codes'),
        h('p', { class: 'muted' }, 'Connect to someone directly, with no server at all: swap two codes over chat, email or anything else.'),
        this.#invitePanel(),
      ),
    ];
  }

  #networkBody() {
    const peers = this.#swarm.peers();
    const authors = this.#store.authors().length;
    return [
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'Trackers'),
        this.#network.internetEnabled
          ? h(
              'ul',
              { class: 'status-list trackers' },
              this.#network.trackerStatus().map((t) =>
                h(
                  'li',
                  null,
                  h('span', { class: `dot ${t.state}` }),
                  h('span', { class: 'mono' }, hostOf(t.url)),
                  h('span', { class: 'muted' }, t.state === 'open' ? 'connected' : t.state === 'connecting' ? 'connecting…' : t.error ?? 'disconnected'),
                ),
              ),
            )
          : h('p', { class: 'muted' }, 'Internet discovery is off.'),
      ),
      this.#roomsCard(),
      h(
        'section',
        { class: 'card' },
        h('h2', null, `Peers (${peers.length})`),
        peers.length
          ? h('ul', { class: 'status-list' }, peers.map((p) => this.#peerRow(p)))
          : h('p', { class: 'muted' }, 'No peers connected yet.'),
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'This device'),
        h('p', null, `${plural(this.#store.size, 'message')} from ${authors} ${authors === 1 ? 'person' : 'people'} stored in this browser.`),
      ),
    ];
  }

  #roomsCard() {
    if (!this.#rooms) return null;
    const rooms = this.#network.rooms();
    let content;
    if (!this.#rooms.enabled) content = h('p', { class: 'muted' }, 'Author rooms are off.');
    else if (!rooms.length) content = h('p', { class: 'muted' }, 'No rooms yet.');
    else {
      const order = (r) => (r.author === this.#me ? 0 : 1);
      rooms.sort((a, b) => order(a) - order(b));
      content = h(
        'ul',
        { class: 'status-list rooms' },
        rooms.map((room) => {
          const name = this.#views.nameOf(room.author);
          const reason = this.#rooms.reason(room.author);
          return h(
            'li',
            { dataset: { author: room.author } },
            h('span', { class: `dot ${room.holders ? 'open' : this.#network.internetEnabled ? 'connecting' : 'off'}` }),
            room.author === this.#me
              ? h('span', { class: 'author' }, 'You')
              : h('a', { class: 'author', href: `#/u/${room.author}` }, nameNode(name)),
            h('span', { class: 'badge' }, ROOM_REASONS[reason] ?? reason ?? ''),
            h(
              'span',
              { class: 'muted room-count' },
              `${room.holders} connected` + (room.others === null ? '' : ` · ${Number.isFinite(room.others) ? room.others : '?'} in room`),
            ),
          );
        }),
      );
    }
    return h(
      'section',
      { class: 'card' },
      h('h2', null, `Author rooms (${rooms.length})`),
      h('p', { class: 'muted' }, 'Tracker rooms where the people who have someone’s posts meet. "Connected" counts peers you are linked to that have them.'),
      content,
    );
  }

  #peerRow(peer) {
    const name = peer.remote ? this.#views.nameOf(peer.remote) : null;
    const roomAuthor = peer.topic?.startsWith(AUTHOR_TOPIC_PREFIX) ? peer.topic.slice(AUTHOR_TOPIC_PREFIX.length) : null;
    return h(
      'li',
      null,
      peer.remote ? avatar(peer.remote, name, 'small') : h('span', { class: 'dot connecting' }),
      peer.remote
        ? h('a', { class: 'author', href: `#/u/${peer.remote}` }, nameNode(name))
        : h('span', { class: 'muted' }, 'Handshaking…'),
      peer.remote ? h('span', { class: 'id mono' }, shortId(peer.remote)) : null,
      h('span', { class: 'badge' }, SOURCE_LABELS[peer.source] ?? peer.source ?? 'unknown'),
      roomAuthor
        ? h('span', { class: 'muted via' }, roomAuthor === this.#me ? 'via your room' : `via ${this.#views.nameOf(roomAuthor) ?? shortId(roomAuthor)}’s room`)
        : null,
      h('span', { class: 'muted' }, timeAgo(peer.since)),
    );
  }

  // ------------------------------------------------------------ invite codes

  #invitePanel() {
    if (!this.#inviteEl) {
      this.#inviteEl = h('div', { class: 'invite' });
      this.#inviteIdle();
    }
    return this.#inviteEl;
  }

  #inviteIdle() {
    this.#inviteEl.replaceChildren(
      h(
        'div',
        { class: 'row' },
        h('button', { class: 'primary', onclick: () => this.#inviteCreate() }, 'Create invite'),
        h('button', { onclick: () => this.#inviteAccept() }, 'I have an invite'),
      ),
    );
  }

  async #inviteCreate() {
    const panel = this.#inviteEl;
    panel.replaceChildren(h('p', { class: 'muted' }, 'Creating invite…'));
    let invite;
    try {
      invite = await this.#network.createInvite();
    } catch (err) {
      return this.#inviteFailed(err);
    }
    const reply = h('textarea', { name: 'reply', rows: 3, placeholder: 'Paste their reply code here', spellcheck: 'false' });
    const status = h('p', { class: 'invite-status' });
    const actions = h('div', { class: 'row' });
    const connect = h(
      'button',
      {
        class: 'primary',
        onclick: async () => {
          connect.disabled = true;
          try {
            await invite.complete(reply.value);
            status.textContent = 'Connecting…';
          } catch (err) {
            status.textContent = err.message;
            connect.disabled = false;
          }
        },
      },
      'Connect',
    );
    actions.append(connect, h('button', { onclick: () => (invite.cancel(), this.#inviteIdle()) }, 'Cancel'));
    this.#watchInvite(invite.peer, status, actions);
    panel.replaceChildren(
      h(
        'ol',
        { class: 'steps' },
        h('li', null, h('p', null, 'Send this invite code to the other person:'), this.#codeBox(invite.code)),
        h('li', null, h('p', null, 'Paste the reply code they send back:'), reply, actions),
      ),
      status,
    );
  }

  #inviteAccept() {
    const panel = this.#inviteEl;
    const input = h('textarea', { name: 'invite', rows: 3, placeholder: 'Paste the invite code here', spellcheck: 'false' });
    const status = h('p', { class: 'invite-status' });
    const create = h(
      'button',
      {
        class: 'primary',
        onclick: async () => {
          create.disabled = true;
          try {
            const { code, peer } = await this.#network.acceptInvite(input.value);
            const replyStatus = h('p', { class: 'invite-status' }, 'Waiting for them to paste your reply…');
            const actions = h('div', { class: 'row' }, h('button', { onclick: () => (peer.close(), this.#inviteIdle()) }, 'Cancel'));
            this.#watchInvite(peer, replyStatus, actions);
            panel.replaceChildren(h('p', null, 'Send this reply code back to the person who invited you:'), this.#codeBox(code), actions, replyStatus);
          } catch (err) {
            status.textContent = err.message;
            create.disabled = false;
          }
        },
      },
      'Create reply code',
    );
    panel.replaceChildren(
      h('p', null, 'Paste the invite code you received:'),
      input,
      h('div', { class: 'row' }, create, h('button', { onclick: () => this.#inviteIdle() }, 'Cancel')),
      status,
    );
  }

  #watchInvite(peer, status, actions) {
    let opened = false;
    peer.on('open', () => {
      opened = true;
      status.textContent = 'Connected.';
      status.className = 'invite-status ok';
      actions.replaceChildren(h('button', { class: 'primary', onclick: () => this.#inviteIdle() }, 'Done'));
    });
    peer.on('close', () => {
      if (opened) return;
      status.textContent = 'The connection was cancelled or could not be established.';
      status.className = 'invite-status error';
      actions.replaceChildren(h('button', { onclick: () => this.#inviteIdle() }, 'Start over'));
    });
  }

  #inviteFailed(err) {
    this.#inviteEl.replaceChildren(
      h('p', { class: 'invite-status error' }, `Could not create an invite: ${err.message}`),
      h('button', { onclick: () => this.#inviteIdle() }, 'Back'),
    );
  }

  #codeBox(code) {
    const textarea = h('textarea', { class: 'code mono', readonly: true, rows: 3, spellcheck: 'false', 'aria-label': 'Code' });
    textarea.value = code;
    textarea.addEventListener('focus', () => textarea.select());
    const button = h(
      'button',
      {
        onclick: async () => {
          button.textContent = (await copyText(code)) ? 'Copied' : 'Select and copy manually';
          setTimeout(() => (button.textContent = 'Copy'), 1500);
        },
      },
      'Copy',
    );
    return h('div', { class: 'code-box' }, textarea, button);
  }
}
