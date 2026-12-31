import { hostKey, hostAction } from "./host-key.js";

const $ = (id) => document.getElementById(id);
const meetingID = location.pathname.split("/").pop();
const joinedKey = `joined:${meetingID}`;
const iceServers = [{ urls: "stun:stun.cloudflare.com:3478" }];

const videoSize = { width: { ideal: 1280 }, height: { ideal: 720 } };
const maxVideoBitrate = 1_000_000; // each person uploads their video up to 3 times

const peers = new Map(); // id -> { pc, tile, channel }
// Kept for this tab, so a refresh never turns a muted microphone or camera back on.
const mine = {
  muted: sessionStorage.getItem("muted") === "1",
  cameraOff: sessionStorage.getItem("cameraOff") === "1",
};
let stream, socket, selfTile, over = false;

// --- Joining ---

async function openCamera() {
  $("retry").hidden = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: videoSize,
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
  stream.getAudioTracks()[0].enabled = !mine.muted;
  if (mine.cameraOff) stopCamera();
  $("preview").srcObject = stream;
  $("join-status").textContent = "";
  $("join-button").disabled = false;
  if (sessionStorage.getItem(joinedKey)) join(); // refreshed during the call
}

function join() {
  const name = $("name").value.trim();
  if (!name) return;
  $("join-button").disabled = true;
  $("name").disabled = true;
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
  $("requests").replaceChildren(); // the host can no longer answer these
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
    case "waiting":
      $("join-status").textContent = "Waiting for the host to let you in.";
      break;
    case "welcome":
      enterCall(msg);
      for (const p of msg.waiting ?? []) addRequest(p);
      for (const p of msg.peers ?? []) await offerTo(p); // the newcomer always calls
      break;
    case "request":
      addRequest(msg);
      break;
    case "request-gone":
      removeRequest(msg.id);
      break;
    case "link-lost":
      $("invite").textContent = "The invite link stopped working. To invite more people, end this meeting and create a new one.";
      break;
    case "peer-joined":
      removeRequest(msg.id);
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
    case "declined":
      sessionStorage.removeItem(joinedKey);
      finish("The host did not let you in", "If you think this is a mistake, contact the host, then open the link again.");
      break;
    case "busy":
      sessionStorage.removeItem(joinedKey);
      finish("Too many people are waiting", "Open the link again in a few minutes.");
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
  selfTile = addTile("You");
  selfTile.tile.classList.add("self");
  selfTile.video.srcObject = stream;
  showMine();
  if (role === "host") {
    $("invite").hidden = false;
    $("link").value = url;
    $("end").hidden = false;
  }
  updateStatus();
}

// --- Direct connections ---

const track = (kind) => stream.getTracks().find((t) => t.kind === kind) ?? null;

function addPeer({ id, name }) {
  const pc = new RTCPeerConnection({ iceServers });
  const tile = addTile(name);
  tile.note.textContent = "Connecting…";
  // Sound has its own element: a video element stays silent until its first frame,
  // which never comes while the other person's camera is off.
  const audio = document.createElement("audio");
  audio.autoplay = true;
  tile.tile.append(audio);
  pc.ontrack = ({ track }) => {
    (track.kind === "audio" ? audio : tile.video).srcObject = new MediaStream([track]);
  };
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) send({ type: "signal", to: id, data: { candidate } });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected") limitVideo(pc);
    tile.note.textContent = {
      connected: "",
      disconnected: "Connection is unstable…",
      failed: "Could not connect directly. One of your networks may block it. Try another network, such as a phone hotspot.",
    }[pc.connectionState] ?? "Connecting…";
  };
  // Mute and camera state travels directly, so it works even if the tunnel drops.
  const channel = pc.createDataChannel("state", { negotiated: true, id: 0 });
  channel.onopen = () => channel.send(JSON.stringify(mine));
  channel.onmessage = ({ data }) => {
    try {
      const state = JSON.parse(data);
      tile.show({ muted: !!state.muted, cameraOff: !!state.cameraOff });
    } catch { /* ignore anything malformed */ }
  };
  peers.set(id, { pc, tile: tile.tile, channel });
  updateStatus();
  return pc;
}

function limitVideo(pc) {
  const sender = pc.getTransceivers().find((t) => t.receiver.track.kind === "video")?.sender;
  const params = sender?.getParameters();
  if (!params?.encodings?.length) return;
  params.encodings[0].maxBitrate = maxVideoBitrate;
  sender.setParameters(params).catch((err) => console.warn("could not limit video", err));
}

async function offerTo(peer) {
  const pc = addPeer(peer);
  // Both kinds are always set up, so a camera turned on later needs no new offer.
  for (const kind of ["audio", "video"]) pc.addTransceiver(track(kind) ?? kind);
  await pc.setLocalDescription();
  send({ type: "signal", to: peer.id, data: { description: pc.localDescription } });
}

async function onSignal(from, { description, candidate }) {
  const pc = peers.get(from)?.pc;
  if (!pc) return;
  if (candidate) return pc.addIceCandidate(candidate);
  await pc.setRemoteDescription(description);
  if (description.type === "offer") {
    for (const t of pc.getTransceivers()) {
      t.direction = "sendrecv";
      await t.sender.replaceTrack(track(t.receiver.track.kind));
    }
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

// --- Microphone and camera ---

function showMine() {
  sessionStorage.setItem("muted", mine.muted ? "1" : "");
  sessionStorage.setItem("cameraOff", mine.cameraOff ? "1" : "");
  $("mic").textContent = mine.muted ? "Unmute" : "Mute";
  $("camera").textContent = mine.cameraOff ? "Turn camera on" : "Turn camera off";
  selfTile.show(mine);
  for (const { channel } of peers.values()) {
    if (channel.readyState === "open") channel.send(JSON.stringify(mine));
  }
}

// Stops the camera itself, so its light goes out.
function stopCamera() {
  for (const t of stream.getVideoTracks()) {
    t.stop();
    stream.removeTrack(t);
  }
}

async function toggleCamera() {
  $("camera").disabled = true;
  try {
    if (mine.cameraOff) {
      const [t] = (await navigator.mediaDevices.getUserMedia({ video: videoSize })).getVideoTracks();
      if (over) return t.stop();
      stream.addTrack(t);
    } else {
      stopCamera();
    }
    mine.cameraOff = !mine.cameraOff;
    showMine();
    $("call-status").textContent = "";
    updateStatus();
    await Promise.all([...peers.values()].map(({ pc }) =>
      pc.getTransceivers().find((t) => t.receiver.track.kind === "video")?.sender.replaceTrack(track("video"))));
  } catch (err) {
    console.error("camera change failed", err);
    $("call-status").textContent = "Your camera could not start. Check that it is allowed and not in use, then try again.";
  } finally {
    $("camera").disabled = false;
  }
}

// --- Join requests (host only) ---

function addRequest({ id, name }) {
  const card = document.createElement("div");
  card.className = "request";
  card.dataset.id = id;
  const text = document.createElement("p");
  text.textContent = `${name} wants to join`;
  const button = (label, type, className) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.className = className;
    b.setAttribute("aria-label", `${label}: ${name}`);
    b.addEventListener("click", () => {
      for (const other of card.querySelectorAll("button")) other.disabled = true;
      send({ type, id });
    });
    return b;
  };
  card.append(text, button("Decline", "decline", "secondary"), button("Let in", "approve", ""));
  $("requests").append(card);
}

function removeRequest(id) {
  [...$("requests").children].find((card) => card.dataset.id === id)?.remove();
}

// --- Screen ---

function addTile(name) {
  const tile = document.createElement("figure");
  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  const avatar = document.createElement("div");
  avatar.className = "avatar";
  avatar.hidden = true;
  avatar.setAttribute("aria-hidden", "true");
  avatar.textContent = name.split(/\s+/).slice(0, 2).map((word) => [...word][0] ?? "").join("").toUpperCase();
  const label = document.createElement("figcaption");
  label.textContent = name;
  const note = document.createElement("p");
  note.className = "note";
  note.setAttribute("role", "status");
  tile.append(video, avatar, label, note);
  $("tiles").append(tile);
  const show = ({ muted, cameraOff }) => {
    label.textContent = muted ? `${name} (muted)` : name;
    avatar.hidden = !cameraOff;
  };
  return { tile, video, note, show };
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
$("mic").addEventListener("click", () => {
  mine.muted = !mine.muted;
  track("audio").enabled = !mine.muted;
  showMine();
});
$("camera").addEventListener("click", toggleCamera);
$("leave").addEventListener("click", () => {
  sessionStorage.removeItem(joinedKey);
  finish("You left the call", hostKey
    ? "The meeting ends in 30 seconds unless you refresh this page and rejoin."
    : "To come back, open the link again. The host will need to let you in.");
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
