cd /Users/marco/Documents/labo/p2p_social

# 1. "Compile" — there is no build step for src/core; the app bundle is vite
npm run build                 

# 2. Test
npm test                      
npm run test:browser          

# 3. Commit
git add -A
git status
git commit 


# 4. Push
git push origin main