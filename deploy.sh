#!/bin/sh
# Publica o LaundryHub no Netlify (site + funções de notificação).
set -e
cd "$(dirname "$0")"
export PATH="$HOME/.local/node/bin:$PATH"
rm -rf dist && mkdir dist
cp index.html script.js style.css theme.js sw.js manifest.webmanifest _headers \
   apple-touch-icon.png icon-192.png icon-512.png icon-maskable-512.png dist/
npx netlify deploy --prod --dir dist --functions netlify/functions "$@"
