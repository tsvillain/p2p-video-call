package main

import (
	"crypto/subtle"
	"net/http"
	"os/exec"
	"runtime"
)

// requireHost lets a request through only if it carries the host key.
// The client address proves nothing: tunnel traffic also comes from localhost.
func requireHost(key string, next http.HandlerFunc) http.HandlerFunc {
	want := []byte("Bearer " + key)
	return func(w http.ResponseWriter, r *http.Request) {
		got := []byte(r.Header.Get("Authorization"))
		if subtle.ConstantTimeCompare(got, want) != 1 {
			http.Error(w, "only the host can do this", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

func openBrowser(url string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", url).Run()
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Run()
	default:
		return exec.Command("xdg-open", url).Run()
	}
}
