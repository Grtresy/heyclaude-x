#!/bin/bash
# Rebuild the macOS assets with Xcode and Playwright Chromium (or set HCX_CHROMIUM).
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
node scripts/render-icon.mjs "$tmp"
xcrun actool "$tmp/Icons.xcassets" --compile "$tmp" --platform macosx --target-device mac \
  --minimum-deployment-target 26.0 --app-icon Icon --include-all-app-icons \
  --output-partial-info-plist "$tmp/icon.plist" --output-format human-readable-text
test -s "$tmp/Assets.car"
iconutil -c icns -o "$tmp/hcx.icns" "$tmp/icon.iconset"
cp "$tmp/Assets.car" packaging/
cp "$tmp/hcx.icns" packaging/icon.icns
cp "$tmp/icon.iconset/icon_512x512@2x.png" packaging/icon-art.png
cp "$tmp/icon.iconset/icon_512x512.png" packaging/icon-dev.png

# Windows retains its existing artwork unless explicitly rebuilding both platforms.
if [[ "${1:-}" == "--with-windows" ]]; then
  set_dir="$tmp/icon.iconset"
# ICO directory followed by PNG frames (a zero width byte denotes 256 pixels).
node --input-type=module - "$set_dir" "$tmp/icon.ico" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const [, , dir, output] = process.argv;
const sizes = [16, 32, 64, 128, 256];
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
const frames = sizes.map((size, i) => {
  const name = size === 64 ? "32x32@2x" : `${size}x${size}`;
  const png = readFileSync(`${dir}/icon_${name}.png`);
  const entry = 6 + 16 * i;
  header[entry] = header[entry + 1] = size % 256;
  header.writeUInt16LE(1, entry + 4);
  header.writeUInt16LE(32, entry + 6);
  header.writeUInt32LE(png.length, entry + 8);
  header.writeUInt32LE(offset, entry + 12);
  offset += png.length;
  return png;
});
writeFileSync(output, Buffer.concat([header, ...frames]));
JS
  cp "$tmp/icon.ico" packaging/
fi
