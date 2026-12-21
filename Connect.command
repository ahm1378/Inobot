#!/bin/zsh
set -eu
cd -- "${0:A:h}"
if ! command -v node >/dev/null; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [[ -s "$NVM_DIR/nvm.sh" ]]; then
    source "$NVM_DIR/nvm.sh"
  fi
fi
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0])<24?1:0)'; then
  echo 'برای شروع، Node.js نسخهٔ ۲۴ به بالا رو از nodejs.org نصب کن.'
  exit 1
fi
profile="inobot"
if [[ ! -e "$HOME/.config/hamrah-bot/$profile.json" ]]; then
  echo 'این برنامه فقط فایل‌های متنی داخل پوشهٔ hamrah-share در خانهٔ کاربری‌ات را می‌خواند.'
  echo 'کد پنج‌دقیقه‌ای را در همراه، قسمت کامپیوترها، بگیر و فقط اینجا وارد کن.'
  echo 'فعال کردن مشاوره با حساب‌های همین مک اختیاری است. هر سؤال تأیید جداگانه می‌خواهد.'
  typeset -a flags
  flags=()
  if command -v codex >/dev/null; then
    read -r 'answer?مشاوره با Codex فعال بشه؟ برای فعال کردن yes بنویس  '
    [[ "$answer" != yes ]] || flags+=(--codex)
  fi
  if command -v agy >/dev/null; then
    read -r 'answer?مشاوره با Antigravity فعال بشه؟ برای فعال کردن yes بنویس  '
    [[ "$answer" != yes ]] || flags+=(--antigravity)
  fi
  mkdir -p -m 700 "$HOME/hamrah-share"
  [[ ! -L "$HOME/hamrah-share" ]] || exit 1
  node devices/client.mjs pair --server https://app.inobot.example --root "$HOME/hamrah-share" --profile "$profile" "${flags[@]}"
fi
exec node devices/client.mjs start --profile "$profile"
