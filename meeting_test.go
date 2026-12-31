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

// redial joins the way a browser does after losing its connection.
func redial(t *testing.T, base, id, name, ticket string) client {
	t.Helper()
	conn, _, err := websocket.Dial(t.Context(), base+"/ws/"+id, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	c := client{t, conn}
	c.write(message{Type: "join", Name: name, Ticket: ticket})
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

// admit has a guest ask to join and the host let them in.
func admit(t *testing.T, host client, base, id, name string) (client, message) {
	t.Helper()
	guest := dial(t, base, id, name, "")
	guest.expect("waiting")
	host.write(message{Type: "approve", ID: host.expect("request").ID})
	host.expect("peer-joined")
	return guest, guest.expect("welcome")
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
	t.Parallel()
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
	guest, w := admit(t, host, base, m.id, "Guest")
	if w.Role != "guest" || w.URL != "" || len(w.Peers) != 1 {
		t.Errorf("guest welcome: %+v", w)
	}
	r, _ := http.NewRequest("POST", base+"/api/end", nil)
	r.Header.Set("Authorization", "Bearer test-key")
	go http.DefaultClient.Do(r)
	guest.expect("ended")
	host.expect("ended")
	waitClosed(t, stopped, "stopping the tunnel")
	for _, path := range []string{"/m/", "/ws/"} {
		if got := status(t, base+path+m.id); got != 404 {
			t.Errorf("ended meeting %s: status %d", path, got)
		}
	}
}

func TestRelay(t *testing.T) {
	t.Parallel()
	_, m, base, _ := setup(t)
	host := dial(t, base, m.id, "Host", "test-key")
	hostID := host.expect("welcome").ID
	guest, welcome := admit(t, host, base, m.id, "Guest")

	guest.write(message{Type: "signal", To: "nobody", Data: []byte(`1`)})
	guest.write(message{Type: "ended", To: hostID})
	guest.write(message{Type: "signal", To: hostID, From: hostID, Data: []byte(`{"sdp":"x"}`)})
	got := host.expect("signal")
	if got.From != welcome.ID || string(got.Data) != `{"sdp":"x"}` {
		t.Errorf("relayed %+v, want it stamped with the real sender", got)
	}

	dial(t, base, m.id, " \n", "").expect("name-required")

	guest.conn.CloseNow()
	if left := host.expect("peer-left"); left.ID != welcome.ID {
		t.Errorf("wrong peer left: %+v", left)
	}
}

func TestUnapprovedGuestReachesNobody(t *testing.T) {
	t.Parallel()
	_, m, base, _ := setup(t)
	host := dial(t, base, m.id, "Host", "test-key")
	hostID := host.expect("welcome").ID
	guest, g := admit(t, host, base, m.id, "Guest")

	stranger := dial(t, base, m.id, "Stranger", "wrong-key")
	if w := stranger.expect("waiting"); w.ID != "" || w.Peers != nil || w.URL != "" {
		t.Errorf("waiting guest learned too much: %+v", w)
	}
	strangerID := host.expect("request").ID

	// Neither the stranger nor another guest can approve, and no setup data passes.
	stranger.write(message{Type: "approve", ID: strangerID})
	stranger.write(message{Type: "signal", To: hostID, Data: []byte(`1`)})
	stranger.write(message{Type: "signal", To: g.ID, Data: []byte(`1`)})
	guest.write(message{Type: "approve", ID: strangerID})
	guest.write(message{Type: "decline", ID: strangerID})
	guest.write(message{Type: "signal", To: strangerID, Data: []byte(`1`)})
	guest.write(message{Type: "signal", To: hostID, Data: []byte(`"marker"`)})
	if got := host.expect("signal"); string(got.Data) != `"marker"` {
		t.Errorf("host received %s", got.Data)
	}

	host.write(message{Type: "decline", ID: strangerID})
	stranger.expect("declined") // strict order: nothing arrived before this
	if gone := host.expect("request-gone"); gone.ID != strangerID {
		t.Errorf("wrong request gone: %+v", gone)
	}
	host.write(message{Type: "signal", To: g.ID, Data: []byte(`"after"`)})
	if got := guest.expect("signal"); string(got.Data) != `"after"` {
		t.Errorf("guest received %s", got.Data)
	}
}

func TestFourPeopleThenFull(t *testing.T) {
	t.Parallel()
	_, m, base, _ := setup(t)
	host := dial(t, base, m.id, "Host", "test-key")
	host.expect("welcome")
	admit(t, host, base, m.id, "A")
	b, _ := admit(t, host, base, m.id, "B")
	c := dial(t, base, m.id, "C", "")
	c.expect("waiting")
	cID := host.expect("request").ID
	d := dial(t, base, m.id, "D", "")
	d.expect("waiting")
	host.expect("request")

	host.write(message{Type: "approve", ID: cID})
	if w := c.expect("welcome"); len(w.Peers) != 3 {
		t.Errorf("fourth person sees %d others, want 3", len(w.Peers))
	}
	d.expect("full") // already waiting when the last seat went
	dial(t, base, m.id, "E", "").expect("full")
	host.expect("peer-joined")
	host.expect("request-gone")

	b.conn.CloseNow()
	host.expect("peer-left")
	admit(t, host, base, m.id, "F") // the seat is free again
}

func TestGuestsWaitForHost(t *testing.T) {
	t.Parallel()
	_, m, base, _ := setup(t)
	for range maxWaiting {
		dial(t, base, m.id, "Early", "").expect("waiting")
	}
	dial(t, base, m.id, "Late", "").expect("busy")
	host := dial(t, base, m.id, "Host", "test-key")
	if w := host.expect("welcome"); len(w.Waiting) != maxWaiting || w.Peers != nil {
		t.Errorf("host sees %d waiting, %d in call", len(w.Waiting), len(w.Peers))
	}
}

func TestHostToldWhenLinkLost(t *testing.T) {
	t.Parallel()
	_, m, base, _ := setup(t)
	lost := make(chan struct{})
	m.tunnel = &tunnel{url: m.tunnel.url, stop: m.tunnel.stop, done: lost}
	close(lost)
	host := dial(t, base, m.id, "Host", "test-key")
	host.expect("welcome")
	host.expect("link-lost")
}

func TestHostAwayEndsMeeting(t *testing.T) {
	t.Parallel()
	s, m, base, stopped := setup(t)
	s.hostReturns = 300 * time.Millisecond
	host := dial(t, base, m.id, "Host", "test-key")
	host.expect("welcome")
	guest, _ := admit(t, host, base, m.id, "Guest")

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

func TestGuestReconnects(t *testing.T) {
	t.Parallel()
	_, m, base, _ := setup(t)
	host := dial(t, base, m.id, "Host", "test-key")
	if w := host.expect("welcome"); w.Ticket != "" {
		t.Error("the host has a key and needs no ticket")
	}
	guest, first := admit(t, host, base, m.id, "Guest")

	guest.conn.CloseNow()
	host.expect("peer-left")
	back := redial(t, base, m.id, "Someone else", first.Ticket)
	second := back.expect("welcome")
	if len(second.Peers) != 1 || second.Ticket == "" || second.Ticket == first.Ticket {
		t.Errorf("welcome after reconnecting: %+v", second)
	}
	if j := host.expect("peer-joined"); j.Name != "Guest" || j.ID != second.ID || j.Ticket != "" {
		t.Errorf("host sees %+v, want the approved name and no ticket", j)
	}

	// The browser can notice a lost connection before the server does.
	again := redial(t, base, m.id, "Guest", second.Ticket)
	again.expect("welcome")
	if left := host.expect("peer-left"); left.ID != second.ID {
		t.Errorf("wrong peer left: %+v", left)
	}
	host.expect("peer-joined")
	back.conn.CloseNow() // the old connection's own cleanup must not announce it again
	time.Sleep(200 * time.Millisecond)

	// Used, invented and empty tickets all need approval.
	for _, ticket := range []string{first.Ticket, second.Ticket, "invented", ""} {
		redial(t, base, m.id, "Stranger", ticket).expect("waiting")
		host.expect("request")
	}
}

func TestLateReconnectNeedsApproval(t *testing.T) {
	t.Parallel()
	s, m, base, _ := setup(t)
	s.guestReturns = 0
	host := dial(t, base, m.id, "Host", "test-key")
	host.expect("welcome")
	guest, w := admit(t, host, base, m.id, "Guest")
	guest.conn.CloseNow()
	host.expect("peer-left")
	redial(t, base, m.id, "Guest", w.Ticket).expect("waiting")
}

func TestReconnectRespectsSeats(t *testing.T) {
	t.Parallel()
	_, m, base, _ := setup(t)
	host := dial(t, base, m.id, "Host", "test-key")
	host.expect("welcome")
	admit(t, host, base, m.id, "A")
	admit(t, host, base, m.id, "B")
	c, cw := admit(t, host, base, m.id, "C")

	// C returns to the last seat, so whoever asked meanwhile is turned away.
	c.conn.CloseNow()
	host.expect("peer-left")
	d := dial(t, base, m.id, "D", "")
	d.expect("waiting")
	host.expect("request")
	c = redial(t, base, m.id, "C", cw.Ticket)
	cw = c.expect("welcome")
	d.expect("full")
	host.expect("peer-joined")
	host.expect("request-gone")

	// The host gave C's seat away: a ticket is not a fifth seat.
	c.conn.CloseNow()
	host.expect("peer-left")
	admit(t, host, base, m.id, "E")
	redial(t, base, m.id, "C", cw.Ticket).expect("full")
}

func TestHostReopensMeeting(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
	_, m, base, _ := setup(t)
	_, res, err := websocket.Dial(t.Context(), base+"/ws/"+m.id, &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": {"https://evil.example"}},
	})
	if err == nil || res == nil || res.StatusCode != http.StatusForbidden {
		t.Errorf("cross-origin WebSocket was not refused: %v", err)
	}
}

func TestShutdownWhileCreating(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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
