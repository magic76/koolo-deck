#!/bin/sh
# Offline smoke test for the installer's no-release path.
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
printf 'mock curl called\n' >> "$MOCK_CURL_LOG"
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o)
      shift
      output_file=$1
      ;;
    -w)
      shift
      ;;
  esac
  shift
done
[ -n "$output_file" ] || exit 2
: > "$output_file"
printf '404'
MOCK

cat > "$mock_bin/ditto" <<'MOCK'
#!/bin/sh
exit 0
MOCK

cat > "$mock_bin/xattr" <<'MOCK'
#!/bin/sh
exit 0
MOCK

chmod +x "$mock_bin/uname" "$mock_bin/curl" "$mock_bin/ditto" "$mock_bin/xattr"
curl_log="$temporary_directory/curl.log"

if PATH="$mock_bin:$PATH" MOCK_MAC_ARCH=x86_64 MOCK_CURL_LOG="$curl_log" sh "$script_directory/install.sh" >"$temporary_directory/intel-output" 2>&1; then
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

if PATH="$mock_bin:$PATH" MOCK_MAC_ARCH=ppc64 MOCK_CURL_LOG="$curl_log" sh "$script_directory/install.sh" >"$temporary_directory/unsupported-output" 2>&1; then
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

if PATH="$mock_bin:$PATH" MOCK_MAC_ARCH=arm64 MOCK_CURL_LOG="$curl_log" sh "$script_directory/install.sh" >"$temporary_directory/output" 2>&1; then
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

printf 'Offline installer smoke test passed (mocked Intel/unsupported arch and GitHub 404; no network access).\n'
