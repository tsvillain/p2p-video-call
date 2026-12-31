package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"net/http"
	"strings"
	"time"
	"unicode"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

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
	if reason := s.join(m, p, hello.Ticket); reason != "" {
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
