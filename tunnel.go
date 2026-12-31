package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"
)

type tunnel struct {
	url  string
	stop func()          // stops cloudflared and waits for it to exit
	done <-chan struct{} // closed when cloudflared exits
}

var tunnelURL = regexp.MustCompile(`https://[a-z0-9-]+\.trycloudflare\.com`)

// findTunnelURL ignores the API host, which appears in cloudflared's error lines.
func findTunnelURL(line string) string {
	if u := tunnelURL.FindString(line); u != "https://api.trycloudflare.com" {
		return u
	}
	return ""
}

func installHint(goos string) string {
	if goos == "darwin" {
		return "Run: brew install cloudflared"
	}
	return "Run the HostCall install command again, or get it from https://github.com/cloudflare/cloudflared/releases/latest"
}

// startTunnel runs cloudflared and returns once the public link accepts traffic.
// ponytail: if hostcall itself is killed with SIGKILL, cloudflared is left running.
func startTunnel(ctx context.Context, target string) (*tunnel, error) {
	path, err := exec.LookPath("cloudflared")
	if err != nil {
		return nil, errors.New("cloudflared is not installed. " + installHint(runtime.GOOS))
	}
	ctx, cancel := context.WithCancel(ctx)
	// An empty config keeps a user's own ~/.cloudflared config from blocking quick tunnels.
	cmd := exec.CommandContext(ctx, path, "tunnel", "--config", os.DevNull,
		"--no-autoupdate", "--grace-period", "2s", "--url", target)
	cmd.Cancel = func() error {
		if runtime.GOOS == "windows" {
			return cmd.Process.Kill() // Windows cannot send an interrupt to one process
		}
		return cmd.Process.Signal(os.Interrupt)
	}
	cmd.WaitDelay = 5 * time.Second // then kill
	out, err := cmd.StderrPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		cancel()
		return nil, fmt.Errorf("could not start cloudflared: %w", err)
	}

	ready := make(chan string, 1)
	done := make(chan struct{})
	var lastLine string // when cloudflared gives up, its last line says why; read only after done is closed
	go func() {
		defer close(done)
		var url string
		lines := bufio.NewScanner(out)
		for lines.Scan() {
			line := lines.Text()
			if u := findTunnelURL(line); u != "" && url == "" {
				url = u
			}
			// The empty config is deliberate, so its warning is never the cause.
			if strings.TrimSpace(line) != "" && !strings.Contains(line, "Configuration file") {
				lastLine = line
			}
			if url != "" && strings.Contains(line, "Registered tunnel connection") {
				select {
				case ready <- url:
				default:
				}
			}
		}
		io.Copy(io.Discard, out) // keep the pipe flowing if a line was too long to scan
		cmd.Wait()
	}()
	stop := func() { cancel(); <-done }

	select {
	case url := <-ready:
		return &tunnel{url: url, stop: stop, done: done}, nil
	case <-done:
		cancel()
		return nil, fmt.Errorf("Cloudflare did not provide a link. Wait a moment, then try again. Details: %s", lastLine)
	case <-time.After(30 * time.Second):
		stop()
		return nil, errors.New("the link was not ready after 30 seconds. Check your internet connection, then try again")
	}
}
