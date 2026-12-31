package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHandler(t *testing.T) {
	t.Parallel()
	h := newServer("test-key", fakeTunnel(nil)).handler()
	for _, tc := range []struct {
		path, contains, mime string
		status               int
	}{
		{"/", "<title>HostCall</title>", "text/html", http.StatusOK},
		{"/style.css", "--primary", "text/css", http.StatusOK},
		{"/call.js", "getUserMedia", "text/javascript", http.StatusOK},
		{"/icons.svg", "<symbol", "image/svg+xml", http.StatusOK},
		{"/missing", "", "", http.StatusNotFound},
		{"/m/unknown", "This meeting does not exist", "text/html", http.StatusNotFound},
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", tc.path, nil))
		if w.Code != tc.status {
			t.Errorf("%s: status %d, want %d", tc.path, w.Code, tc.status)
		}
		if !strings.Contains(w.Body.String(), tc.contains) {
			t.Errorf("%s: body does not contain %q", tc.path, tc.contains)
		}
		if got := w.Header().Get("Content-Type"); !strings.HasPrefix(got, tc.mime) {
			t.Errorf("%s: type %q, want %q", tc.path, got, tc.mime)
		}
		if !strings.Contains(w.Header().Get("Content-Security-Policy"), "default-src 'self'") {
			t.Errorf("%s: missing content security policy", tc.path)
		}
	}
}
