#!/bin/sh
# Installs nullrivet from a release on GitHub in ~/.local/bin:
#
#   curl -fsSL https://github.com/lex0c/nullrivet/releases/latest/download/install.sh | sh
#   ... | sh -s -- 1.7.0                  # a given release
#   ... | sh -s -- --require-provenance   # only once the provenance is verified
#
# The latest release is resolved to its version first, and each check holds the file to that
# version: the release's SHA256SUMS; the provenance attestation of the release workflow run for its
# tag, where the GitHub CLI can verify it; and the version the executable reports. The checks run in
# a directory next to the installed executable, which the new one replaces by a rename once every
# check passed: a failed installation leaves the previous executable as it was.
set -eu

repo=lex0c/nullrivet
signer=lex0c/nullrivet/.github/workflows/release.yml
releases=https://github.com/$repo/releases

say() { printf 'nullrivet install: %s\n' "$*" >&2; }
fail() {
  say "$*"
  exit 1
}

usage="usage: install.sh [--require-provenance] [version], such as 1.7.0; the latest without one"
require_provenance=
requested=
for arg do
  case $arg in
    --require-provenance) require_provenance=1 ;;
    -*) fail "$usage" ;;
    *)
      [ -z "$requested" ] || fail "$usage"
      requested=$arg
      ;;
  esac
done

# A release's version, checked before it is part of a URL: three numbers, digits and dots only.
is_release() {
  case $1 in
    *[!0-9.]* | '') return 1 ;;
  esac
  printf '%s\n' "$1" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+'
}

command -v curl >/dev/null 2>&1 || fail "curl is needed to download nullrivet"
get() { curl --fail --silent --show-error --proto '=https' --tlsv1.2 "$@"; }

if [ -z "$requested" ]; then
  # GitHub answers the latest release's address with a redirect to the page of its tag.
  location=$(get --output /dev/null --write-out '%{redirect_url}' "$releases/latest") ||
    fail "the latest release could not be found"
  version=${location##*/tag/v}
  { [ "$version" != "$location" ] && is_release "$version"; } ||
    fail "the latest release could not be found: $releases/latest leads to '$location'"
else
  version=${requested#v}
  is_release "$version" || fail "the version must be a release such as 1.7.0, not '$requested'"
fi
url=$releases/download/v$version

case $(uname -s) in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) fail "nullrivet runs on Linux and macOS, not on $(uname -s)" ;;
esac
case $(uname -m) in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "nullrivet has no executable for $(uname -m)" ;;
esac
# A shell that Rosetta translates reports x86_64 on Apple silicon, whose own executable runs there.
if [ "$os" = darwin ] && [ "$arch" = x64 ] &&
  [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
  arch=arm64
fi
file=nullrivet-$os-$arch

if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1"; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1"; }
else
  fail "sha256sum or shasum is needed to check the download"
fi

[ -n "${HOME:-}" ] || fail "HOME is not set"
bin=$HOME/.local/bin
mkdir -p "$bin"
# In the directory of the installed executable: the downloaded one runs from where it will be
# installed, and replaces the installed one by a rename, which no reader sees in half.
work=$(mktemp -d "$bin/.nullrivet-install.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

fetch() {
  get --location --output "$work/$1" "$url/$1" ||
    fail "$url/$1 could not be downloaded; nothing was installed"
}
fetch "$file"
fetch SHA256SUMS

expected=$(awk -v name="$file" '$2 == name { n++; sum = $1 } END { if (n == 1) print sum }' \
  "$work/SHA256SUMS")
case $expected in
  *[!0-9a-f]* | '') expected= ;;
esac
[ ${#expected} -eq 64 ] ||
  fail "the release's SHA256SUMS does not list $file once; nothing was installed"
actual=$(sha256 "$work/$file" | cut -d ' ' -f 1)
[ "$actual" = "$expected" ] ||
  fail "$file is not the file the release's SHA256SUMS lists; nothing was installed"

# SHA256SUMS comes from the same release: it finds a damaged download, not a replaced release.
# The attestation, signed by the release workflow, names where the file was built, and for which
# tag: an authentic executable of another release does not pass for this one. It is verified where
# gh can: gh attestation came in gh 2.49, and --source-ref, which holds it to the tag, later. Where
# gh cannot, why is told before the executable runs.
# The releases and their attestations are on github.com. gh is held to it whatever GH_HOST names: a
# gh set up for a GitHub Enterprise server would ask that server, and its refusal would stop the
# installation as if the release were not authentic. The server's tokens are of no use to gh here.
GH_HOST=github.com
export GH_HOST
unset GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN
unverified=
if ! command -v gh >/dev/null 2>&1; then
  unverified="the GitHub CLI (gh) is not installed"
else
  gh_version=$(gh --version 2>/dev/null |
    sed -n '1s/^gh version \([0-9][0-9]*\.[0-9][0-9]*\).*/\1/p')
  case $gh_version in
    '') unverified="the version of gh cannot be read" ;;
    *)
      major=${gh_version%%.*}
      minor=${gh_version#*.}
      if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 49 ]; }; then
        unverified="gh $gh_version is older than 2.49, which verifies attestations"
      elif ! gh attestation verify --help 2>/dev/null | grep -q -- '--source-ref'; then
        unverified="gh $gh_version has no --source-ref, which holds an attestation to a tag"
      elif ! gh auth status --hostname github.com >/dev/null 2>&1; then
        unverified="gh is not signed in to github.com"
      fi
      ;;
  esac
fi
verify="gh attestation verify $bin/nullrivet --repo $repo --signer-workflow $signer"
verify="$verify --source-ref refs/tags/v$version"
if [ -z "$unverified" ]; then
  gh attestation verify "$work/$file" --repo "$repo" --signer-workflow "$signer" \
    --source-ref "refs/tags/v$version" >&2 ||
    fail "the provenance of $file could not be verified for v$version; nothing was installed"
elif [ -n "$require_provenance" ]; then
  fail "the provenance of $file cannot be verified, which --require-provenance asks for:" \
    "$unverified; nothing was installed"
else
  say "the checksum shows the download is intact; its provenance was not verified: $unverified."
  say "Once it is installed, verify it with a gh that can, signed in:"
  say "  $verify"
fi

chmod 755 "$work/$file"
if ! printed=$("$work/$file" --version 2>&1); then
  [ "$os" = linux ] && printed="$printed; the Linux executables need glibc"
  fail "$file does not run on this system: $printed; nothing was installed"
fi
# Where the provenance was not verified, an authentic executable of another release, listed in
# that release's SHA256SUMS, passes the checksum: the version it reports must be the one asked for.
[ "$printed" = "nullrivet $version" ] ||
  fail "$file reports '$printed', not nullrivet $version; nothing was installed"
mv -f "$work/$file" "$bin/nullrivet"
say "installed nullrivet $version in $bin/nullrivet"
case ":$PATH:" in
  *":$bin:"*) ;;
  *) say "$bin is not on your PATH; add it in your shell's profile to run nullrivet by name" ;;
esac
