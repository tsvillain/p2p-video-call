package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

const (
	maxPeople       = 4 // everyone uploads to everyone else, so this stays small
	maxWaiting      = 10
	maxNameLength   = 40
	maxMessageBytes = 64 << 10
	joinTimeout     = 10 * time.Second
	pingEvery       = 30 * time.Second // Cloudflare drops idle WebSockets
)

type message struct {
	Type    string          `json:"type"`
	ID      string          `json:"id,omitempty"`
	Name    string          `json:"name,omitempty"`
	Key     string          `json:"key,omitempty"`
	Role    string          `json:"role,omitempty"`
	URL     string          `json:"url,omitempty"`
	To      string          `json:"to,omitempty"`
	From    string          `json:"from,omitempty"`
	Peers   []peer          `json:"peers,omitempty"`
	Waiting []peer          `json:"waiting,omitempty"`
	Data    json.RawMessage `json:"data,omitempty"`
}

type peer struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type participant struct {
	peer
	host   bool
	joined bool // false while waiting for the host's approval; guarded by server.mu
	conn   *websocket.Conn
	send   chan message  // closed, under server.mu, when the participant is removed
	done   chan struct{} // closed when every queued message is written and conn is closed
}

type meeting struct {
	id        string
	tunnel    *tunnel
	people    map[string]*participant
	hostTimer *time.Timer // ends the meeting while the host is away
}

func (m *meeting) host() *participant {
	for _, p := range m.people {
		if p.host {
			return p
		}
	}
	return nil
}

func (m *meeting) joinedGuests() int {
	n := 0
	for _, p := range m.people {
		if p.joined && !p.host {
			n++
		}
	}
	return n
}

// server holds the one active meeting. Its fields can be replaced in tests.
type server struct {
	hostKey     string
	openTunnel  func(context.Context) (*tunnel, error)
	hostArrives time.Duration // time for the host to join a new meeting
	hostReturns time.Duration // time for the host to come back, e.g. after a refresh

	ctx    context.Context
	cancel context.CancelFunc

	mu       sync.Mutex
	meeting  *meeting
	creating chan struct{} // non-nil while a tunnel is starting; closed when that finishes
	closed   bool
}

func newServer(hostKey string, openTunnel func(context.Context) (*tunnel, error)) *server {
	ctx, cancel := context.WithCancel(context.Background())
	return &server{
		hostKey: hostKey, openTunnel: openTunnel,
		hostArrives: 5 * time.Minute, hostReturns: 30 * time.Second,
		ctx: ctx, cancel: cancel,
	}
}

var errBusy = errors.New("a meeting is already being created")

// create returns the active meeting, or starts one with a new tunnel.
func (s *server) create() (*meeting, error) {
	s.mu.Lock()
	if s.closed || s.creating != nil {
		s.mu.Unlock()
		return nil, errBusy
	}
	if m := s.meeting; m != nil {
		s.mu.Unlock()
		return m, nil
	}
	creating := make(chan struct{})
	s.creating = creating
	s.mu.Unlock()
	defer close(creating)

	t, err := s.openTunnel(s.ctx)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.creating = nil
	if err != nil {
		return nil, err
	}
	if s.closed {
		t.stop()
		return nil, errBusy
	}
	m := &meeting{id: rand.Text(), tunnel: t, people: map[string]*participant{}}
	m.hostTimer = time.AfterFunc(s.hostArrives, func() { s.endIfHostAway(m) })
	s.meeting = m
	go func() {
		<-t.done
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.meeting != m {
			return // stopped on purpose
		}
		log.Print("The tunnel stopped, so nobody new can join. End this meeting and create another.")
		if host := m.host(); host != nil {
			m.post(host, message{Type: "link-lost"})
		}
	}()
	return m, nil
}

func (s *server) find(id string) *meeting {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meeting != nil && s.meeting.id == id {
		return s.meeting
	}
	return nil
}

func (s *server) endIfHostAway(m *meeting) {
	s.mu.Lock()
	away := s.meeting == m && m.host() == nil
	s.mu.Unlock()
	if away {
		s.end(m)
	}
}

// end tells everyone, waits briefly for that to arrive, then closes the tunnel.
func (s *server) end(m *meeting) {
	s.mu.Lock()
	if m == nil || s.meeting != m {
		s.mu.Unlock()
		return
	}
	s.meeting = nil // from here on the ID does not exist
	m.hostTimer.Stop()
	var people []*participant
	for _, p := range m.people {
		people = append(people, p)
		m.post(p, message{Type: "ended"})
		m.remove(p)
	}
	s.mu.Unlock()

	deadline := time.After(3 * time.Second)
wait:
	for _, p := range people {
		select {
		case <-p.done:
		case <-deadline:
			break wait
		}
	}
	m.tunnel.stop()
}

// shutdown ends the meeting and leaves no tunnel behind.
func (s *server) shutdown() {
	s.mu.Lock()
	s.closed = true
	m, creating := s.meeting, s.creating
	s.mu.Unlock()
	s.end(m)
	s.cancel()
	if creating != nil {
		<-creating
	}
}

// post queues a message. Someone too slow to keep up is removed. Needs server.mu.
func (m *meeting) post(p *participant, msg message) {
	if m.people[p.ID] != p {
		return
	}
	select {
	case p.send <- msg:
	default:
		m.remove(p)
	}
}

// remove is safe to call twice. Needs server.mu.
func (m *meeting) remove(p *participant) {
	if m.people[p.ID] == p {
		delete(m.people, p.ID)
		close(p.send)
	}
}

// join admits the host at once and puts guests in the waiting list. It returns
// why someone cannot join, if so.
func (s *server) join(m *meeting, p *participant) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meeting != m {
		return "ended"
	}
	if p.host {
		m.hostTimer.Stop()
		if old := m.host(); old != nil { // the host opened the meeting again
			m.post(old, message{Type: "replaced"})
			s.dropLocked(m, old)
		}
		m.people[p.ID] = p
		m.admit(p)
		return ""
	}
	if m.joinedGuests() >= maxPeople-1 { // one seat always stays free for the host
		return "full"
	}
	waiting := 0
	for _, other := range m.people {
		if !other.joined {
			waiting++
		}
	}
	if waiting >= maxWaiting {
		return "busy"
	}
	m.people[p.ID] = p
	m.post(p, message{Type: "waiting"})
	if host := m.host(); host != nil {
		m.post(host, message{Type: "request", ID: p.ID, Name: p.Name})
	}
	return ""
}

// admit moves someone into the call and introduces everyone. Needs server.mu.
func (m *meeting) admit(p *participant) {
	welcome := message{Type: "welcome", ID: p.ID, Role: "guest"}
	for _, other := range m.people {
		switch {
		case other == p:
		case other.joined:
			welcome.Peers = append(welcome.Peers, other.peer)
			m.post(other, message{Type: "peer-joined", ID: p.ID, Name: p.Name})
		case p.host:
			welcome.Waiting = append(welcome.Waiting, other.peer)
		}
	}
	if p.host {
		welcome.Role, welcome.URL = "host", m.tunnel.url+"/m/"+m.id
	}
	p.joined = true
	m.post(p, welcome)
	if p.host {
		select {
		case <-m.tunnel.done:
			m.post(p, message{Type: "link-lost"})
		default:
		}
	}
}

// decide lets a waiting guest in or turns them away. Only the host may call it.
func (s *server) decide(m *meeting, by *participant, id string, approve bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meeting != m || m.people[by.ID] != by || !by.host {
		return
	}
	p := m.people[id]
	if p == nil || p.joined {
		return
	}
	if !approve {
		s.turnAway(m, p, "declined")
		return
	}
	m.admit(p)
	if m.joinedGuests() < maxPeople-1 {
		return
	}
	for _, other := range m.people { // that was the last seat
		if !other.joined {
			s.turnAway(m, other, "full")
		}
	}
}

func (s *server) turnAway(m *meeting, p *participant, reason string) {
	m.post(p, message{Type: reason})
	s.dropLocked(m, p)
}

// dropLocked removes someone and tells those who knew about them: everyone in the
// call for a participant, only the host for a waiting guest. Needs server.mu.
func (s *server) dropLocked(m *meeting, p *participant) {
	m.remove(p)
	for _, other := range m.people {
		switch {
		case p.joined && other.joined:
			m.post(other, message{Type: "peer-left", ID: p.ID})
		case !p.joined && other.host:
			m.post(other, message{Type: "request-gone", ID: p.ID})
		}
	}
}

func (s *server) leave(m *meeting, p *participant) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meeting != m {
		return
	}
	s.dropLocked(m, p)
	if p.host && m.host() == nil {
		m.hostTimer.Reset(s.hostReturns)
	}
}

// relay passes setup data to one other participant, stamped with the real sender.
func (s *server) relay(m *meeting, from *participant, msg message) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meeting != m || m.people[from.ID] != from || !from.joined {
		return
	}
	if to := m.people[msg.To]; to != nil && to != from && to.joined {
		m.post(to, message{Type: "signal", From: from.ID, Data: msg.Data})
	}
}

func cleanName(name string) string {
	name = strings.TrimSpace(strings.Map(func(r rune) rune {
		if !unicode.IsPrint(r) {
			return -1
		}
		return r
	}, name))
	if r := []rune(name); len(r) > maxNameLength {
		name = strings.TrimSpace(string(r[:maxNameLength]))
	}
	return name
}

func (s *server) serveWS(w http.ResponseWriter, r *http.Request) {
	m := s.find(r.PathValue("id"))
	if m == nil {
		http.NotFound(w, r)
		return
	}
	conn, err := websocket.Accept(w, r, nil) // rejects other origins
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(maxMessageBytes)
	ctx := r.Context()

	var hello message
	joinCtx, cancel := context.WithTimeout(ctx, joinTimeout)
	err = wsjson.Read(joinCtx, conn, &hello)
	cancel()
	if err != nil || hello.Type != "join" {
		return
	}
	refuse := func(reason string) {
		c, cancel := context.WithTimeout(ctx, joinTimeout)
		defer cancel()
		if wsjson.Write(c, conn, message{Type: reason}) == nil {
			conn.Close(websocket.StatusNormalClosure, "")
		}
	}
	p := &participant{
		peer: peer{ID: rand.Text(), Name: cleanName(hello.Name)},
		host: subtle.ConstantTimeCompare([]byte(hello.Key), []byte(s.hostKey)) == 1,
		conn: conn,
		send: make(chan message, 64),
		done: make(chan struct{}),
	}
	if p.Name == "" {
		refuse("name-required")
		return
	}
	if reason := s.join(m, p); reason != "" {
		refuse(reason)
		return
	}
	go p.write(ctx)
	go p.keepAlive(ctx)

	for {
		var msg message
		if err := wsjson.Read(ctx, conn, &msg); err != nil {
			break
		}
		switch msg.Type {
		case "signal":
			s.relay(m, p, msg)
		case "approve", "decline":
			s.decide(m, p, msg.ID, msg.Type == "approve")
		}
	}
	s.leave(m, p)
	<-p.done
}

func (p *participant) write(ctx context.Context) {
	defer close(p.done)
	for msg := range p.send {
		c, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := wsjson.Write(c, p.conn, msg)
		cancel()
		if err != nil {
			p.conn.CloseNow() // the read loop notices and calls leave
			return
		}
	}
	p.conn.Close(websocket.StatusNormalClosure, "")
}

func (p *participant) keepAlive(ctx context.Context) {
	tick := time.NewTicker(pingEvery)
	defer tick.Stop()
	for {
		select {
		case <-p.done:
			return
		case <-tick.C:
			c, cancel := context.WithTimeout(ctx, joinTimeout)
			err := p.conn.Ping(c)
			cancel()
			if err != nil {
				p.conn.CloseNow()
				return
			}
		}
	}
}
