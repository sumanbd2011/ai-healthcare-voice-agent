// Dev chat client: plain browser JavaScript, no framework, no build step.
// DEVELOPMENT ONLY. All text is rendered with textContent (never innerHTML), so a message
// can't inject HTML or script into the page.

const API = "/api/v1";
const $ = (id) => document.getElementById(id);

const state = {
  user: null, // { id, roles }
  ws: null,
  rooms: new Map(), // roomId → room DTO
  activeRoomId: null,
  joined: new Set(), // rooms to (re)join on every connect
  messages: new Map(), // roomId → Map(sequence → message)
  lastSequence: new Map(), // roomId → newest sequence we hold (resume point)
  outbox: new Map(), // clientMessageId → { roomId, text }: sent but not acknowledged yet
  online: new Map(), // userId → boolean
  typingTimers: new Map(), // userId → timeout
  lastTypingSentAt: 0,
  requestCounter: 0,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(direction, data) {
  const li = document.createElement("li");
  li.className = direction;
  const text = typeof data === "string" ? data : JSON.stringify(data);
  li.textContent = `${new Date().toLocaleTimeString()} ${direction === "out" ? "→" : direction === "in" ? "←" : "!"} ${text.slice(0, 400)}`;
  $("log").prepend(li);
}

function selectedUser() {
  const [id, roles] = $("user-preset").value.split("|");
  return { id, roles };
}

/** REST call with the mock-auth headers. Throws with the API's error message. */
async function api(method, path, body) {
  const headers = { "X-Dev-User-Id": state.user.id, "X-Dev-User-Roles": state.user.roles };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json();
  if (!json.success) throw new Error(`${res.status} ${json.error?.code}: ${json.message}`);
  return json;
}

function nextId() {
  state.requestCounter += 1;
  return `req-${state.requestCounter}`;
}

function wsSend(message) {
  if (state.ws?.readyState !== WebSocket.OPEN) return false;
  state.ws.send(JSON.stringify(message));
  log("out", message);
  return true;
}

function setConnected(connected, label) {
  const status = $("status");
  status.textContent = label;
  status.className = `status ${connected ? "online" : "offline"}`;
  $("connect-btn").disabled = connected;
  $("disconnect-btn").disabled = !connected;
  for (const button of document.querySelectorAll("#session-panel form button, #refresh-rooms-btn")) button.disabled = !state.user;
  $("message-text").disabled = !state.activeRoomId;
  $("send-form").querySelector("button").disabled = !state.activeRoomId;
}

// ---------------------------------------------------------------------------
// Connection: ticket → WebSocket → re-join rooms (resume) → resend the outbox
// ---------------------------------------------------------------------------

async function connect() {
  const user = selectedUser();
  if (state.user && state.user.id !== user.id) resetSession();
  state.user = user;

  setConnected(false, "getting a ticket...");
  try {
    // 1. Authenticated HTTP request → one-time ticket (browsers can't set WebSocket headers).
    const { data } = await api("POST", "/realtime/tickets");
    log("sys", `ticket issued for ${user.id} (hidden), valid ${data.expiresInMs} ms, single use`);

    // 2. Open the socket with the ticket. It is consumed by this upgrade.
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${scheme}://${location.host}${data.websocketPath}`);
    state.ws = ws;
    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", (event) => onMessage(JSON.parse(event.data)));
    ws.addEventListener("close", (event) => {
      if (state.ws !== ws) return;
      log("err", `socket closed (code ${event.code}${event.reason ? `: ${event.reason}` : ""})`);
      setConnected(false, `disconnected (${event.code})`);
    });
  } catch (error) {
    log("err", error.message);
    setConnected(false, "disconnected");
  }
}

async function onOpen() {
  setConnected(true, `connected as ${state.user.id}`);
  await refreshRooms();
  // Resume: re-join every room with the last sequence we hold; the server replays what we missed.
  for (const roomId of state.joined) joinRoom(roomId);
  // Retry unacknowledged sends with the SAME clientMessageId: the server never duplicates them.
  for (const [clientMessageId, { roomId, text }] of state.outbox) {
    wsSend({ type: "chat.send", id: nextId(), payload: { roomId, clientMessageId, text } });
  }
}

function simulateDisconnect() {
  // Like a dropped network: the client keeps its state and resumes on the next connect.
  state.ws?.close(4000, "simulated disconnect");
}

function resetSession() {
  state.ws?.close(1000, "switching user");
  state.ws = null;
  state.rooms.clear();
  state.joined.clear();
  state.messages.clear();
  state.lastSequence.clear();
  state.outbox.clear();
  state.online.clear();
  state.activeRoomId = null;
  renderRooms();
  renderChat();
}

// ---------------------------------------------------------------------------
// Incoming messages
// ---------------------------------------------------------------------------

function onMessage(message) {
  log("in", message);
  switch (message.type) {
    case "welcome":
      break;
    case "chat.joined": {
      const { roomId, members, resume } = message.payload;
      for (const member of members) state.online.set(member.userId, member.online);
      if (resume?.status === "too_many") void fillGap(roomId); // too much to replay: page REST history
      renderChat();
      break;
    }
    case "chat.message":
      addMessage(message.payload);
      break;
    case "chat.ack": {
      state.outbox.delete(message.payload.clientMessageId);
      renderChat();
      break;
    }
    case "chat.typing":
      showTyping(message.payload);
      break;
    case "presence.update":
      state.online.set(message.payload.userId, message.payload.status === "online");
      renderChat();
      break;
    case "error":
      log("err", `${message.payload.code}: ${message.payload.message}`);
      break;
    default:
      break;
  }
}

function roomMessages(roomId) {
  let messages = state.messages.get(roomId);
  if (!messages) {
    messages = new Map();
    state.messages.set(roomId, messages);
  }
  return messages;
}

function storeMessage(message) {
  roomMessages(message.roomId).set(message.sequence, message);
  state.lastSequence.set(message.roomId, Math.max(state.lastSequence.get(message.roomId) ?? 0, message.sequence));
}

function addMessage(message) {
  const last = state.lastSequence.get(message.roomId) ?? 0;
  const gap = !message.replay && message.sequence > last + 1;
  storeMessage(message); // keyed by sequence: duplicates (live + replay) collapse
  if (gap) void fillGap(message.roomId, last); // a live message was dropped: fetch what's missing
  renderChat();
}

/** REST history, oldest first, from `afterSequence` until there is no more. */
async function fillGap(roomId, afterSequence = state.lastSequence.get(roomId) ?? 0) {
  let cursor = afterSequence;
  for (;;) {
    const { data } = await api("GET", `/chat/rooms/${roomId}/messages?afterSequence=${cursor}&limit=100`);
    data.items.forEach(storeMessage);
    if (!data.hasMore) break;
    cursor = data.nextCursor.afterSequence;
  }
  renderChat();
}

function showTyping({ roomId, userId }) {
  if (roomId !== state.activeRoomId) return;
  clearTimeout(state.typingTimers.get(userId));
  state.typingTimers.set(userId, setTimeout(() => {
    state.typingTimers.delete(userId);
    renderTyping();
  }, 3000));
  renderTyping();
}

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------

async function refreshRooms() {
  try {
    const { data } = await api("GET", "/chat/rooms?pageSize=100");
    state.rooms.clear();
    for (const room of data) state.rooms.set(room.id, room);
    renderRooms();
  } catch (error) {
    log("err", error.message);
  }
}

async function openRoom(roomId) {
  state.activeRoomId = roomId;
  renderRooms();
  renderChat();
  if (!state.joined.has(roomId)) {
    // First open: load the latest page over REST, then join live from there.
    try {
      const { data } = await api("GET", `/chat/rooms/${roomId}/messages?limit=50`);
      data.items.forEach(storeMessage);
    } catch (error) {
      log("err", error.message);
    }
    state.joined.add(roomId);
    joinRoom(roomId);
  }
  renderChat();
}

function joinRoom(roomId) {
  const lastSequence = state.lastSequence.get(roomId);
  wsSend({ type: "chat.join", id: nextId(), payload: { roomId, ...(lastSequence === undefined ? {} : { lastSequence }) } });
}

const csv = (value) => value.split(",").map((part) => part.trim()).filter(Boolean);

async function createRoom(event) {
  event.preventDefault();
  try {
    const { data } = await api("POST", "/chat/rooms", {
      name: $("room-name").value,
      type: $("room-type").value,
      memberIds: csv($("room-members").value),
    });
    log("sys", `room created: ${data.id}`);
    $("create-room-form").reset();
    await refreshRooms();
    await openRoom(data.id);
  } catch (error) {
    log("err", error.message);
  }
}

async function addMembers(event) {
  event.preventDefault();
  if (!state.activeRoomId) return;
  try {
    const { data } = await api("POST", `/chat/rooms/${state.activeRoomId}/members`, { userIds: csv($("add-member-ids").value) });
    state.rooms.set(data.id, data);
    $("add-members-form").reset();
    renderChat();
  } catch (error) {
    log("err", error.message);
  }
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

function sendMessage(event) {
  event.preventDefault();
  const text = $("message-text").value.trim();
  if (!text || !state.activeRoomId) return;
  const clientMessageId = crypto.randomUUID();
  state.outbox.set(clientMessageId, { roomId: state.activeRoomId, text });
  // If the socket is down, the message waits in the outbox and is sent on reconnect.
  wsSend({ type: "chat.send", id: nextId(), payload: { roomId: state.activeRoomId, clientMessageId, text } });
  $("message-text").value = "";
  renderChat();
}

function onTyping() {
  const now = Date.now();
  if (!state.activeRoomId || now - state.lastTypingSentAt < 1000) return; // the server throttles too
  state.lastTypingSentAt = now;
  wsSend({ type: "chat.typing", payload: { roomId: state.activeRoomId } });
}

// ---------------------------------------------------------------------------
// Rendering (textContent only)
// ---------------------------------------------------------------------------

function renderRooms() {
  const list = $("room-list");
  list.replaceChildren();
  for (const room of state.rooms.values()) {
    const li = document.createElement("li");
    li.className = room.id === state.activeRoomId ? "active" : "";
    const name = document.createElement("span");
    name.textContent = room.name;
    const type = document.createElement("small");
    type.textContent = room.type;
    li.append(name, type);
    li.addEventListener("click", () => void openRoom(room.id));
    list.append(li);
  }
}

function renderChat() {
  const room = state.rooms.get(state.activeRoomId);
  $("room-title").textContent = room ? `${room.name} (${room.type})` : "3. Open a room";
  $("message-text").disabled = !room;
  $("send-form").querySelector("button").disabled = !room;

  const members = $("members");
  members.replaceChildren();
  for (const userId of room?.memberIds ?? []) {
    const li = document.createElement("li");
    li.className = state.online.get(userId) ? "online" : "";
    li.textContent = userId === state.user?.id ? `${userId} (you)` : userId;
    members.append(li);
  }

  const list = $("messages");
  list.replaceChildren();
  if (!room) return;
  const stored = [...roomMessages(room.id).values()].sort((a, b) => a.sequence - b.sequence);
  for (const message of stored) {
    list.append(messageItem(`#${message.sequence} ${message.senderId}`, message.text, message.replay ? "replay" : ""));
  }
  const delivered = new Set(stored.map((m) => m.clientMessageId));
  for (const [clientMessageId, pending] of state.outbox) {
    if (pending.roomId === room.id && !delivered.has(clientMessageId)) {
      list.append(messageItem(`sending... ${state.user.id}`, pending.text, "pending"));
    }
  }
  list.scrollTop = list.scrollHeight;
  renderTyping();
}

function messageItem(metaText, text, className) {
  const li = document.createElement("li");
  li.className = className;
  const meta = document.createElement("span");
  meta.className = "meta";
  meta.textContent = metaText;
  const body = document.createElement("span");
  body.textContent = text;
  li.append(meta, body);
  return li;
}

function renderTyping() {
  const typers = [...state.typingTimers.keys()];
  $("typing").textContent = typers.length ? `${typers.join(", ")} ${typers.length === 1 ? "is" : "are"} typing...` : "";
}

// ---------------------------------------------------------------------------

$("connect-btn").addEventListener("click", () => void connect());
$("disconnect-btn").addEventListener("click", simulateDisconnect);
$("refresh-rooms-btn").addEventListener("click", () => void refreshRooms());
$("create-room-form").addEventListener("submit", (event) => void createRoom(event));
$("add-members-form").addEventListener("submit", (event) => void addMembers(event));
$("send-form").addEventListener("submit", sendMessage);
$("message-text").addEventListener("input", onTyping);
$("user-preset").addEventListener("change", () => {
  resetSession();
  setConnected(false, "disconnected");
});
setConnected(false, "disconnected");
