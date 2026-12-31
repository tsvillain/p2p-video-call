#!/bin/sh
# Installs HostCall and cloudflared on Linux, for this user only. No sudo.
#   HOSTCALL_DIR  where to install (default ~/.local/bin)
#   HOSTCALL_URL  where to download from (default the latest GitHub release)
set -eu

main() {
  url=${HOSTCALL_URL:-https://github.com/tsvillain/p2p-video-call/releases/latest/download}
  dir=${HOSTCALL_DIR:-$HOME/.local/bin}

  if [ "$(uname -s)" != Linux ]; then
    echo "This script is for Linux. On a Mac run: brew install tsvillain/tap/hostcall" >&2
    exit 1
  fi
  case $(uname -m) in
    x86_64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) echo "HostCall has no build for $(uname -m)." >&2; exit 1 ;;
  esac

  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  file=hostcall_linux_$arch.tar.gz
  echo "Downloading HostCall..."
  curl -fsSL "$url/$file" -o "$tmp/$file"
  curl -fsSL "$url/checksums.txt" -o "$tmp/checksums.txt"
  (cd "$tmp" && grep " $file\$" checksums.txt | sha256sum -c - >/dev/null) || {
    echo "The download is damaged. Try again." >&2
    exit 1
  }
  tar -xzf "$tmp/$file" -C "$tmp"
  mkdir -p "$dir"
  install -m 755 "$tmp/hostcall" "$dir/hostcall"

  if ! command -v cloudflared >/dev/null && [ ! -x "$dir/cloudflared" ]; then
    echo "Downloading cloudflared from Cloudflare..."
    curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$arch" -o "$tmp/cloudflared"
    install -m 755 "$tmp/cloudflared" "$dir/cloudflared"
  fi

  echo "Installed $("$dir/hostcall" -version)."
  case ":$PATH:" in
    *":$dir:"*) echo "Start it with: hostcall" ;;
    *) echo "Start it with: $dir/hostcall"
       echo "To type just hostcall, add $dir to your PATH." ;;
  esac
}

main # last line, so a cut-off download runs nothing
