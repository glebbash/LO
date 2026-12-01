#!/usr/bin/env bash
# Refreshes the vendored WASM-4 runtime in this folder from the `wasm4` npm package (needs curl, tar and network access).
# Not part of the extension build, the extension takes whatever is here. Commit the result.
#
#   ./update.sh          # latest version
#   ./update.sh 2.7.1    # a specific version
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

version="${1:-}"
if [ -z "$version" ]; then
    version=$(curl -fsSL https://registry.npmjs.org/wasm4/latest | grep -o '"version":"[^"]*"' | head -1 | cut -d'"' -f4)
fi
[ -n "$version" ] || { echo "could not find the latest wasm4 version" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

echo "wasm4 $version"
curl -fsSL -o "$tmp/wasm4.tgz" "https://registry.npmjs.org/wasm4/-/wasm4-$version.tgz"
tar xzf "$tmp/wasm4.tgz" -C "$tmp" --strip-components=1 \
    package/LICENSE.txt \
    package/assets/runtime/developer-build/wasm4.js \
    package/assets/runtime/developer-build/wasm4.css \
    package/assets/runtime/slim/wasm4.js \
    package/assets/runtime/slim/wasm4.css

# dev/ is the developer build (devtools) for the editor tab, slim/ is what the exported HTML contains.
out="$tmp/out"
mkdir -p "$out/dev" "$out/slim"
cp "$tmp/LICENSE.txt" "$out/LICENSE.txt"
cp "$tmp/assets/runtime/developer-build/wasm4.js" "$tmp/assets/runtime/developer-build/wasm4.css" "$out/dev/"
cp "$tmp/assets/runtime/slim/wasm4.js" "$tmp/assets/runtime/slim/wasm4.css" "$out/slim/"

# The developer runtime also listens for keys on `top`. That throws and is ignored for a cross-origin webview, but ours
# is same-origin, so the game would get (and swallow) every key typed in the editor.
if ! grep -qF 'top&&top!=window' "$out/dev/wasm4.js"; then
    echo "wasm4 runtime: key listeners on \`top\` not found, update the patch in $0" >&2
    exit 1
fi
sed -i 's/top&&top!=window/false/' "$out/dev/wasm4.js"

echo "$version" > "$out/version.txt"

rm -rf dev slim LICENSE.txt version.txt
mv "$out"/* .
echo "updated to $version"
