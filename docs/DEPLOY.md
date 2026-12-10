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


# 4. Push
git push origin main