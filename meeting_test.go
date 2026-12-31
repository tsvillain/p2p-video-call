package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// fakeTunnel closes stopped, if given, when the tunnel is stopped.
func fakeTunnel(stopped chan struct{}) func(context.Context) (*tunnel, error) {
	return func(context.Context) (*tunnel, error) {
		if stopped == nil {
			stopped = make(chan struct{})
		}
		return &tunnel{url: "https://test.trycloudflare.com", stop: func() { close(stopped) }, done: stopped}, nil
	}
}

type client struct {
	t    *testing.T
	conn *websocket.Conn
}

func dial(t *testing.T, base, id, name, key string) client {
	t.Helper()
	conn, _, err := websocket.Dial(t.Context(), base+"/ws/"+id, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	c := client{t, conn}
	c.write(message{Type: "join", Name: name, Key: key})
	return c
}

func (c client) write(m message) {
	c.t.Helper()
	if err := wsjson.Write(c.t.Context(), c.conn, m); err != nil {
		c.t.Fatal(err)
	}
}

func (c client) expect(typ string) message {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(c.t.Context(), 3*time.Second)
	defer cancel()
	var m message
	if err := wsjson.Read(ctx, c.conn, &m); err != nil {
		c.t.Fatalf("waiting for %q: %v", typ, err)
	}
	if m.Type != typ {
		c.t.Fatalf("got %q, want %q", m.Type, typ)
	}
	return m
}

func setup(t *testing.T) (s *server, m *meeting, base string, stopped chan struct{}) {
	t.Helper()
	stopped = make(chan struct{})
	s = newServer("test-key", fakeTunnel(stopped))
	ts := httptest.NewServer(s.handler())
	t.Cleanup(ts.Close)
	t.Cleanup(s.shutdown)
	m, err := s.create()
	if err != nil {
		t.Fatal(err)
	}
	return s, m, ts.URL, stopped
}

func waitClosed(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s did not happen", what)
	}
}

func status(t *testing.T, url string) int {
	t.Helper()
	res, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	return res.StatusCode
}

func TestMeetingLifecycle(t *testing.T) {
	s, m, base, stopped := setup(t)
	if again, _ := s.create(); again != m {
		t.Error("creating twice should return the active meeting")
	}
	if got := status(t, base+"/m/"+m.id); got != 200 {
		t.Errorf("active meeting: status %d", got)
	}
	if got := status(t, base+"/m/unknown"); got != 404 {
		t.Errorf("unknown meeting: status %d", got)
	}
	host := dial(t, base, m.id, "Host", "test-key")
	if w := host.expect("welcome"); w.Role != "host" || !strings.HasSuffix(w.URL, "/m/"+m.id) {
		t.Errorf("host welcome: %+v", w)
	}
	guest := dial(t, base, m.id, "Guest", "")
	if w := guest.expect("welcome"); w.Role != "guest" || w.URL != "" || len(w.Peers) != 1 {
		t.Errorf("guest welcome: %+v", w)
	}
	r, _ := http.NewRequest("POST", base+"/api/end", nil)
	r.Header.Set("Authorization", "Bearer test-key")
	go http.DefaultClient.Do(r)
	guest.expect("ended")
	host.expect("peer-joined")
	host.expect("ended")
	waitClosed(t, stopped, "stopping the tunnel")
	for _, path := range []string{"/m/", "/ws/"} {
		if got := status(t, base+path+m.id); got != 404 {
			t.Errorf("ended meeting %s: status %d", path, got)
		}
	}
}

func TestRelay(t *testing.T) {
	_, m, base, _ := setup(t)
	host := dial(t, base, m.id, "Host", "test-key")
	hostID := host.expect("welcome").ID
	guest := dial(t, base, m.id, "Guest", "wrong-key")
	welcome := guest.expect("welcome")
	if welcome.Role != "guest" {
		t.Fatal("a wrong key must not make a host")
	}
	host.expect("peer-joined")

	guest.write(message{Type: "signal", To: "nobody", Data: []byte(`1`)})
	guest.write(message{Type: "ended", To: hostID})
	guest.write(message{Type: "signal", To: hostID, From: hostID, Data: []byte(`{"sdp":"x"}`)})
	got := host.expect("signal")
	if got.From != welcome.ID || string(got.Data) != `{"sdp":"x"}` {
		t.Errorf("relayed %+v, want it stamped with the real sender", got)
	}

	dial(t, base, m.id, "Third", "").expect("full")
	dial(t, base, m.id, " \n", "").expect("name-required")

	guest.conn.CloseNow()
	if left := host.expect("peer-left"); left.ID != welcome.ID {
		t.Errorf("wrong peer left: %+v", left)
	}
	dial(t, base, m.id, "Next", "").expect("welcome") // the seat is free again
}

func TestGuestsCannotTakeHostSeat(t *testing.T) {
	_, m, base, _ := setup(t)
	dial(t, base, m.id, "Guest", "").expect("welcome")
	dial(t, base, m.id, "Second", "").expect("full")
	dial(t, base, m.id, "Host", "test-key").expect("welcome")
}

func TestHostAwayEndsMeeting(t *testing.T) {
	s, m, base, stopped := setup(t)
	s.hostReturns = 300 * time.Millisecond
	host := dial(t, base, m.id, "Host", "test-key")
	host.expect("welcome")
	guest := dial(t, base, m.id, "Guest", "")
	guest.expect("welcome")

	host.conn.CloseNow()
	guest.expect("peer-left")
	host = dial(t, base, m.id, "Host", "test-key") // back in time, as after a refresh
	host.expect("welcome")
	guest.expect("peer-joined")
	time.Sleep(2 * s.hostReturns)
	if s.find(m.id) == nil {
		t.Fatal("meeting ended although the host came back")
	}

	host.conn.CloseNow()
	guest.expect("peer-left")
	guest.expect("ended")
	waitClosed(t, stopped, "stopping the tunnel")
}

func TestHostReopensMeeting(t *testing.T) {
	s, m, base, _ := setup(t)
	first := dial(t, base, m.id, "Host", "test-key")
	first.expect("welcome")
	second := dial(t, base, m.id, "Host", "test-key")
	if w := second.expect("welcome"); len(w.Peers) != 0 {
		t.Errorf("old host connection still listed: %+v", w)
	}
	first.expect("replaced")
	if s.find(m.id) == nil {
		t.Error("meeting ended")
	}
}

func TestOtherOriginsRejected(t *testing.T) {
	_, m, base, _ := setup(t)
	_, res, err := websocket.Dial(t.Context(), base+"/ws/"+m.id, &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": {"https://evil.example"}},
	})
	if err == nil || res == nil || res.StatusCode != http.StatusForbidden {
		t.Errorf("cross-origin WebSocket was not refused: %v", err)
	}
}

func TestShutdownWhileCreating(t *testing.T) {
	started := make(chan struct{})
	s := newServer("k", func(ctx context.Context) (*tunnel, error) {
		close(started)
		<-ctx.Done()
		return nil, errors.New("cancelled")
	})
	go s.create()
	<-started
	finished := make(chan struct{})
	go func() { s.shutdown(); close(finished) }()
	waitClosed(t, finished, "shutdown")
}

func TestFindTunnelURL(t *testing.T) {
	for line, want := range map[string]string{
		`INF |  https://two-words-here.trycloudflare.com  |`:             "https://two-words-here.trycloudflare.com",
		`failed to request: Post "https://api.trycloudflare.com/tunnel"`: "",
		`INF Starting tunnel`: "",
	} {
		if got := findTunnelURL(line); got != want {
			t.Errorf("%q: got %q", line, got)
		}
	}
}
