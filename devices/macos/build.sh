#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
app=Hamrah.app
bin="$app/Contents/MacOS/Hamrah"
if [[ -f "$bin" && "$bin" -nt Action.swift && "$bin" -nt Hamrah.swift && "$bin" -nt Info.plist ]] &&
   /usr/bin/codesign --verify --strict "$app" 2>/dev/null; then
  printf '%s\n' "$PWD/$bin"
  exit 0
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/hamrah-build.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
/usr/bin/plutil -lint Info.plist >/dev/null
/usr/bin/xcrun swiftc -swift-version 5 -parse-as-library -O -module-cache-path "$work/cache" \
  -target "$(uname -m)-apple-macosx14.0" Action.swift Hamrah.swift -o "$work/Hamrah"
mkdir -p "$app/Contents/MacOS"
install -m 755 "$work/Hamrah" "$bin"
install -m 644 Info.plist "$app/Contents/Info.plist"
/usr/bin/codesign --force --sign - --timestamp=none "$app"
/usr/bin/codesign --verify --strict "$app"
printf '%s\n' "$PWD/$bin"
