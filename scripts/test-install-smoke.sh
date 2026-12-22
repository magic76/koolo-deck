#!/bin/sh
# Offline smoke test for the installer (no-release and piped upgrade paths).
set -eu

script_directory=$(CDPATH='' cd "$(dirname "$0")" && pwd)
temporary_directory=$(mktemp -d "${TMPDIR:-/tmp}/koolo-deck-install-smoke.XXXXXX")
trap 'rm -rf "$temporary_directory"' 0
trap 'exit 1' HUP INT TERM

mock_bin="$temporary_directory/bin"
mkdir -p "$mock_bin"

cat > "$mock_bin/uname" <<'MOCK'
#!/bin/sh
case "$1" in
  -s) printf 'Darwin\n' ;;
  -m) printf '%s\n' "${MOCK_MAC_ARCH:-arm64}" ;;
  *) exit 2 ;;
esac
MOCK

cat > "$mock_bin/curl" <<'MOCK'
#!/bin/sh
output_file=''
write_status=0
printf 'mock curl called\n' >> "$MOCK_CURL_LOG"
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o)
      shift
      output_file=$1
      ;;
    -w)
      shift
      write_status=1
      ;;
  esac
  shift
done
[ -n "$output_file" ] || exit 2
if [ "${MOCK_HTTP_STATUS:-404}" = '200' ]; then
  if [ "$write_status" -eq 1 ]; then
    printf '{"assets":[{"browser_download_url":"https://github.com/magic76/koolo-deck/releases/download/v1.3.19/koolo-deck-1.3.19-%s-bundle.zip"}]}\n' "${MOCK_MAC_ARCH:-arm64}" > "$output_file"
    printf '200'
  else
    printf 'fake-zip' > "$output_file"
  fi
else
  : > "$output_file"
  printf '%s' "${MOCK_HTTP_STATUS:-404}"
fi
MOCK

cat > "$mock_bin/ditto" <<'MOCK'
#!/bin/sh
if [ "$1" = '-x' ] && [ "$2" = '-k' ]; then
  destination="$4/Koolo Deck.app"
  mkdir -p "$destination/Contents/MacOS" "$destination/Contents/Frameworks"
  printf '#!/bin/sh\n' > "$destination/Contents/MacOS/mcp_proxy"
  printf '#!/bin/sh\n' > "$destination/Contents/MacOS/crew"
  chmod +x "$destination/Contents/MacOS/mcp_proxy" "$destination/Contents/MacOS/crew"
  printf 'dylib' > "$destination/Contents/Frameworks/libNativeTerm.dylib"
  printf 'v1.3.19\n' > "$destination/Contents/version.txt"
  exit 0
fi
cp -R "$1" "$2"
MOCK

cat > "$mock_bin/xattr" <<'MOCK'
#!/bin/sh
exit 0
MOCK

cat > "$mock_bin/codesign" <<'MOCK'
#!/bin/sh
printf 'codesign %s\n' "$*" >> "$MOCK_CODESIGN_LOG"
exit 0
MOCK

chmod +x "$mock_bin/uname" "$mock_bin/curl" "$mock_bin/ditto" "$mock_bin/xattr" "$mock_bin/codesign"
curl_log="$temporary_directory/curl.log"

if PATH="$mock_bin:$PATH" MOCK_MAC_ARCH=x86_64 MOCK_CURL_LOG="$curl_log" MOCK_CODESIGN_LOG="$temporary_directory/codesign.log" sh "$script_directory/install.sh" >"$temporary_directory/intel-output" 2>&1; then
  cat "$temporary_directory/intel-output" >&2
  printf 'Expected the installer to stop when the mocked Releases API returns HTTP 404.\n' >&2
  exit 1
fi
if ! grep -Fq 'No GitHub Release has been published yet.' "$temporary_directory/intel-output"; then
  cat "$temporary_directory/intel-output" >&2
  printf 'Intel macOS did not reach the Releases API check.\n' >&2
  exit 1
fi
rm -f "$curl_log"

if PATH="$mock_bin:$PATH" MOCK_MAC_ARCH=ppc64 MOCK_CURL_LOG="$curl_log" MOCK_CODESIGN_LOG="$temporary_directory/codesign.log" sh "$script_directory/install.sh" >"$temporary_directory/unsupported-output" 2>&1; then
  cat "$temporary_directory/unsupported-output" >&2
  printf 'Expected the installer to reject an unsupported architecture.\n' >&2
  exit 1
fi
if ! grep -Fq 'Unsupported macOS architecture: ppc64' "$temporary_directory/unsupported-output"; then
  cat "$temporary_directory/unsupported-output" >&2
  printf 'The installer did not report the expected unsupported-architecture message.\n' >&2
  exit 1
fi
if [ -e "$curl_log" ]; then
  printf 'The installer contacted curl before rejecting an unsupported architecture.\n' >&2
  exit 1
fi

if PATH="$mock_bin:$PATH" MOCK_MAC_ARCH=arm64 MOCK_CURL_LOG="$curl_log" MOCK_CODESIGN_LOG="$temporary_directory/codesign.log" sh "$script_directory/install.sh" >"$temporary_directory/output" 2>&1; then
  cat "$temporary_directory/output" >&2
  printf 'Expected the installer to stop when the mocked Releases API returns HTTP 404.\n' >&2
  exit 1
fi

if ! grep -Fq 'No GitHub Release has been published yet.' "$temporary_directory/output"; then
  cat "$temporary_directory/output" >&2
  printf 'The installer did not report the expected no-release message.\n' >&2
  exit 1
fi
if ! [ -e "$curl_log" ]; then
  printf 'The mocked GitHub Releases API was not called.\n' >&2
  exit 1
fi

install_dir="$temporary_directory/Applications"
mkdir -p "$install_dir/Koolo Deck.app/Contents"
printf 'v1.3.18\n' > "$install_dir/Koolo Deck.app/Contents/version.txt"

if ! printf '' | PATH="$mock_bin:$PATH" MOCK_MAC_ARCH=x86_64 MOCK_HTTP_STATUS=200 MOCK_CURL_LOG="$curl_log" MOCK_CODESIGN_LOG="$temporary_directory/codesign.log" KOOLO_DECK_INSTALL_DIR="$install_dir" sh "$script_directory/install.sh" >"$temporary_directory/upgrade-output" 2>&1; then
  cat "$temporary_directory/upgrade-output" >&2
  printf 'Expected piped install to replace an existing Koolo Deck.app without prompting.\n' >&2
  exit 1
fi
if ! grep -Fq 'Updated Koolo Deck to v1.3.19' "$temporary_directory/upgrade-output"; then
  cat "$temporary_directory/upgrade-output" >&2
  printf 'The installer did not report the expected update message.\n' >&2
  exit 1
fi
if [ "$(cat "$install_dir/Koolo Deck.app/Contents/version.txt")" != 'v1.3.19' ]; then
  printf 'Existing Koolo Deck.app was not replaced with the new version.\n' >&2
  exit 1
fi

printf 'Offline installer smoke test passed (mocked Intel/unsupported arch, GitHub 404, and piped overwrite upgrade; no network access).\n'

if ! grep -Fq 'codesign --force --deep --sign -' "$temporary_directory/codesign.log"; then
  printf 'The installer did not ad-hoc sign the installed app.\n' >&2
  exit 1
fi
