#!/bin/sh
set -eu
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$DIR"

if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0])<24?1:0)'; then
  echo 'در Termux ابتدا با pkg install nodejs بستهٔ Node.js نسخهٔ ۲۴ به بالا را نصب کنید.'
  exit 1
fi

PROFILE="inobot"
SHARE_DIR="$HOME/hamrah-share"
CFG_FILE="$HOME/.config/hamrah-bot/$PROFILE.json"

mkdir -p "$SHARE_DIR"
chmod 700 "$SHARE_DIR" 2>/dev/null || true

if [ ! -e "$CFG_FILE" ]; then
  echo "پوشهٔ اشتراکی همراه در $SHARE_DIR آماده شد."
  echo "کد ۵ دقیقه‌ای را از داخل همراه > کامپیوترها بگیرید و وارد کنید."
  node "$DIR/devices/client.mjs" pair --server https://app.inobot.example --root "$SHARE_DIR" --profile "$PROFILE"
fi

exec node "$DIR/devices/client.mjs" start --profile "$PROFILE"
