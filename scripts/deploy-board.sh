#!/bin/sh
# Multi-user mode only. Publish ONLY the board's code to Netlify, never the data: Netlify serves
# every file it gets, and the leads live in the GitHub repo (read through gh-backend.js with each
# user's token). Set data-repo on the gh-backend.js script tag in bbCRM.html first.
# Usage: NETLIFY_SITE=<site id or name> scripts/deploy-board.sh
set -e
cd "$(dirname "$0")/.."
: "${NETLIFY_SITE:?set NETLIFY_SITE to your Netlify site id or name}"
grep -q 'data-repo="[^"]' bbCRM.html || { echo "refusing: data-repo is empty in bbCRM.html, so the hosted board would have no backend"; exit 1; }
D=$(mktemp -d)
cp bbCRM.html app-logic.js gh-backend.js favicon.ico wordmark.svg "$D"/
# Stamp the build into the script URLs so a reload never runs cached old code.
V=$(git rev-parse --short HEAD)$(git diff --quiet HEAD -- bbCRM.html app-logic.js gh-backend.js || echo "+")
sed -E -i.bak "s/src=\"(app-logic|gh-backend)\.js\"/src=\"\1.js?v=$V\"/" "$D"/bbCRM.html && rm "$D"/bbCRM.html.bak
cp "$D"/bbCRM.html "$D"/index.html
printf '/*\n  X-Robots-Tag: noindex, nofollow\n  Referrer-Policy: no-referrer\n' > "$D/_headers"
if ls "$D" | grep -q '\.json$'; then echo "refusing: a .json file is in the deploy folder"; exit 1; fi
npx -y netlify-cli deploy --prod --no-build --dir "$D" --site "$NETLIFY_SITE"
