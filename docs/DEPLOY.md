cd /Users/marco/Documents/labo/p2p_social

# 1. "Compile" — there is no build step for src/core; the app bundle is vite
npm run build                 # vite build, catches import/syntax errors across src/

# 2. Test
npm test                      # Node suite: 330 tests, ~60s
npm run test:browser          # headless Chrome: browser units + e2e on the built app, ~90s
                              # (CHROME_PATH=... if it can't find a binary)

# 3. Commit
git add -A
git status                     # expect: 3 new src/core files, 1 new test, ~13 modified
git commit -F- <<'EOF'
DM stage C: group chat

Groups as sender keys per epoch, riding the existing `chat` envelope: an
epoch is a membership generation, each member device distributes one sender
chain per epoch over the pairwise sessions of stage B, and a frame is sealed
once under a message key from the sender's own chain.

- src/core/epochs.js   membership state and who may change it
- src/core/causal.js   order, delivery and gaps out of the clock each frame carries
- src/core/groups.js   epochs, distribution, membership changes, reading
- chats.js             groups and people in one conversation list
- schema v6            `chats` and `groupChains`; no backup format change
- 30 tests in test/stage-c.test.js, plus a browser test through real IndexedDB
- errors.chat.group* in all seven catalogues
- docs/MESSAGING.md    as built, including what is not: strands and
                       conversation rooms, so chat is still on the public log,
                       and no interface yet

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>
EOF

# 4. Push
git push origin main