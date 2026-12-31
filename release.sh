#!/bin/sh
# Builds the release archives, checksums, installers and Homebrew formula into dist/. It publishes nothing.
# Usage: ./release.sh 1.0.0
set -eu
export COPYFILE_DISABLE=1 # keeps macOS tar from adding hidden ._ files, which break cleanup on Windows
version=${1:?usage: ./release.sh VERSION}
url=${BASE_URL:-https://github.com/tsvillain/p2p-video-call/releases/download/v$version}

go vet ./...
go test ./...
rm -rf dist
mkdir dist

for target in darwin_arm64 darwin_amd64 linux_arm64 linux_amd64 windows_arm64 windows_amd64; do
  dir=dist/$target
  mkdir "$dir"
  exe=; [ "${target%_*}" = windows ] && exe=.exe
  CGO_ENABLED=0 GOOS=${target%_*} GOARCH=${target#*_} \
    go build -trimpath -ldflags "-s -w -X main.version=$version" -o "$dir/hostcall$exe" .
  cp LICENSE THIRD_PARTY_LICENSES README.md "$dir/"
  tar -czf "dist/hostcall_$target.tar.gz" -C "$dir" .
  rm -r "$dir"
done

cp install.sh install.ps1 dist/
(cd dist && shasum -b -a 256 *.tar.gz | sed "s/ \*/  /" > checksums.txt)

sha() { shasum -b -a 256 "dist/hostcall_$1.tar.gz" | cut -d' ' -f1; }
cat > dist/hostcall.rb <<EOF
class Hostcall < Formula
  desc "Private peer-to-peer video calls, hosted from your own computer"
  homepage "https://github.com/tsvillain/p2p-video-call"
  version "$version"
  license "MIT"

  depends_on "cloudflared"

  on_macos do
    on_arm do
      url "$url/hostcall_darwin_arm64.tar.gz"
      sha256 "$(sha darwin_arm64)"
    end
    on_intel do
      url "$url/hostcall_darwin_amd64.tar.gz"
      sha256 "$(sha darwin_amd64)"
    end
  end

  on_linux do
    on_arm do
      url "$url/hostcall_linux_arm64.tar.gz"
      sha256 "$(sha linux_arm64)"
    end
    on_intel do
      url "$url/hostcall_linux_amd64.tar.gz"
      sha256 "$(sha linux_amd64)"
    end
  end

  def install
    bin.install "hostcall"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/hostcall -version")
  end
end
EOF
ls -lh dist
