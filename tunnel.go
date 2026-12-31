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

// startTunnel runs cloudflared and returns once the public link accepts traffic.
// ponytail: if p2pcall itself is killed with SIGKILL, cloudflared is left running.
func startTunnel(ctx context.Context, target string) (*tunnel, error) {
	path, err := exec.LookPath("cloudflared")
	if err != nil {
		return nil, errors.New("cloudflared is not installed. On macOS run: brew install cloudflared")
	}
	ctx, cancel := context.WithCancel(ctx)
	// An empty config keeps a user's own ~/.cloudflared config from blocking quick tunnels.
	cmd := exec.CommandContext(ctx, path, "tunnel", "--config", os.DevNull,
		"--no-autoupdate", "--grace-period", "2s", "--url", target)
	cmd.Cancel = func() error { return cmd.Process.Signal(os.Interrupt) }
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
	var lastError string // read only after done is closed
	go func() {
		defer close(done)
		var url string
		lines := bufio.NewScanner(out)
		for lines.Scan() {
			line := lines.Text()
			if u := findTunnelURL(line); u != "" && url == "" {
				url = u
			}
			if strings.Contains(line, " ERR ") || strings.Contains(line, "failed to") {
				lastError = line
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
		return nil, fmt.Errorf("cloudflared stopped before the link was ready. %s", lastError)
	case <-time.After(30 * time.Second):
		stop()
		return nil, fmt.Errorf("the link was not ready after 30 seconds. %s", lastError)
	}
}
