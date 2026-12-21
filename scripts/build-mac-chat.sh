#!/bin/bash
# Build the desktop chat client entirely from local sources and Apple tools.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/hamrah-chat.XXXXXXXX")
mounted=false
cleanup() {
  if "$mounted"; then
    hdiutil detach -quiet "$work/check" || return
  fi
  if [[ -d "$work" && "$work" == */hamrah-chat.???????? ]]; then
    /bin/rm -r -- "$work"
  fi
}
trap cleanup EXIT

source_dir=desktop-mac
app="$work/stage/Hamrah.app"
executable="$app/Contents/MacOS/Hamrah"
icons="$work/Hamrah.iconset"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$icons" "$work/check"
plutil -lint "$source_dir/Info.plist" "$source_dir/Hamrah.entitlements"
install -m 644 "$source_dir/Info.plist" "$app/Contents/Info.plist"

# Rasterize the original vector at each requested size. Its viewBox stays unchanged.
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    pixels=$((size*scale))
    name="icon_${size}x${size}"
    if [[ $scale == 2 ]]; then name="${name}@2x"; fi
    sed "s/<svg /<svg width=\"$pixels\" height=\"$pixels\" /" web/mark.svg > "$work/mark.svg"
    sips -s format png "$work/mark.svg" --out "$icons/$name.png" >/dev/null
  done
done
iconutil -c icns -o "$app/Contents/Resources/Hamrah.icns" "$icons"

compiler=(xcrun swiftc -swift-version 5 -parse-as-library -warnings-as-errors)
"${compiler[@]}" "$source_dir/Navigation.swift" "$source_dir/NavigationTests.swift" -o "$work/check-links"
"$work/check-links"
for cpu in arm64 x86_64; do
  "${compiler[@]}" -target "$cpu-apple-macosx14.0" -O -module-name Hamrah \
    "$source_dir/Navigation.swift" "$source_dir/Hamrah.swift" -o "$work/$cpu"
done
xcrun lipo -create "$work/arm64" "$work/x86_64" -output "$executable"
for cpu in arm64 x86_64; do xcrun lipo "$executable" -verify_arch "$cpu"; done
codesign --force --sign - --timestamp=none --options runtime --entitlements "$source_dir/Hamrah.entitlements" "$app"
codesign --verify --strict --all-architectures "$app"
ln -s /Applications "$work/stage/Applications"

hdiutil create -quiet -volname Hamrah -fs HFS+ -format UDZO -srcfolder "$work/stage" "$work/Hamrah.dmg"
hdiutil verify -quiet "$work/Hamrah.dmg"
hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$work/check" "$work/Hamrah.dmg"
mounted=true
[[ "$(readlink "$work/check/Applications")" == /Applications ]]
codesign --verify --strict --all-architectures "$work/check/Hamrah.app"
cmp "$executable" "$work/check/Hamrah.app/Contents/MacOS/Hamrah"
xcrun lipo -info "$executable"
hdiutil detach -quiet "$work/check"
mounted=false

mkdir -p output/install
install -m 644 "$work/Hamrah.dmg" output/install/Hamrah.dmg
shasum -a 256 output/install/Hamrah.dmg
