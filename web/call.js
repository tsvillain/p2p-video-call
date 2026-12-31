import { hostKey, hostAction } from "./host-key.js";

const $ = (id) => document.getElementById(id);
const meetingID = location.pathname.split("/").pop();
const joinedKey = `joined:${meetingID}`;
const iceServers = [{ urls: "stun:stun.cloudflare.com:3478" }];

const peers = new Map(); // id -> { pc, tile, note }
let stream, socket, over = false;

// --- Joining ---

async function openCamera() {
  $("retry").hidden = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: true, // the browser turns on echo cancellation by default
    });
  } catch (err) {
    $("join-status").textContent = {
      NotAllowedError: "Camera and microphone are blocked. Allow them in your browser's site settings, then try again.",
      NotFoundError: "No camera or microphone was found. Connect one, then try again.",
      NotReadableError: "Another app is using your camera or microphone. Close it, then try again.",
    }[err.name] ?? "Your camera or microphone could not start. Check them, then try again.";
    $("retry").hidden = false;
    return;
  }
  $("preview").srcObject = stream;
  $("join-status").textContent = "";
  $("join-button").disabled = false;
  if (sessionStorage.getItem(joinedKey)) join(); // refreshed during the call
}

function join() {
  const name = $("name").value.trim();
  if (!name) return;
  $("join-button").disabled = true;
  $("join-status").textContent = "Joining…";
  sessionStorage.setItem("name", name);

  socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws/${meetingID}`);
  socket.onopen = () => send({ type: "join", name, key: hostKey });
  // One message at a time: a candidate must not overtake its offer.
  let queue = Promise.resolve();
  socket.onmessage = ({ data }) => {
    queue = queue.then(() => handle(JSON.parse(data))).catch((err) => console.error("setup failed", err));
  };
  socket.onclose = () => { queue = queue.then(connectionLost); };
}

const send = (msg) => {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
};

function connectionLost() {
  if (over) return;
  if ($("call").hidden) {
    sessionStorage.removeItem(joinedKey);
    finish("Could not join", "The meeting may have ended. Ask the host for a new link.");
  } else {
    $("call-status").textContent = "Lost contact with the host's computer. Refresh the page to rejoin.";
  }
}

// --- Setup messages from the server ---

async function handle(msg) {
  switch (msg.type) {
    case "welcome":
      enterCall(msg);
      for (const p of msg.peers ?? []) await offerTo(p); // the newcomer always calls
      break;
    case "peer-joined":
      addPeer(msg);
      break;
    case "peer-left":
      removePeer(msg.id);
      break;
    case "signal":
      await onSignal(msg.from, msg.data);
      break;
    case "name-required":
      sessionStorage.removeItem(joinedKey);
      finish("Name needed", "Refresh the page and enter your name.");
      break;
    case "full":
      sessionStorage.removeItem(joinedKey);
      finish("This meeting is full", "Ask the host to let you know when someone leaves, then open the link again.");
      break;
    case "replaced":
      finish("Open in another tab", "You joined this meeting from another tab. You can close this one.");
      break;
    case "ended":
      sessionStorage.removeItem(joinedKey);
      if (hostKey) {
        hangUp();
        location.replace("/");
      } else {
        finish("The meeting has ended", "The host ended this meeting, and its link no longer works.");
      }
  }
}

function enterCall({ role, url }) {
  sessionStorage.setItem(joinedKey, "1");
  $("join").hidden = true;
  $("call").hidden = false;
  document.body.classList.add("in-call");
  const { tile, video } = addTile("You");
  tile.classList.add("self");
  video.muted = true;
  video.srcObject = stream;
  if (role === "host") {
    $("invite").hidden = false;
    $("link").value = url;
    $("end").hidden = false;
  }
  updateStatus();
}

// --- Direct connections ---

function addPeer({ id, name }) {
  const pc = new RTCPeerConnection({ iceServers });
  const { tile, video, note } = addTile(name);
  note.textContent = "Connecting…";
  for (const track of stream.getTracks()) pc.addTrack(track, stream);
  pc.ontrack = ({ streams }) => { video.srcObject = streams[0]; };
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) send({ type: "signal", to: id, data: { candidate } });
  };
  pc.onconnectionstatechange = () => {
    note.textContent = {
      connected: "",
      disconnected: "Connection is unstable…",
      failed: "Could not connect directly. One of your networks may block it. Try another network, such as a phone hotspot.",
    }[pc.connectionState] ?? "Connecting…";
  };
  peers.set(id, { pc, tile });
  updateStatus();
  return pc;
}

async function offerTo(peer) {
  const pc = addPeer(peer);
  await pc.setLocalDescription();
  send({ type: "signal", to: peer.id, data: { description: pc.localDescription } });
}

async function onSignal(from, { description, candidate }) {
  const pc = peers.get(from)?.pc;
  if (!pc) return;
  if (candidate) return pc.addIceCandidate(candidate);
  await pc.setRemoteDescription(description);
  if (description.type === "offer") {
    await pc.setLocalDescription();
    send({ type: "signal", to: from, data: { description: pc.localDescription } });
  }
}

function removePeer(id) {
  const peer = peers.get(id);
  if (!peer) return;
  peer.pc.close();
  peer.tile.remove();
  peers.delete(id);
  updateStatus();
}

// --- Screen ---

function addTile(name) {
  const tile = document.createElement("figure");
  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  const label = document.createElement("figcaption");
  label.textContent = name;
  const note = document.createElement("p");
  note.className = "note";
  note.setAttribute("role", "status");
  tile.append(video, label, note);
  $("tiles").append(tile);
  return { tile, video, note };
}

function updateStatus() {
  $("call-status").textContent = peers.size ? "" : "Nobody else is here yet.";
}

function hangUp() {
  over = true;
  socket?.close();
  for (const id of [...peers.keys()]) removePeer(id);
  stream?.getTracks().forEach((track) => track.stop());
}

function finish(title, text) {
  hangUp();
  $("join").hidden = $("call").hidden = true;
  document.body.classList.remove("in-call");
  $("over-title").textContent = title;
  $("over-text").textContent = text;
  $("over").hidden = false;
  $("over-title").focus();
}

$("join-form").addEventListener("submit", (e) => { e.preventDefault(); join(); });
$("retry").addEventListener("click", openCamera);
$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("link").value);
    $("copy").textContent = "Copied";
    setTimeout(() => { $("copy").textContent = "Copy link"; }, 2000);
  } catch {
    $("link").select(); // ready for a manual copy
  }
});
$("leave").addEventListener("click", () => {
  sessionStorage.removeItem(joinedKey);
  finish("You left the call", hostKey
    ? "The meeting ends in 30 seconds unless you refresh this page and rejoin."
    : "Open the link again to rejoin while the meeting is running.");
});
$("end").addEventListener("click", () => $("confirm-end").showModal());
$("confirm-end").addEventListener("close", async () => {
  if ($("confirm-end").returnValue !== "end") return;
  $("confirm-end").returnValue = "";
  $("end").disabled = true;
  $("call-status").textContent = "Ending the meeting…";
  try {
    const res = await hostAction("end"); // the server then sends "ended"
    if (!res.ok) throw new Error();
  } catch {
    if (over) return;
    $("call-status").textContent = "Could not end the meeting. Try again, or stop p2pcall with Ctrl+C.";
    $("end").disabled = false;
  }
});

$("name").value = sessionStorage.getItem("name") ?? "";
openCamera();
