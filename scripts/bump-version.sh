#!/bin/sh
# Run before every release: gives all site files a new version tag so browsers never show a stale copy.
# Usage: sh scripts/bump-version.sh
NEW=$(date +%Y%m%d%H%M)
OLD=$(grep -o "BUILD = '[0-9a-z]*'" site/js/main.js | grep -o "[0-9][0-9a-z]*")
grep -rl "$OLD" site --include=*.js --include=index.html | xargs sed -i "s/$OLD/$NEW/g"
echo "version $OLD -> $NEW"
