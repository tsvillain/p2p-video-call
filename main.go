// Command hostcall hosts small peer-to-peer video calls from this machine.
package main

import (
	"context"
	"crypto/rand"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

var version = "dev" // set by release.sh

//go:embed web
var webFiles embed.FS

func (s *server) handler() http.Handler {
	web, err := fs.Sub(webFiles, "web")
	if err != nil {
		panic(err) // embedded at build time, so this cannot fail at runtime
	}
	// The system's own list can be wrong, above all on Windows, and browsers refuse
	// scripts and styles served as the wrong type.
	for ext, typ := range map[string]string{
		".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml",
	} {
		if err := mime.AddExtensionType(ext, typ); err != nil {
			panic(err)
		}
	}
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServerFS(web))
	mux.HandleFunc("GET /m/{id}", func(w http.ResponseWriter, r *http.Request) {
		if s.find(r.PathValue("id")) == nil {
			page, _ := fs.ReadFile(web, "not-found.html") // embedded, so it is always there
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusNotFound)
			w.Write(page)
			return
		}
		http.ServeFileFS(w, r, web, "call.html")
	})
	mux.HandleFunc("GET /ws/{id}", s.serveWS)
	mux.HandleFunc("POST /api/create", requireHost(s.hostKey, func(w http.ResponseWriter, r *http.Request) {
		m, err := s.create()
		switch {
		case errors.Is(err, errBusy):
			http.Error(w, err.Error(), http.StatusConflict)
		case err != nil:
			http.Error(w, err.Error(), http.StatusBadGateway)
		default:
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]string{"id": m.id, "url": m.tunnel.url + "/m/" + m.id})
		}
	}))
	mux.HandleFunc("POST /api/end", requireHost(s.hostKey, func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		m := s.meeting
		s.mu.Unlock()
		s.end(m)
		w.WriteHeader(http.StatusNoContent)
	}))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		// Same-origin only: the browser enforces the "no third-party requests" rule.
		h.Set("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Cache-Control", "no-store") // a dead link must not open from a cache
		mux.ServeHTTP(w, r)
	})
}

func main() {
	port := flag.Int("port", 7420, "local port to listen on")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println("hostcall", version)
		return
	}

	// Loopback only: guests arrive through the tunnel, never directly.
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(*port))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("cannot listen on %s: %v\nTry another port with -port", addr, err)
	}
	local := "http://" + ln.Addr().String()

	hostKey := rand.Text() // at least 128 bits, new on every run
	s := newServer(hostKey, func(ctx context.Context) (*tunnel, error) { return startTunnel(ctx, local) })
	srv := &http.Server{Handler: s.handler(), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.shutdown()
			log.Fatal(err)
		}
	}()
	fmt.Printf("HostCall is running at %s\nPress Ctrl+C to stop.\n", local)
	go func() {
		// The fragment never leaves the browser, so the key stays out of requests and logs.
		url := local + "/#" + hostKey
		if err := openBrowser(url); err != nil {
			fmt.Printf("Could not open your browser. Open this private host link yourself and do not share it:\n%s\n", url)
		}
	}()

	stop, release := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	<-stop.Done()
	release() // a second Ctrl+C quits at once
	fmt.Println("\nStopping...")
	s.shutdown()
	srv.Close()
}
