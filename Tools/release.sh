#!/bin/zsh
# Cut a release: notarized Developer ID build → GitHub release → Homebrew cask update.
#
#   Tools/release.sh            uses the version in app/src-tauri/tauri.conf.json
#   Tools/release.sh --dry-run  build + notarize only
#
# Needs: a Developer ID Application certificate in the keychain, notarization
# credentials (see build.sh), `gh` logged in, and the Homebrew tap checked out
# at $TAP_DIR.
set -euo pipefail
cd "$(dirname "$0")/.."

DRY=0; [[ ${1:-} == --dry-run ]] && DRY=1
VERSION="$(sed -n 's/.*"version": "\(.*\)".*/\1/p' app/src-tauri/tauri.conf.json | head -1)"
TAG="v$VERSION"
ZIP="build/Paddock-$VERSION.zip"
for f in "$HOME/.config/mac-app-kit/defaults.env" ./.release.env; do [[ -f $f ]] && source "$f"; done
: "${TAP_DIR:?set TAP_DIR (path to the homebrew tap checkout) in the environment or .release.env}"
CASK="$TAP_DIR/Casks/paddock.rb"

if [[ -n "$(git status --porcelain)" ]]; then echo "error: working tree not clean" >&2; exit 1; fi
if gh release view "$TAG" >/dev/null 2>&1; then echo "error: release $TAG already exists" >&2; exit 1; fi

./build.sh --sign devid --notarize
[[ $DRY == 1 ]] && { echo "dry run: $ZIP"; exit 0; }

echo "==> Tagging and publishing $TAG"
git tag -a "$TAG" -m "Paddock $VERSION" 2>/dev/null || true
git push origin "$TAG"
gh release create "$TAG" "$ZIP" --title "Paddock $VERSION" --generate-notes

echo "==> Updating Homebrew cask"
SHA="$(shasum -a 256 "$ZIP" | cut -d' ' -f1)"
sed -i '' -e "s/version \".*\"/version \"$VERSION\"/" -e "s/sha256 .*/sha256 \"$SHA\"/" "$CASK"
git -C "$TAP_DIR" add Casks/paddock.rb
git -C "$TAP_DIR" commit -q -m "Update paddock cask to v$VERSION"
git -C "$TAP_DIR" push -q
echo "==> Done. Install with: brew install --cask patbonecrusher/tap/paddock"
