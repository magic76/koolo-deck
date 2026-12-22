#!/bin/sh
# Install the latest Koolo Deck release (Apple Silicon or Intel) and ad-hoc sign it locally.
set -eu

APP_NAME='Koolo Deck.app'
INSTALL_DIR="${KOOLO_DECK_INSTALL_DIR:-/Applications}"
DESTINATION="${INSTALL_DIR}/${APP_NAME}"
REPOSITORY='magic76/koolo-deck'
RELEASE_API_URL="https://api.github.com/repos/${REPOSITORY}/releases/latest"

temporary_directory=''
transaction_directory=''
backup_path=''
backup_moved=0
new_app_installed=0

fail() {
  printf 'Koolo Deck installer: %s\n' "$1" >&2
  exit 1
}

path_exists() {
  [ -e "$1" ] || [ -L "$1" ]
}

cleanup() {
  status=$?
  trap - 0

  if [ "$status" -ne 0 ]; then
    if [ "$backup_moved" -eq 1 ] || { [ -n "$backup_path" ] && path_exists "$backup_path"; }; then
      if path_exists "$DESTINATION" && ! rm -rf "$DESTINATION"; then
        printf 'Could not remove the incomplete app. The previous app remains at %s\n' "$backup_path" >&2
      fi
      if ! path_exists "$DESTINATION"; then
        if mv "$backup_path" "$DESTINATION"; then
          backup_moved=0
          new_app_installed=0
          printf 'The previous Koolo Deck installation was restored.\n' >&2
        else
          printf 'Could not restore the previous app. Its backup remains at %s\n' "$backup_path" >&2
        fi
      fi
    elif [ "$new_app_installed" -eq 1 ] && path_exists "$DESTINATION"; then
      rm -rf "$DESTINATION" || printf 'Could not remove the incomplete app at %s\n' "$DESTINATION" >&2
    fi
  fi

  if [ -n "$temporary_directory" ]; then
    rm -rf "$temporary_directory" || printf 'Could not remove temporary files at %s\n' "$temporary_directory" >&2
  fi
  if { [ "$status" -eq 0 ] || [ "$backup_moved" -eq 0 ]; } && [ -n "$transaction_directory" ]; then
    rm -rf "$transaction_directory" || printf 'Could not remove the temporary install directory at %s\n' "$transaction_directory" >&2
  elif [ "$backup_moved" -eq 1 ]; then
    printf 'Rollback copy preserved at %s\n' "$backup_path" >&2
  fi

  return "$status"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM

operating_system=$(uname -s)
if [ "$operating_system" != 'Darwin' ]; then
  fail 'This installer only supports macOS.'
fi

architecture=$(uname -m)
case "$architecture" in
  arm64|x86_64) ;;
  *)
    fail "Unsupported macOS architecture: $architecture. Build from source: https://github.com/magic76/koolo-deck#build-from-source"
    ;;
esac

for utility in curl ditto xattr mktemp; do
  command -v "$utility" >/dev/null 2>&1 || fail "Required macOS utility not found: $utility"
done

temporary_directory=$(mktemp -d "${TMPDIR:-/tmp}/koolo-deck-install.XXXXXX") || fail 'Could not create a temporary directory.'
release_json="$temporary_directory/release.json"
http_status=''
if ! http_status=$(curl -sS -L \
  -H 'Accept: application/vnd.github+json' \
  -H 'X-GitHub-Api-Version: 2022-11-28' \
  -H 'User-Agent: koolo-deck-installer' \
  -o "$release_json" \
  -w '%{http_code}' \
  "$RELEASE_API_URL"); then
  fail 'Could not contact the GitHub Releases API. Check your internet connection and try again.'
fi

case "$http_status" in
  200) ;;
  404)
    fail 'No GitHub Release has been published yet. After the first v* macOS release, try again; until then, build from source: https://github.com/magic76/koolo-deck#build-from-source'
    ;;
  *)
    fail "GitHub Releases API returned HTTP $http_status. Try again later."
    ;;
esac

bundle_url=$(grep -o "https://github\.com/${REPOSITORY}/releases/download/[^\"]*-${architecture}-bundle\.zip" "$release_json" | head -n 1 || true)
case "$bundle_url" in
  https://github.com/magic76/koolo-deck/releases/download/*-"$architecture"-bundle.zip) ;;
  *)
    fail "The latest GitHub Release has no $architecture bundle ZIP. Download a matching $architecture asset from https://github.com/magic76/koolo-deck/releases or build from source."
    ;;
esac

release_path=${bundle_url#https://github.com/magic76/koolo-deck/releases/download/}
release_tag=${release_path%%/*}

if [ ! -d "$INSTALL_DIR" ] || [ ! -w "$INSTALL_DIR" ]; then
  fail "Cannot write to $INSTALL_DIR. No sudo is used; make $INSTALL_DIR writable for your account, then rerun the installer."
fi

replacing_existing=0
if path_exists "$DESTINATION"; then
  replacing_existing=1
  printf 'Updating existing Koolo Deck in %s to %s...\n' "$INSTALL_DIR" "$release_tag"
fi

archive="$temporary_directory/koolo-deck-$architecture-bundle.zip"
if ! curl -fsSL "$bundle_url" -o "$archive"; then
  fail "Could not download the $architecture release bundle."
fi

extraction_directory="$temporary_directory/extracted"
mkdir -p "$extraction_directory"
if ! ditto -x -k "$archive" "$extraction_directory"; then
  fail 'Could not extract the release bundle.'
fi

source_app="$extraction_directory/$APP_NAME"
[ -d "$source_app" ] || fail 'The release bundle does not contain Koolo Deck.app.'
[ -x "$source_app/Contents/MacOS/mcp_proxy" ] || fail 'The release bundle is missing Contents/MacOS/mcp_proxy.'
[ -x "$source_app/Contents/MacOS/crew" ] || fail 'The release bundle is missing Contents/MacOS/crew.'
[ -f "$source_app/Contents/Frameworks/libNativeTerm.dylib" ] || fail 'The release bundle is missing Contents/Frameworks/libNativeTerm.dylib.'

transaction_directory=$(mktemp -d "$INSTALL_DIR/.koolo-deck-install.XXXXXX") || fail "Cannot create an install staging directory in $INSTALL_DIR."
staged_app="$transaction_directory/$APP_NAME"
if ! ditto "$source_app" "$staged_app"; then
  fail "Could not stage Koolo Deck.app in $INSTALL_DIR."
fi

if path_exists "$DESTINATION"; then
  backup_path="$transaction_directory/previous-Koolo Deck.app"
  if ! mv "$DESTINATION" "$backup_path"; then
    fail 'Could not move the existing app to a temporary backup; it was left unchanged.'
  fi
  backup_moved=1
fi

if ! mv "$staged_app" "$DESTINATION"; then
  fail "Could not move the new app into $INSTALL_DIR."
fi
new_app_installed=1

if ! xattr -cr "$DESTINATION"; then
  fail 'Could not clear quarantine attributes from the installed app.'
fi

# The release is not signed with an Apple Developer certificate, so ad-hoc
# sign it on the user's Mac. This gives the app a stable local signature;
# it is still not notarized.
adhoc_signed=0
if command -v codesign >/dev/null 2>&1; then
  if codesign --force --deep --sign - "$DESTINATION" >/dev/null 2>&1; then
    adhoc_signed=1
  else
    printf 'Warning: ad-hoc signing failed; the app is installed but unsigned.\n' >&2
  fi
else
  printf 'Warning: codesign not found; the app is installed but unsigned.\n' >&2
fi

if [ "$replacing_existing" -eq 1 ]; then
  printf 'Updated Koolo Deck to %s in %s\n' "$release_tag" "$DESTINATION"
  printf 'If Koolo Deck is currently running, restart it to use the updated version.\n'
else
  printf 'Installed Koolo Deck %s to %s\n' "$release_tag" "$DESTINATION"
fi
if [ "$adhoc_signed" -eq 1 ]; then
  printf 'The app was ad-hoc signed on this Mac. It is not notarized; if macOS still blocks its first launch, Control-click it and choose Open.\n'
else
  printf 'The app is unsigned and is not notarized. If macOS blocks its first launch, Control-click it and choose Open.\n'
fi
