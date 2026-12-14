# Releasing Paddock

Bundle ID `com.patlaplante.Paddock` (the development build uses `com.patlaplante.Paddock.dev`, so the two keep separate
window settings). Personal settings (`TEAM_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `TAP_DIR`) come from
`~/.config/mac-app-kit/defaults.env` or `./.release.env` (git-ignored).

1. Set the new version in `app/src-tauri/tauri.conf.json`, `app/package.json` and the workspace `Cargo.toml`, and commit.
2. Run:

   ```sh
   Tools/release.sh            # notarized arm64 zip → GitHub release → cask update in the tap
   Tools/release.sh --dry-run  # build and notarize only
   ```

Needs a *Developer ID Application* certificate in the keychain and the Homebrew tap checked out at `$TAP_DIR`.
Install: `brew install --cask patbonecrusher/tap/paddock`.

`build.sh` compiles with cargo and then runs `tauri bundle`, rather than `tauri build`: the latter strips the
proc-macro libraries it has just built, which breaks the build with recent Apple linkers.

The wire protocol between the app, `paddock` and the daemon is versioned (`PROTOCOL` in `crates/proto`). Bump it for
any change an older daemon would misread; the app then asks the user to restart the daemon instead of misbehaving.
