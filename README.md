<p align="center"><img src="web/logo.svg" width="112" alt=""></p>

<h1 align="center">HostCall</h1>

<p align="center">Private video calls for up to 4 people, hosted from your own computer.<br>No accounts, no media server, and a link that dies with the meeting.</p>

![A HostCall meeting with four people, their cameras off, and the chat open](assets/call.png)

## Install

**Mac**

```sh
brew install tsvillain/tap/hostcall
```

**Linux**

```sh
curl -fsSL https://hostcall.tsvillain.com/install.sh | sh
```

**Windows 10 or later**, in PowerShell

```powershell
irm https://hostcall.tsvillain.com/install.ps1 | iex
```

Then run `hostcall`. Your browser opens, you click **Create meeting**, and you get a link to share. Guests need only a browser.

<details>
<summary>Run it from source</summary>

You need [Go](https://go.dev/dl/) 1.27 or later and [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/).

```sh
git clone https://github.com/tsvillain/p2p-video-call
cd p2p-video-call
go run .
```

</details>

## What it does

- Video and audio for up to 4 people, with a choice of camera, microphone and speaker
- Screen sharing and chat
- You approve each guest, so the link alone lets nobody in
- A guest who briefly loses their connection comes back without asking you again
- Ending the meeting disconnects everyone and closes the link
- Works by keyboard and is built with screen readers in mind

## How it works

```
 Guest's browser  <------ video, audio, screen, chat ------>  Your browser
        |                                                          |
        |  page and connection setup                               |
        v                                                          v
 Cloudflare link  ------------------------------------>  HostCall on your computer
```

1. HostCall runs a small Go server on your computer and opens a temporary [Cloudflare tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/) to it.
2. The server delivers the page, holds guests until you approve them, and helps the browsers find each other.
3. From then on, the browsers talk directly over WebRTC. Video, audio, screens and chat never pass through the server.

The server is Go with one dependency, for WebSockets. The browser side is plain HTML, CSS and JavaScript with no framework, build step or video SDK.

## Privacy, honestly

**What holds:**

- Video, audio, screens and chat travel directly between participants, encrypted by WebRTC.
- HostCall has no accounts, analytics or database, and saves nothing about a call.
- The page loads nothing from third parties, and the browser is told to enforce that.

**What to know:**

- Participants can see each other's IP addresses. Direct connections need them.
- Cloudflare carries the page and the connection setup and could read both. Its STUN server also sees participants' IP addresses.
- There is no independent check of who is on the other end, so this is not verified end-to-end encryption.

## Limits

- **4 people.** Everyone sends video to everyone else, about 1 Mbps for each person they send to. Larger calls would need a media server.
- **Some networks block direct connections.** HostCall says so when it happens. There is no relay to fall back on.
- **Your computer must stay on.** If you close the call page, the meeting ends after 30 seconds.
- **Cloudflare's free links have no uptime guarantee,** and creating many in a short time gets you blocked for a while.

## Development

```sh
go test -race ./...
./release.sh 1.0.0   # builds archives, installers and the Homebrew formula into dist/
```

## Report a bug

[Open a bug report](https://github.com/tsvillain/p2p-video-call/issues/new?template=bug.yml) on GitHub. Reports are public, so leave out meeting links and names.

## License

[MIT](LICENSE). Third-party work is listed in [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES). Peek, the visitor in the logo, moves thanks to [Animated Agents](https://github.com/latecheckout/lca-animated-agents) by Late Checkout.
