#!/bin/sh
# Local macOS smoke app, isolated from the real desktop program and user profiles.
set -eu
root=$(pwd)
temp=$(mktemp -d /private/tmp/hc-sqlite.XXXXXXXX)
trap 'rm -rf "$temp"' EXIT
export HC_PROBE_DIR="$temp/profile"
mkdir -p "$temp/packed" "$HC_PROBE_DIR"
printf '%s\n' '{"name":"hc-sqlite-probe","version":"0.0.0","type":"module","main":"index.mjs"}' > "$temp/packed/package.json"
cp scripts/batch0/reader.cjs "$temp/packed/"
cat > "$temp/vite.config.mjs" <<EOF
export default {main:{build:{outDir:'$temp/packed',emptyOutDir:false,rollupOptions:{
  input:'$root/scripts/batch0/packaged.mjs',
  output:{format:'es',entryFileNames:'index.mjs'}
}}}}
EOF
cd desktop
node_modules/.bin/electron-vite build --config "$temp/vite.config.mjs" >&2
bundle="$temp/Probe.app"
ditto node_modules/electron/dist/Electron.app "$bundle"
resources="$bundle/Contents/Resources"
rm -f "$resources/default_app.asar"
node_modules/.bin/asar pack "$temp/packed" "$resources/app.asar"
plutil -replace CFBundleIdentifier -string local.hc.batch0probe "$bundle/Contents/Info.plist"
mv "$bundle/Contents/MacOS/Electron" "$bundle/Contents/MacOS/Probe"
plutil -replace CFBundleExecutable -string Probe "$bundle/Contents/Info.plist"
plutil -replace CFBundleName -string Probe "$bundle/Contents/Info.plist"
codesign --force --deep --sign - "$bundle" >&2
HOME="$temp" "$bundle/Contents/MacOS/Probe" --user-data-dir="$HC_PROBE_DIR" >&2
cat "$HC_PROBE_DIR/result.json"
