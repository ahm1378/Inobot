#!/bin/zsh
set -eu
cd -- "${0:A:h}"
if ! command -v node >/dev/null; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [[ -s "$NVM_DIR/nvm.sh" ]]; then source "$NVM_DIR/nvm.sh"; fi
fi
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0])<24?1:0)'; then
  echo 'برای شروع، Node.js نسخهٔ ۲۴ به بالا رو از nodejs.org نصب کن.'
  exit 1
fi
echo 'برای نمایش و کنترل برنامه‌های مک، همراه رو روی همین دستگاه آماده می‌کنم.'
bash devices/macos/build.sh >/dev/null
exec node devices/share.mjs
