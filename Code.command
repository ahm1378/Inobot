#!/bin/zsh
set -eu
cd -- "${0:A:h}"
if ! command -v node >/dev/null && [[ -s "$HOME/.nvm/nvm.sh" ]]; then
  source "$HOME/.nvm/nvm.sh"
fi
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0])<24?1:0)'; then
  echo 'برای شروع Node.js نسخهٔ ۲۴ به بالا رو از nodejs.org نصب کن.'
  exit 1
fi
read -r 'profile?نام اتصال رو به انگلیسی بنویس. برای اتصال اصلی Enter بزن  '
profile=${profile:-code}
[[ "$profile" =~ ^[a-zA-Z0-9_-]{1,48}$ ]] || exit 1
if [[ ! -e "$HOME/.config/hamrah-code/$profile.json" ]]; then
  read -r 'provider?ابزار کدنویسی رو انتخاب کن (antigravity یا claude یا codex یا hamrah با اعتبار مشترک)  '
  case "$provider" in
    antigravity) tool=agy ;;
    hamrah) tool=node ;;
    claude|codex) tool=$provider ;;
    *) exit 1 ;;
  esac
  if ! command -v "$tool" >/dev/null; then
    echo 'برنامهٔ رسمی این ابزار رو نصب کن و از همون برنامه وارد حساب شو.'
    exit 1
  fi
  echo 'یک پوشهٔ جدا، بدون اطلاعات حساس انتخاب کن.'
  echo 'فقط فایل‌های همین سطح با پسوند js، mjs، cjs یا py بررسی می‌شن.'
  if [[ "$provider" == antigravity ]]; then
    echo 'برای ساخت برنامه با /agy می‌تونی از یک پوشهٔ خالی شروع کنی. برای /bug حتماً تست خطا رو کنار کد بذار.'
  else
    echo 'تست ناموفق با نامی مثل cart.test.mjs یا test_cart.py لازمه.'
  fi
  root=$(osascript -e 'POSIX path of (choose folder with prompt "پوشهٔ پروژه برای همراه")')
  node devices/coding.mjs pair --profile "$profile" --server https://app.inobot.example --provider "$provider" --root "$root"
fi
exec node devices/coding.mjs start --profile "$profile"
