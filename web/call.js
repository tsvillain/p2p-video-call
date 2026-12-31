import { hostKey, hostAction } from "./host-key.js";
import { showPeek } from "./peek.js";

const $ = (id) => document.getElementById(id);
const meetingID = location.pathname.split("/").pop();
const joinedKey = `joined:${meetingID}`;
const iceServers = [{ urls: "stun:stun.cloudflare.com:3478" }];

const videoSize = { width: { ideal: 1280 }, height: { ideal: 720 } };
const cameraBitrate = 1_000_000; // each person uploads their video up to 3 times
const screenBitrate = 2_000_000; // small text needs more
const maxChatLength = 2000;
const reconnectFor = 45_000; // shorter than the minute the server allows

const peers = new Map(); // id -> { name, pc, tile, state, chat, sharing }
// Kept for this tab, so a refresh never turns a muted microphone or camera back on.
const mine = {
  muted: sessionStorage.getItem("muted") === "1",
  cameraOff: sessionStorage.getItem("cameraOff") === "1",
  sharing: false,
};
// Devices picked in this tab, by the browser's name for each kind.
const chosen = Object.fromEntries(["videoinput", "audioinput", "audiooutput"]
  .map((kind) => [kind, sessionStorage.getItem(kind) ?? ""]));
let stream, screen, socket, myID, selfTile, unread = 0, over = false, left = false;
// The ticket lets this page back in without asking the host. It is never stored, so a refresh asks again.
let ticket = "", lostAt = 0;

// The icon always comes with a text label, so state never depends on the picture or color.
function setButton(id, icon, label, off = false) {
  $(id).querySelector("use").setAttribute("href", `/icons.svg#${icon}`);
  $(id).querySelector("span").textContent = label;
  $(id).classList.toggle("off", off);
}

// Errors get their own color; the words alone still say what went wrong.
function say(id, text, isError = false) {
  $(id).textContent = text;
  $(id).classList.toggle("error", isError);
}

// --- Joining ---

const exactly = (id) => (id ? { deviceId: { exact: id } } : {});
const wantVideo = (id) => ({ ...videoSize, ...exactly(id) });
const wantAudio = (id) => exactly(id); // the browser turns on echo cancellation by default

// Opens the chosen devices, or the browser's default if one of them is gone or busy.
// An "ideal" device ID is not enough: browsers may prefer another camera's resolution.
async function openChosen({ video, audio }, cameraID = chosen.videoinput) {
  const open = (camera, mic) => navigator.mediaDevices.getUserMedia({
    video: video && wantVideo(camera),
    audio: audio && wantAudio(mic),
  });
  try {
    return await open(cameraID, chosen.audioinput);
  } catch (err) {
    if (err.name === "NotAllowedError" || !(cameraID || chosen.audioinput)) throw err;
    return open("", "");
  }
}

async function openCamera() {
  $("retry").hidden = true;
  try {
    stream = await openChosen({ video: true, audio: true });
  } catch (err) {
    $("preview").hidden = true;
    say("join-status", {
      NotAllowedError: "Camera and microphone are blocked. Allow them in your browser's site settings, then try again.",
      NotFoundError: "No camera or microphone was found. Connect one, then try again.",
      NotReadableError: "Another app is using your camera or microphone. Close it, then try again.",
    }[err.name] ?? "Your camera or microphone could not start. Check them, then try again.", true);
    $("retry").hidden = false;
    return;
  }
  stream.getAudioTracks()[0].enabled = !mine.muted;
  if (mine.cameraOff) stopCamera();
  $("preview").hidden = false;
  $("preview").srcObject = stream;
  $("join-devices").hidden = false;
  mirrorSelf();
  say("join-status", "");
  $("join-button").disabled = false;
  if (sessionStorage.getItem(joinedKey)) join(); // refreshed during the call
}

function join() {
  const name = $("name").value.trim();
  if (!name) return;
  $("join-button").disabled = true;
  $("name").disabled = true;
  say("join-status", "Joining…");
  sessionStorage.setItem("name", name);
  connect();
}

function connect() {
  const name = $("name").value.trim();
  socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws/${meetingID}`);
  socket.onopen = () => send({ type: "join", name, key: hostKey, ticket });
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
  updateTitle();
  if ($("call").hidden) {
    sessionStorage.removeItem(joinedKey);
    finish("Could not join", "The meeting may have ended. Ask the host for a new link.", "blocked", "Try again");
  } else {
    reconnect();
  }
}

// Current connections stay up meanwhile: video may still work without the server.
async function reconnect() {
  lostAt ||= Date.now();
  if (Date.now() - lostAt > reconnectFor) {
    say("call-status", "Lost contact with the host's computer. Refresh the page to rejoin.", true);
    return;
  }
  say("call-status", "Lost contact with the host's computer. Reconnecting…", true);
  await new Promise((done) => setTimeout(done, 1000));
  // A failed WebSocket does not say why, so ask first whether the meeting still exists.
  const page = await fetch(location.pathname, { method: "HEAD", signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (over) return;
  if (page?.status === 404) meetingEnded();
  else if (page?.ok) connect();
  else reconnect();
}

function meetingEnded() {
  sessionStorage.removeItem(joinedKey);
  if (hostKey) {
    hangUp();
    location.replace("/");
  } else {
    finish("The meeting has ended", "The host ended this meeting, and its link no longer works.", "sleeping");
  }
}

// --- Setup messages from the server ---

async function handle(msg) {
  switch (msg.type) {
    case "waiting":
      lostAt = 0;
      say("join-status", "Waiting for the host to let you in.");
      say("call-status", "Waiting for the host to let you back in."); // seen only after a long drop
      break;
    case "welcome":
      lostAt = 0;
      ticket = msg.ticket ?? "";
      if (selfTile) reenterCall(msg);
      else enterCall(msg);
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
      if (!peers.size) updateStatus(); // it suggests copying the link
      break;
    case "peer-joined":
      removeRequest(msg.id);
      addPeer(msg);
      $("announce").textContent = `${msg.name} joined.`;
      break;
    case "peer-left":
      removePeer(msg.id);
      break;
    case "signal":
      await onSignal(msg.from, msg.data);
      break;
    case "name-required":
      sessionStorage.removeItem(joinedKey);
      finish("Name needed", "Enter your name before you join.", "blocked", "Try again");
      break;
    case "declined":
      sessionStorage.removeItem(joinedKey);
      finish("The host did not let you in", "If you think this is a mistake, contact the host, then ask again.", "blocked", "Ask again");
      break;
    case "busy":
      sessionStorage.removeItem(joinedKey);
      finish("Too many people are waiting", "Wait a few minutes, then try again.", "blocked", "Try again");
      break;
    case "full":
      sessionStorage.removeItem(joinedKey);
      finish("This meeting is full", "Ask the host to let you know when someone leaves, then try again.", "blocked", "Try again");
      break;
    case "replaced":
      finish("Open in another tab", "You joined this meeting from another tab. You can close this one.", "sleeping");
      break;
    case "ended":
      meetingEnded();
  }
}

function enterCall({ id, role, url }) {
  myID = id;
  sessionStorage.setItem(joinedKey, "1");
  $("join").hidden = true;
  $("call").hidden = false;
  document.body.classList.add("in-call");
  selfTile = addTile("You", $("name").value.trim());
  selfTile.tile.classList.add("self");
  selfTile.video.srcObject = stream;
  showMine();
  if (role === "host") {
    $("invite").hidden = false;
    $("link").value = url;
    $("end").hidden = false;
  }
  updateStatus();
  $("call-title").focus(); // the join form is gone, so give the keyboard a new starting point
}

// The others already dropped this page's old connections, so all of them start afresh.
function reenterCall({ id }) {
  myID = id;
  for (const old of [...peers.keys()]) removePeer(old);
  updateStatus();
  $("announce").textContent = "Reconnected.";
}

// --- Direct connections ---

const track = (kind) => stream.getTracks().find((t) => t.kind === kind) ?? null;
// A shared screen takes the camera's place in the call.
const outgoing = (kind) => (kind === "video" && screen) || track(kind);
const videoSender = (pc) => pc.getTransceivers().find((t) => t.receiver.track.kind === "video")?.sender;

function addPeer({ id, name }) {
  const pc = new RTCPeerConnection({ iceServers });
  const tile = addTile(name);
  tile.note.textContent = "Connecting…";
  // Sound has its own element: a video element stays silent until its first frame,
  // which never comes while the other person's camera is off.
  const audio = document.createElement("audio");
  audio.autoplay = true;
  if (chosen.audiooutput) setSpeaker(audio).catch((err) => console.warn("could not use the chosen speaker", err));
  tile.tile.append(audio);
  pc.ontrack = ({ track }) => {
    (track.kind === "audio" ? audio : tile.video).srcObject = new MediaStream([track]);
  };
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) send({ type: "signal", to: id, data: { candidate } });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected") {
      peer.worked = true;
      limitVideo(pc);
    }
    // The route broke, for example after a network change. One side looks for a new one.
    if (pc.connectionState === "failed" && peer.worked) {
      tile.note.textContent = "Connection lost. Reconnecting…";
      if (peer.offered) {
        pc.restartIce();
        sendOffer(id, pc).catch((err) => console.warn("could not reconnect", err));
      }
      return;
    }
    tile.note.textContent = {
      connected: "",
      disconnected: "Connection is unstable…",
      failed: "Could not connect directly. One of your networks may block it. Try another network, such as a phone hotspot.",
    }[pc.connectionState] ?? "Connecting…";
  };
  // State and chat travel directly, so they skip the server and survive a lost tunnel.
  const state = pc.createDataChannel("state", { negotiated: true, id: 0 });
  const chat = pc.createDataChannel("chat", { negotiated: true, id: 1 });
  const peer = { name, pc, tile: tile.tile, state, chat, sharing: false, offered: false, worked: false };
  state.onopen = () => state.send(JSON.stringify(mine));
  state.onmessage = ({ data }) => {
    let got;
    try { got = JSON.parse(data) ?? {}; } catch { return; }
    peer.sharing = !!got.sharing;
    tile.show({ muted: !!got.muted, cameraOff: !!got.cameraOff, sharing: peer.sharing });
    // Two people started at the same moment: everyone agrees that the lower ID wins.
    if (peer.sharing && mine.sharing && id < myID) stopSharing();
    updateShareButton();
  };
  chat.onmessage = ({ data }) => {
    if (typeof data === "string") addChat(name, data.slice(0, maxChatLength));
  };
  peers.set(id, peer);
  updateStatus();
  return pc;
}

function limitVideo(pc) {
  const sender = videoSender(pc);
  const params = sender?.getParameters();
  if (!params?.encodings?.length) return;
  params.encodings[0].maxBitrate = screen ? screenBitrate : cameraBitrate;
  sender.setParameters(params).catch((err) => console.warn("could not limit video", err));
}

async function sendVideo() {
  await Promise.all([...peers.values()].map(async ({ pc }) => {
    await videoSender(pc)?.replaceTrack(outgoing("video"));
    limitVideo(pc);
  }));
}

async function offerTo(peer) {
  const pc = addPeer(peer);
  peers.get(peer.id).offered = true;
  // Both kinds are always set up, so a camera turned on later needs no new offer.
  for (const kind of ["audio", "video"]) pc.addTransceiver(outgoing(kind) ?? kind);
  await sendOffer(peer.id, pc);
}

async function sendOffer(id, pc) {
  await pc.setLocalDescription();
  send({ type: "signal", to: id, data: { description: pc.localDescription } });
}

async function onSignal(from, { description, candidate }) {
  const pc = peers.get(from)?.pc;
  if (!pc) return;
  if (candidate) return pc.addIceCandidate(candidate);
  await pc.setRemoteDescription(description);
  if (description.type === "offer") {
    for (const t of pc.getTransceivers()) {
      t.direction = "sendrecv";
      await t.sender.replaceTrack(outgoing(t.receiver.track.kind));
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
  if (!over) $("announce").textContent = `${peer.name} left.`;
  peers.delete(id);
  updateStatus();
  updateShareButton();
}

// --- Microphone and camera ---

function showMine() {
  sessionStorage.setItem("muted", mine.muted ? "1" : "");
  sessionStorage.setItem("cameraOff", mine.cameraOff ? "1" : "");
  setButton("mic", mine.muted ? "mic-off" : "mic", mine.muted ? "Unmute" : "Mute", mine.muted);
  setButton("camera", mine.cameraOff ? "camera-off" : "camera", mine.cameraOff ? "Start video" : "Stop video", mine.cameraOff);
  selfTile.show(mine);
  for (const { state } of peers.values()) {
    if (state.readyState === "open") state.send(JSON.stringify(mine));
  }
}

// Stops the camera itself, so its light goes out.
function stopCamera() {
  for (const t of stream.getVideoTracks()) {
    t.stop();
    stream.removeTrack(t);
  }
}

// Rear phone cameras must not be mirrored, or text in view reads backwards.
function mirrorSelf() {
  document.body.classList.toggle("rear-camera", track("video")?.getSettings().facingMode === "environment");
}

// Camera changes run one after another, so two can never overlap.
let deviceWork = Promise.resolve();
const oneAtATime = (work) => () => (deviceWork = deviceWork.then(work));

async function toggleCamera() {
  $("camera").disabled = true;
  try {
    if (mine.cameraOff) {
      const [t] = (await openChosen({ video: true, audio: false })).getVideoTracks();
      if (over) return t.stop();
      stream.addTrack(t);
      mirrorSelf();
    } else {
      stopCamera();
    }
    mine.cameraOff = !mine.cameraOff;
    showMine();
    updateStatus();
    await sendVideo();
  } catch (err) {
    console.error("camera change failed", err);
    say("call-status", "Your camera could not start. Check that it is allowed and not in use, then try again.", true);
  } finally {
    $("camera").disabled = false;
  }
}

// --- Choosing devices ---

const setSpeaker = (audio) => audio.setSinkId(chosen.audiooutput);
const canSetSpeaker = "setSinkId" in HTMLMediaElement.prototype;

async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const inUse = {
    videoinput: track("video")?.getSettings().deviceId,
    audioinput: track("audio")?.getSettings().deviceId,
  };
  for (const [kind, word] of [["videoinput", "Camera"], ["audioinput", "Microphone"], ["audiooutput", "Speaker"]]) {
    const found = devices.filter((d) => d.kind === kind && d.deviceId);
    const select = $(kind);
    select.replaceChildren(...found.map((d, i) => new Option(d.label || `${word} ${i + 1}`, d.deviceId)));
    const current = inUse[kind] || chosen[kind];
    if (found.some((d) => d.deviceId === current)) select.value = current;
    select.disabled = found.length === 0;
  }
  // Some browsers leave speaker choice to the system.
  $("speaker-row").hidden = !canSetSpeaker || !$("audiooutput").options.length;
}

async function openDevices() {
  say("device-status", "");
  await listDevices();
  $("devices").showModal();
}

async function useCamera(id) {
  if (mine.cameraOff) return; // used the next time the camera is turned on
  // Close the old one first: many phones cannot open two cameras at once.
  const before = track("video")?.getSettings().deviceId;
  stopCamera();
  let failure, video;
  try {
    video = await navigator.mediaDevices.getUserMedia({ video: wantVideo(id) });
  } catch (err) {
    failure = err;
    video = await openChosen({ video: true, audio: false }, before).catch(() => null);
  }
  const t = video?.getVideoTracks()[0];
  if (over) return t?.stop();
  if (t) stream.addTrack(t);
  else mine.cameraOff = true; // neither works, so show initials rather than a frozen picture
  mirrorSelf();
  if (selfTile) showMine();
  await sendVideo();
  if (failure) throw failure;
}

async function useMicrophone(id) {
  const [t] = (await navigator.mediaDevices.getUserMedia({ audio: wantAudio(id) })).getAudioTracks();
  if (over) return t.stop();
  t.enabled = !mine.muted;
  const old = track("audio");
  stream.addTrack(t);
  stream.removeTrack(old);
  await Promise.all([...peers.values()].map(({ pc }) =>
    pc.getTransceivers().find((x) => x.receiver.track.kind === "audio")?.sender.replaceTrack(t)));
  old.stop();
}

async function useSpeaker(id) {
  const before = chosen.audiooutput;
  chosen.audiooutput = id;
  try {
    await Promise.all([...document.querySelectorAll("#tiles audio")].map(setSpeaker));
  } catch (err) {
    chosen.audiooutput = before;
    await Promise.allSettled([...document.querySelectorAll("#tiles audio")].map(setSpeaker));
    throw err;
  }
}

async function changeDevice(kind) {
  const id = $(kind).value;
  const selects = document.querySelectorAll("#devices select");
  for (const s of selects) s.disabled = true;
  say("device-status", "Switching…");
  try {
    await { videoinput: useCamera, audioinput: useMicrophone, audiooutput: useSpeaker }[kind](id);
    chosen[kind] = id;
    sessionStorage.setItem(kind, id);
    $("device-status").textContent = kind === "videoinput" && mine.cameraOff
      ? "This camera is used when you start your video." : "Switched.";
  } catch (err) {
    console.warn("could not switch device", err);
    say("device-status", "That device could not start. Check that it is connected and not in use by another app.", true);
  } finally {
    if (!over) await listDevices();
    $(kind).focus();
  }
}

// --- Screen sharing ---

function updateShareButton() {
  setButton("share", mine.sharing ? "share-stop" : "share", mine.sharing ? "Stop sharing" : "Share screen", mine.sharing);
  $("share").disabled = !mine.sharing && [...peers.values()].some((p) => p.sharing);
}

async function startSharing() {
  $("share").disabled = true;
  try {
    const [t] = (await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { max: 15 } } })).getVideoTracks();
    if (over || [...peers.values()].some((p) => p.sharing)) { // changed while the picker was open
      t.stop();
      return;
    }
    t.contentHint = "detail"; // keep text sharp rather than motion smooth
    t.onended = stopSharing; // the browser's own "Stop sharing" button
    screen = t;
    mine.sharing = true;
    selfTile.video.srcObject = new MediaStream([t]);
    showMine();
    updateStatus();
    await sendVideo();
  } catch (err) {
    console.warn("screen sharing did not start", err);
    if (mine.sharing) stopSharing();
    say("call-status", "Screen sharing did not start. If you did not cancel it, allow screen recording for your browser in your computer's settings.", true);
  } finally {
    updateShareButton();
  }
}

function stopSharing() {
  if (!screen) return;
  screen.onended = null;
  screen.stop();
  screen = undefined;
  mine.sharing = false;
  selfTile.video.srcObject = stream;
  showMine();
  updateShareButton();
  sendVideo().catch((err) => console.error("could not return to the camera", err));
}

// --- Chat ---

function addChat(name, text) {
  const entry = document.createElement("div");
  if (name) {
    const who = document.createElement("strong");
    who.textContent = name;
    entry.append(who);
  } else {
    entry.className = "chat-note";
  }
  const body = document.createElement("p");
  body.textContent = text;
  entry.append(body);
  const log = $("chat-log");
  log.append(entry);
  if (log.children.length > 500) log.firstElementChild.remove();
  log.scrollTop = log.scrollHeight;
  if ($("chat").hidden && name) unread++;
  updateChatButton();
}

function updateChatButton() {
  $("chat-toggle").querySelector(".badge")?.remove();
  if (unread) {
    const badge = document.createElement("span");
    badge.className = "badge";
    const hint = document.createElement("span");
    hint.className = "visually-hidden";
    hint.textContent = " new";
    badge.append(unread > 99 ? "99+" : String(unread), hint);
    $("chat-toggle").append(badge);
  }
  $("chat-toggle").setAttribute("aria-expanded", String(!$("chat").hidden));
}

function toggleChat() {
  const open = $("chat").hidden;
  $("chat").hidden = !open;
  document.body.classList.toggle("chat-open", open);
  if (open) unread = 0;
  updateChatButton();
  (open ? $("chat-text") : $("chat-toggle")).focus();
}

function sendChat(text) {
  const missed = [];
  for (const { name, chat } of peers.values()) {
    try {
      chat.send(text); // throws unless the channel is open
    } catch {
      missed.push(name);
    }
  }
  addChat("You", text);
  if (!peers.size) addChat("", "Nobody else is here, so nobody received this.");
  else if (missed.length) addChat("", `Not delivered to ${missed.join(", ")}.`);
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
  updateTitle();
}

// Visible from another tab, where the host cannot see the request itself.
function updateTitle() {
  const first = $("requests").querySelector("p")?.textContent;
  document.title = `${first ?? "Call"} | HostCall`;
}

function removeRequest(id) {
  const card = [...$("requests").children].find((c) => c.dataset.id === id);
  if (!card) return;
  const hadFocus = card.contains(document.activeElement);
  card.remove();
  if (hadFocus) ($("requests").querySelector("button") ?? $("mic")).focus();
  updateTitle();
}

// --- Screen ---

function addTile(name, fullName = name) {
  const tile = document.createElement("figure");
  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  const avatar = document.createElement("div");
  avatar.className = "avatar";
  avatar.hidden = true;
  avatar.setAttribute("aria-hidden", "true");
  avatar.textContent = fullName.split(/\s+/).slice(0, 2).map((word) => [...word][0] ?? "").join("").toUpperCase();
  const label = document.createElement("figcaption");
  label.textContent = name;
  const note = document.createElement("p");
  note.className = "note";
  note.setAttribute("role", "status");
  tile.append(video, avatar, label, note);
  $("tiles").append(tile);
  const show = ({ muted, cameraOff, sharing }) => {
    const notes = [sharing && "sharing screen", muted && "muted"].filter(Boolean).join(", ");
    label.textContent = notes ? `${name} (${notes})` : name;
    avatar.hidden = !cameraOff || sharing;
    tile.classList.toggle("sharing", sharing);
  };
  return { tile, video, note, show };
}

function updateStatus() {
  const canInvite = !$("invite").hidden && $("link"); // the link is removed if it stops working
  say("call-status", peers.size ? "" : canInvite
    ? "Nobody else is here yet. Copy the link and send it to your guests."
    : "Nobody else is here yet.");
}

function hangUp() {
  over = true;
  socket?.close();
  for (const id of [...peers.keys()]) removePeer(id);
  stream?.getTracks().forEach((track) => track.stop());
  screen?.stop();
}

function finish(title, text, mood, again = "") {
  hangUp();
  $("devices").close();
  $("join").hidden = $("call").hidden = true;
  document.body.classList.remove("in-call", "chat-open");
  document.title = `${title} | HostCall`;
  $("over-title").textContent = title;
  $("over-text").textContent = text;
  $("again").textContent = again;
  $("again").hidden = !again;
  $("over").hidden = false;
  showPeek($("peek"), mood);
  $("over-title").focus();
}

$("join-form").addEventListener("submit", (e) => { e.preventDefault(); join(); });
$("again").addEventListener("click", () => {
  if (left) sessionStorage.setItem(joinedKey, "1"); // straight back in; the host has only 30 seconds
  location.reload();
});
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
$("camera").addEventListener("click", oneAtATime(toggleCamera));
$("join-devices").addEventListener("click", openDevices);
$("call-devices").addEventListener("click", openDevices);
for (const kind of Object.keys(chosen)) $(kind).addEventListener("change", oneAtATime(() => changeDevice(kind)));
navigator.mediaDevices?.addEventListener("devicechange", oneAtATime(async () => {
  if ($("devices").open) await listDevices(); // something was plugged in or removed
}));
$("share").hidden = !navigator.mediaDevices?.getDisplayMedia; // phones cannot share
$("share").addEventListener("click", () => (mine.sharing ? stopSharing() : startSharing()));
$("chat-toggle").addEventListener("click", toggleChat);
$("chat-close").addEventListener("click", toggleChat);
$("chat").addEventListener("keydown", (e) => { if (e.key === "Escape") toggleChat(); });
$("chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("chat-text").value.trim();
  if (!text) return;
  sendChat(text);
  $("chat-text").value = "";
});
$("leave").addEventListener("click", () => {
  sessionStorage.removeItem(joinedKey);
  left = true;
  finish("You left the call", hostKey
    ? "The meeting ends in 30 seconds unless you rejoin."
    : "If you rejoin, the host will need to let you in again.", "idle", "Rejoin");
});
$("end").addEventListener("click", () => $("confirm-end").showModal());
$("confirm-end").addEventListener("close", async () => {
  if ($("confirm-end").returnValue !== "end") return;
  $("confirm-end").returnValue = "";
  $("end").disabled = true;
  say("call-status", "Ending the meeting…");
  try {
    const res = await hostAction("end"); // the server then sends "ended"
    if (!res.ok) throw new Error();
  } catch {
    if (over) return;
    say("call-status", "Could not end the meeting. Try again, or stop HostCall with Ctrl+C.", true);
    $("end").disabled = false;
  }
});

$("name").value = sessionStorage.getItem("name") ?? "";
openCamera();
