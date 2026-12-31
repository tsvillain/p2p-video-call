package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// fakeCloudflared puts a shell script named cloudflared first on the PATH.
func fakeCloudflared(t *testing.T, script string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("needs a POSIX shell")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "cloudflared"), []byte("#!/bin/sh\n"+script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func TestStartTunnel(t *testing.T) {
	fakeCloudflared(t, `
echo "INF |  https://some-words.trycloudflare.com  |" >&2
echo "INF Registered tunnel connection" >&2
exec sleep 60
`)
	tun, err := startTunnel(t.Context(), "http://127.0.0.1:1")
	if err != nil {
		t.Fatal(err)
	}
	if tun.url != "https://some-words.trycloudflare.com" {
		t.Errorf("url %q", tun.url)
	}
	tun.stop()
	waitClosed(t, tun.done, "cloudflared exit")
}

func TestStartTunnelReportsCause(t *testing.T) {
	fakeCloudflared(t, `
echo "ERR Configuration file /dev/null was empty" >&2
echo "INF Requesting new quick Tunnel" >&2
echo "failed to request quick Tunnel: too many requests" >&2
exit 1
`)
	_, err := startTunnel(t.Context(), "http://127.0.0.1:1")
	if err == nil || !strings.Contains(err.Error(), "too many requests") {
		t.Errorf("error hides the cause: %v", err)
	}
}
