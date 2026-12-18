#!/bin/sh
# Install the latest unsigned Apple Silicon Koolo Deck release.
set -eu

APP_NAME='Koolo Deck.app'
INSTALL_DIR='/Applications'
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

confirm_replacement() {
  if [ "${KOOLO_DECK_FORCE-}" = '1' ]; then
    return 0
  fi

  if [ ! -t 0 ]; then
    fail "Koolo Deck.app already exists. This installer cannot read a confirmation from piped input. To replace it, rerun with KOOLO_DECK_FORCE=1."
  fi

  printf 'Koolo Deck.app already exists in /Applications. Replace it? [y/N] ' >&2
  IFS= read -r answer || answer=''
  case "$answer" in
    y|Y|yes|YES) return 0 ;;
    *) fail 'Installation cancelled; the existing app was left unchanged.' ;;
  esac
}

operating_system=$(uname -s)
if [ "$operating_system" != 'Darwin' ]; then
  fail 'This installer only supports macOS.'
fi

architecture=$(uname -m)
case "$architecture" in
  arm64) ;;
  x86_64|i386)
    fail "Intel macOS ($architecture) is not supported by the prebuilt release. Build from source: https://github.com/magic76/koolo-deck#build-from-source"
    ;;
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

bundle_url=$(sed -n 's/^[[:space:]]*"browser_download_url":[[:space:]]*"\([^"]*arm64-bundle\.zip\)".*$/\1/p' "$release_json" | head -n 1)
case "$bundle_url" in
  https://github.com/magic76/koolo-deck/releases/download/*-arm64-bundle.zip) ;;
  *)
    fail 'The latest GitHub Release has no arm64 bundle ZIP. Download a matching arm64 asset from https://github.com/magic76/koolo-deck/releases or build from source.'
    ;;
esac

if [ ! -d "$INSTALL_DIR" ] || [ ! -w "$INSTALL_DIR" ]; then
  fail "Cannot write to $INSTALL_DIR. No sudo is used; make /Applications writable for your account, then rerun the installer."
fi

if path_exists "$DESTINATION"; then
  confirm_replacement
fi

archive="$temporary_directory/koolo-deck-arm64-bundle.zip"
if ! curl -fsSL "$bundle_url" -o "$archive"; then
  fail 'Could not download the arm64 release bundle.'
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
  fail 'Could not stage Koolo Deck.app in /Applications.'
fi

if path_exists "$DESTINATION"; then
  backup_path="$transaction_directory/previous-Koolo Deck.app"
  if ! mv "$DESTINATION" "$backup_path"; then
    fail 'Could not move the existing app to a temporary backup; it was left unchanged.'
  fi
  backup_moved=1
fi

if ! mv "$staged_app" "$DESTINATION"; then
  fail 'Could not move the new app into /Applications.'
fi
new_app_installed=1

if ! xattr -cr "$DESTINATION"; then
  fail 'Could not clear quarantine attributes from the installed app.'
fi

printf 'Installed Koolo Deck to %s\n' "$DESTINATION"
printf 'The app is unsigned and is not notarized. If macOS blocks its first launch, Control-click it and choose Open.\n'
