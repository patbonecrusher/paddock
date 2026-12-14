#!/bin/zsh
# Build, bundle, sign and (optionally) notarize Paddock.app.
#
#   ./build.sh                      unsigned (ad-hoc) app in build/
#   ./build.sh --sign devid         signed with the Developer ID Application certificate
#   ./build.sh --sign devid --notarize
#
# Output: build/Paddock.app and build/Paddock-<version>.zip
#
# Environment (also read from ~/.config/mac-app-kit/defaults.env and ./.release.env):
#   TEAM_ID                      picks the signing certificate when there are several
#   ASC_KEY_ID / ASC_ISSUER_ID   App Store Connect API key for notarization
#                                (the .p8 must be in ~/.appstoreconnect/private_keys), or
#   NOTARY_PROFILE               a notarytool keychain profile (default notarize-profile)
set -euo pipefail
cd "$(dirname "$0")"

SIGN=none; NOTARIZE=0
while [[ $# -gt 0 ]]; do
  case $1 in
    --sign) SIGN=$2; shift ;;
    --notarize) NOTARIZE=1 ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "error: unknown option $1" >&2; exit 1 ;;
  esac
  shift
done
for f in "$HOME/.config/mac-app-kit/defaults.env" ./.release.env; do [[ -f $f ]] && source "$f"; done

VERSION="$(sed -n 's/.*"version": "\(.*\)".*/\1/p' app/src-tauri/tauri.conf.json | head -1)"
TRIPLE="$(rustc -vV | sed -n 's/^host: //p')"
APP="build/Paddock.app"
ZIP="build/Paddock-$VERSION.zip"

echo "==> Building the daemon and paddock ($TRIPLE)"
cargo build --release -p paddock-daemon
# The bundler takes the helper programs from here, named after the target.
mkdir -p app/src-tauri/binaries
for bin in paddock-daemon paddock; do
  cp "target/release/$bin" "app/src-tauri/binaries/$bin-$TRIPLE"
done

echo "==> Building the app"
# Compiled with cargo directly and bundled as a second step: `tauri build`
# strips the proc-macro libraries it has just built, which breaks the build
# with recent Apple linkers.
(cd app && { [[ -d node_modules ]] || npm ci; } && npm run build)
TAURI_CONFIG="$(cat app/src-tauri/tauri.release.conf.json)" \
  cargo build --release -p paddock-app --features tauri/custom-protocol
(cd app && npx tauri bundle --config src-tauri/tauri.release.conf.json)
rm -rf "$APP"
mkdir -p build
cp -R target/release/bundle/macos/Paddock.app "$APP"
xattr -cr "$APP"

case $SIGN in
  none) IDENTITY="-" ;;
  devid)
    IDENTITY="$(security find-identity -v -p codesigning | grep 'Developer ID Application' \
      | grep "${TEAM_ID:-}" | head -1 | sed -E 's/.*"(.*)".*/\1/')"
    [[ -n $IDENTITY ]] || { echo "error: no Developer ID Application certificate in the keychain" >&2; exit 1; }
    ;;
  *) echo "error: --sign takes none or devid" >&2; exit 1 ;;
esac
echo "==> Signing with ${IDENTITY/#-/ad-hoc signature}"
FLAGS=(--force --options runtime --sign "$IDENTITY")
[[ $SIGN == devid ]] && FLAGS+=(--timestamp)
# Inside out: the helper programs first, then the app around them.
for bin in paddock-daemon paddock; do
  codesign "${FLAGS[@]}" "$APP/Contents/MacOS/$bin"
done
codesign "${FLAGS[@]}" "$APP"
codesign --verify --strict --deep "$APP"

ditto -c -k --keepParent "$APP" "$ZIP"
if [[ $NOTARIZE == 1 ]]; then
  [[ $SIGN == devid ]] || { echo "error: --notarize requires --sign devid" >&2; exit 1; }
  echo "==> Notarizing"
  if [[ -n ${ASC_KEY_ID:-} ]]; then
    xcrun notarytool submit "$ZIP" --key "$HOME/.appstoreconnect/private_keys/AuthKey_$ASC_KEY_ID.p8" \
      --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID" --wait
  else
    xcrun notarytool submit "$ZIP" --keychain-profile "${NOTARY_PROFILE:-notarize-profile}" --wait
  fi
  xcrun stapler staple "$APP"
  ditto -c -k --keepParent "$APP" "$ZIP"      # zip again, with the ticket stapled
fi
echo "==> $ZIP"
