package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHostActionsRequireKey(t *testing.T) {
	t.Parallel()
	const key = "test-key"
	h := newServer(key, fakeTunnel(nil)).handler()
	for _, path := range []string{"/api/create", "/api/end"} {
		for _, tc := range []struct {
			name, auth string
			allowed    bool
		}{
			{"no key", "", false},
			{"empty key", "Bearer ", false},
			{"wrong key", "Bearer wrong", false},
			{"key prefix", "Bearer test", false},
			{"right key", "Bearer " + key, true},
		} {
			t.Run(path+" "+tc.name, func(t *testing.T) {
				r := httptest.NewRequest("POST", path, nil)
				r.RemoteAddr = "127.0.0.1:1234" // localhost must earn no trust
				if tc.auth != "" {
					r.Header.Set("Authorization", tc.auth)
				}
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if allowed := w.Code != http.StatusForbidden; allowed != tc.allowed {
					t.Errorf("status %d, want allowed=%v", w.Code, tc.allowed)
				}
			})
		}
	}
}
