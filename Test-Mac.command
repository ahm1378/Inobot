#!/bin/zsh
set -eu
cd -- "${0:A:h}"
if ! command -v node >/dev/null; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [[ -s "$NVM_DIR/nvm.sh" ]]; then source "$NVM_DIR/nvm.sh"; fi
fi
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0])<24?1:0)'; then
  echo 'برای شروع Node.js نسخهٔ ۲۴ به بالا لازم است.'
  exit 1
fi
echo 'آزمون محلی همراه در یک سند خالی TextEdit انجام می‌شود. هیچ تصویری گرفته یا فرستاده نمی‌شود.'
echo 'پنجره را عوض نکن. دو درخواست جدا برای تایپ متن آزمایش و ذخیره با ⌘S می‌بینی.'
echo 'در هر درخواست مقصد com.apple.TextEdit و جزئیات را بررسی کن. اگر موافقی روی «انجام همین حرکت» بزن.'
echo 'برای هر تصمیم ۳۵ ثانیه فرصت داری. زدن Enter یا «لغو» آزمون را متوقف می‌کند.'
if ! bash devices/macos/build.sh >/dev/null; then
  echo 'آماده‌سازی برنامهٔ محلی ناموفق بود. نصب ابزارهای توسعهٔ اپل و Swift را بررسی کن.'
  exit 1
fi
if node scripts/mac-check.mjs --local-test; then
  echo 'تایپ و ذخیره انجام شد. محتوای فایل تأیید شد.'
else
  echo 'تأیید نهایی انجام نشد. اگر سندی باز شده، پیش از تکرار متنش را بررسی کن.'
  exit 1
fi
