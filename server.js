const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 8 * 1024 * 1024 }); // room for candidate photos

const PHASE = { IDLE: 1, NOMINATING: 2, VOTING: 4, FINISHED: 8 };
const MODE = { LIVE: 'live', STATIC: 'static' };
const MAX_NAME_LEN = 60;
const MAX_MOTTO_LEN = 160;
const MAX_SECTION_LEN = 40;
const MAX_PIN_ATTEMPTS = 5;
const MAX_PHOTO_BYTES = 3 * 1024 * 1024;

// Auto-create folders
const dataFolder = path.join(__dirname, 'Event_History');
const photoFolder = path.join(__dirname, 'Candidate_Photos');
if (!fs.existsSync(dataFolder)) fs.mkdirSync(dataFolder, { recursive: true });
if (!fs.existsSync(photoFolder)) fs.mkdirSync(photoFolder, { recursive: true });

const SNAPSHOT_FILE = path.join(dataFolder, '_active_session.json');
const HOST_KEY_FILE = path.join(dataFolder, '.host-key.json');

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'host.html')));
app.use('/photos', express.static(photoFolder, { maxAge: '7d' }));

// --- STATE MANAGEMENT ---
// Voters are keyed by a persistent voterId (NOT socket.id), so a page refresh
// or a dropped Wi-Fi connection never loses a voter's identity or vote history.
//
// A candidate is { id, name, photo, motto, section }. Votes are keyed by candidate id.
let eventDetails = {
  name: "",
  mode: MODE.LIVE,
  positions: [], // { name, nominees: [candidate], votes: { [candidateId]: n }, isFinished, turnout }
  voters: {}     // { voterId: { voterId, firstName, lastName, votedPositions, connected, joinedAt, lastSeenAt } }
};

let appState = {
  phase: PHASE.IDLE,
  activePosition: "" // live mode only; static mode votes on every open position at once
};

const socketToVoter = new Map(); // socket.id -> voterId  (in-memory only)
const hostSockets = new Set();   // socket.ids that proved they know the host PIN
const pinAttempts = new Map();   // socket.id -> failed attempt count

// ---------------------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------------------

function cleanText(raw, maxLen = MAX_NAME_LEN) {
  return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function safeFileName(raw) {
  const cleaned = String(raw || '').replace(/[^a-z0-9 _-]/gi, '').trim();
  return cleaned || 'Election';
}

function timeStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function votesCastFor(position) {
  return Object.values(position.votes || {}).reduce((a, b) => a + b, 0);
}

function isStatic() {
  return eventDetails.mode === MODE.STATIC;
}

// Positions a given voter still has to decide on (static mode ballot).
function openPositionsFor(voter) {
  return eventDetails.positions.filter((p) => !p.isFinished && !voter.votedPositions.includes(p.name));
}

// ---------------------------------------------------------------------------
// CANDIDATE PHOTOS — stored as files and referenced by URL, so the live state
// broadcast stays small and browsers can cache the images.
// ---------------------------------------------------------------------------

function savePhotoFromDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) return null;

  const buffer = Buffer.from(match[2], 'base64');
  if (!buffer.length || buffer.length > MAX_PHOTO_BYTES) return null;

  const ext = match[1] === 'png' ? 'png' : (match[1] === 'webp' ? 'webp' : 'jpg');
  const fileName = `${crypto.randomUUID()}.${ext}`;
  try {
    fs.writeFileSync(path.join(photoFolder, fileName), buffer);
    return `/photos/${fileName}`;
  } catch (err) {
    console.error('[photo] Could not save candidate photo:', err.message);
    return null;
  }
}

function deletePhoto(photoUrl) {
  if (!photoUrl || typeof photoUrl !== 'string' || !photoUrl.startsWith('/photos/')) return;
  try {
    fs.unlinkSync(path.join(photoFolder, path.basename(photoUrl)));
  } catch (err) { /* already gone — nothing to do */ }
}

// ---------------------------------------------------------------------------
// HOST KEY — generated once, stored on disk so it survives a server restart
// ---------------------------------------------------------------------------

function loadOrCreateHostPin() {
  try {
    if (fs.existsSync(HOST_KEY_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(HOST_KEY_FILE, 'utf8'));
      if (parsed && /^\d{6}$/.test(String(parsed.pin))) return String(parsed.pin);
    }
  } catch (err) {
    console.error('[host-key] Could not read existing key, generating a new one:', err.message);
  }

  const pin = String(crypto.randomInt(100000, 1000000));
  try {
    fs.writeFileSync(HOST_KEY_FILE, JSON.stringify({ pin, createdAt: new Date().toISOString() }, null, 2));
  } catch (err) {
    console.error('[host-key] Could not save key to disk (it will change on restart):', err.message);
  }
  return pin;
}

const HOST_PIN = loadOrCreateHostPin();

// ---------------------------------------------------------------------------
// PERSISTENCE — atomic writes, debounced, restored on boot
// ---------------------------------------------------------------------------

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, filePath); // rename is atomic, so a crash can't truncate the real file
}

let saveTimer = null;
let saveFailing = false;

function scheduleSave() {
  if (saveTimer) return; // a write is already queued
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 250);
}

function saveNow() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (!eventDetails.name) return;

  try {
    // Full snapshot: this is what makes a server restart survivable.
    writeJsonAtomic(SNAPSHOT_FILE, {
      eventDetails,
      appState,
      savedAt: new Date().toISOString()
    });

    // Human-readable working copy.
    writeJsonAtomic(path.join(dataFolder, `${safeFileName(eventDetails.name)}.json`), eventDetails);

    if (saveFailing) {
      saveFailing = false;
      emitToHosts('save_status', { ok: true });
    }
  } catch (err) {
    saveFailing = true;
    console.error('[SAVE FAILED]', err.message);
    emitToHosts('save_status', { ok: false, message: err.message });
  }
}

// Accepts both the new candidate objects and the plain strings written by v1.
function normalizeCandidate(raw) {
  if (typeof raw === 'string') {
    const name = cleanText(raw);
    return name ? { id: name, name, photo: null, motto: '', section: '' } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const name = cleanText(raw.name);
  if (!name) return null;
  return {
    id: String(raw.id || name),
    name,
    photo: (typeof raw.photo === 'string' && raw.photo.startsWith('/photos/')) ? raw.photo : null,
    motto: cleanText(raw.motto, MAX_MOTTO_LEN),
    section: cleanText(raw.section, MAX_SECTION_LEN)
  };
}

function normalizePosition(p) {
  return {
    name: cleanText(p && p.name),
    nominees: Array.isArray(p && p.nominees) ? p.nominees.map(normalizeCandidate).filter(Boolean) : [],
    votes: (p && typeof p.votes === 'object' && p.votes) || {},
    isFinished: Boolean(p && p.isFinished),
    turnout: (p && p.turnout) || null
  };
}

function normalizeEvent(raw) {
  const positions = Array.isArray(raw.positions) ? raw.positions.map(normalizePosition).filter((p) => p.name) : [];

  const voters = {};
  const rawVoters = (raw.voters && typeof raw.voters === 'object') ? raw.voters : {};
  for (const key of Object.keys(rawVoters)) {
    const v = rawVoters[key] || {};
    // Files written by v1 were keyed by socket.id and have no voterId.
    const voterId = typeof v.voterId === 'string' && v.voterId ? v.voterId : key;
    voters[voterId] = {
      voterId,
      firstName: cleanText(v.firstName),
      lastName: cleanText(v.lastName),
      votedPositions: Array.isArray(v.votedPositions) ? v.votedPositions.slice() : [],
      connected: false, // nobody is connected until they actually reconnect
      joinedAt: v.joinedAt || new Date().toISOString(),
      lastSeenAt: v.lastSeenAt || null
    };
  }

  return {
    name: cleanText(raw.name, 120),
    mode: raw.mode === MODE.STATIC ? MODE.STATIC : MODE.LIVE,
    positions,
    voters
  };
}

function restoreSnapshot() {
  if (!fs.existsSync(SNAPSHOT_FILE)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
    const rawEvent = raw && raw.eventDetails ? raw.eventDetails : raw; // tolerate a bare eventDetails file
    if (!rawEvent || !rawEvent.name) return false;

    eventDetails = normalizeEvent(rawEvent);

    const savedState = raw && raw.appState ? raw.appState : null;
    appState = {
      phase: savedState && [1, 2, 4, 8].includes(Number(savedState.phase)) ? Number(savedState.phase) : PHASE.IDLE,
      activePosition: cleanText(savedState && savedState.activePosition)
    };

    if (isStatic()) {
      appState.activePosition = '';
    } else if (!eventDetails.positions.some((p) => p.name === appState.activePosition)) {
      appState.activePosition = eventDetails.positions.length ? eventDetails.positions[0].name : '';
      appState.phase = PHASE.IDLE;
    }
    return true;
  } catch (err) {
    console.error('[restore] Snapshot could not be read:', err.message);
    return false;
  }
}

// A name-keyed view of the results, so archive files stay readable by a human.
function readableSummary() {
  const summary = {};
  for (const pos of eventDetails.positions) {
    const rows = pos.nominees.map((c) => ({ name: c.name, section: c.section, votes: pos.votes[c.id] || 0 }));
    rows.sort((a, b) => b.votes - a.votes);
    const top = rows.length ? rows[0].votes : 0;
    summary[pos.name] = {
      winner: top > 0 ? rows.filter((r) => r.votes === top).map((r) => r.name) : [],
      totalVotes: votesCastFor(pos),
      tally: rows
    };
  }
  return summary;
}

function archiveEvent() {
  if (!eventDetails.name) return null;
  const now = new Date();
  const file = path.join(dataFolder, `${safeFileName(eventDetails.name)}_${timeStamp(now)}.json`);
  try {
    writeJsonAtomic(file, {
      ...eventDetails,
      finalState: appState,
      endedAt: now.toISOString(),
      summary: readableSummary()
    });
    return file;
  } catch (err) {
    console.error('[archive] Could not write archive file:', err.message);
    emitToHosts('save_status', { ok: false, message: `Archive failed: ${err.message}` });
    return null;
  }
}

// ---------------------------------------------------------------------------
// BROADCAST
// ---------------------------------------------------------------------------

function emitToHosts(eventName, payload) {
  for (const [, s] of io.sockets.sockets) {
    if (hostSockets.has(s.id)) s.emit(eventName, payload);
  }
}

// Voters get the ballot data plus their own record — not the whole roster.
function eventForVoter(voterId) {
  const me = eventDetails.voters[voterId] || null;
  return {
    name: eventDetails.name,
    mode: eventDetails.mode,
    positions: eventDetails.positions,
    voterCount: Object.keys(eventDetails.voters).length,
    me,
    openPositions: me ? openPositionsFor(me).map((p) => p.name) : []
  };
}

function payloadFor(socket) {
  if (hostSockets.has(socket.id)) return { state: appState, event: eventDetails, isHost: true };
  return { state: appState, event: eventForVoter(socketToVoter.get(socket.id)), isHost: false };
}

function syncAll() {
  for (const [, s] of io.sockets.sockets) s.emit('sync_state', payloadFor(s));
}

function broadcastVoters() {
  emitToHosts('voter_update', eventDetails.voters);
}

function getVoter(socket) {
  const voterId = socketToVoter.get(socket.id);
  return voterId ? eventDetails.voters[voterId] : null;
}

function requireHost(socket) {
  if (hostSockets.has(socket.id)) return true;
  socket.emit('host_error', { message: 'Host authorization required. Enter the host PIN shown in the server terminal.' });
  return false;
}

function findPosition(name) {
  return eventDetails.positions.find((p) => p.name === cleanText(name));
}

// ---------------------------------------------------------------------------
// SOCKET HANDLERS
// ---------------------------------------------------------------------------

io.on('connection', (socket) => {
  socket.emit('sync_state', payloadFor(socket));

  // -- HOST AUTHENTICATION --
  socket.on('host_auth', (pin) => {
    const attempts = pinAttempts.get(socket.id) || 0;
    if (attempts >= MAX_PIN_ATTEMPTS) {
      socket.emit('host_auth_result', { ok: false, locked: true, message: 'Too many incorrect attempts. Reload the page to try again.' });
      return;
    }

    if (String(pin || '').trim() === HOST_PIN) {
      hostSockets.add(socket.id);
      pinAttempts.delete(socket.id);
      socket.emit('host_auth_result', { ok: true });
      socket.emit('sync_state', payloadFor(socket));
      socket.emit('voter_update', eventDetails.voters);
      if (saveFailing) socket.emit('save_status', { ok: false, message: 'The last save to disk failed.' });
    } else {
      pinAttempts.set(socket.id, attempts + 1);
      socket.emit('host_auth_result', {
        ok: false,
        locked: attempts + 1 >= MAX_PIN_ATTEMPTS,
        message: `Incorrect PIN. ${Math.max(0, MAX_PIN_ATTEMPTS - attempts - 1)} attempt(s) left.`
      });
    }
  });

  // -- VOTER SESSION --
  socket.on('join_voter', (data) => {
    if (!eventDetails.name) {
      return socket.emit('join_error', { message: 'No election has been created yet. Please wait for the host.' });
    }

    const firstName = cleanText(data && data.firstName);
    const lastName = cleanText(data && data.lastName);
    if (!firstName || !lastName) {
      return socket.emit('join_error', { message: 'Please enter both your first and last name.' });
    }

    const voterId = crypto.randomUUID();
    eventDetails.voters[voterId] = {
      voterId,
      firstName,
      lastName,
      votedPositions: [],
      connected: true,
      joinedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString()
    };
    socketToVoter.set(socket.id, voterId);

    socket.emit('session_granted', { voterId, voter: eventDetails.voters[voterId] });
    scheduleSave();
    broadcastVoters();
    syncAll();
  });

  // Called on every (re)connect by a browser that already holds a token.
  socket.on('resume_session', (voterId) => {
    const voter = eventDetails.voters[String(voterId || '')];
    if (!voter) {
      return socket.emit('session_invalid');
    }

    socketToVoter.set(socket.id, voter.voterId);
    voter.connected = true;
    voter.lastSeenAt = new Date().toISOString();

    socket.emit('session_granted', { voterId: voter.voterId, voter });
    socket.emit('sync_state', payloadFor(socket));
    scheduleSave();
    broadcastVoters();
  });

  // Station hand-off: this computer is being passed to the next student.
  // Clears the socket's identity without touching the finished voter's record.
  socket.on('release_session', () => {
    const voterId = socketToVoter.get(socket.id);
    socketToVoter.delete(socket.id);
    if (voterId) {
      const voter = eventDetails.voters[voterId];
      const stillOnline = [...socketToVoter.values()].includes(voterId);
      if (voter && !stillOnline) {
        voter.connected = false;
        voter.lastSeenAt = new Date().toISOString();
      }
      scheduleSave();
      broadcastVoters();
    }
    socket.emit('session_released');
    socket.emit('sync_state', payloadFor(socket));
  });

  // -- VOTER ACTIONS (LIVE MODE) --
  socket.on('submit_nomination', (nomineeName) => {
    if (isStatic()) return socket.emit('action_error', { message: 'This election uses a pre-declared candidate list.' });
    if (appState.phase !== PHASE.NOMINATING) return;
    if (!getVoter(socket)) {
      return socket.emit('action_error', { message: 'Your session expired. Please refresh the page.' });
    }

    const name = cleanText(nomineeName);
    if (!name) return socket.emit('action_error', { message: 'Please type a name.' });

    const position = findPosition(appState.activePosition);
    if (!position || position.isFinished) return;

    // Case-insensitive duplicate check so "mark cruz" and "Mark Cruz" don't split the vote.
    if (position.nominees.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      return socket.emit('action_error', { message: `${name} has already been nominated.` });
    }

    position.nominees.push({ id: name, name, photo: null, motto: '', section: '' });
    scheduleSave();
    syncAll();
    socket.emit('action_ok', { message: `Nominated ${name} successfully.` });
  });

  socket.on('submit_vote', (candidateId) => {
    if (appState.phase !== PHASE.VOTING) return;

    const voter = getVoter(socket);
    if (!voter) {
      return socket.emit('action_error', { message: 'Your session expired. Please refresh the page.' });
    }

    const position = findPosition(appState.activePosition);
    if (!position || position.isFinished) return;

    if (voter.votedPositions.includes(position.name)) {
      return socket.emit('action_error', { message: 'You have already voted for this position.' });
    }

    const choice = cleanText(candidateId, 200);
    // Only candidates actually on the ballot may be voted for.
    const candidate = position.nominees.find((c) => c.id === choice);
    if (!candidate) {
      return socket.emit('action_error', { message: 'That candidate is not on the ballot.' });
    }

    position.votes[candidate.id] = (position.votes[candidate.id] || 0) + 1;
    voter.votedPositions.push(position.name);

    scheduleSave();
    syncAll();
    broadcastVoters();
  });

  // -- VOTER ACTION (STATIC MODE): one ballot covering every open position --
  socket.on('submit_ballot', (selections) => {
    if (!isStatic()) return socket.emit('action_error', { message: 'This election is running in Live mode.' });
    if (appState.phase !== PHASE.VOTING) {
      return socket.emit('action_error', { message: 'Voting is not open right now.' });
    }

    const voter = getVoter(socket);
    if (!voter) {
      return socket.emit('action_error', { message: 'Your session expired. Please refresh the page.' });
    }

    const open = openPositionsFor(voter);
    if (open.length === 0) {
      return socket.emit('action_error', { message: 'You have already completed your ballot.' });
    }

    const picked = (selections && typeof selections === 'object') ? selections : {};

    // Validate the whole ballot BEFORE recording anything, so a bad entry
    // can never leave a half-counted ballot behind.
    const toRecord = [];
    for (const position of open) {
      const choice = cleanText(picked[position.name], 200);
      if (!choice) { toRecord.push({ position, candidate: null }); continue; } // abstain
      const candidate = position.nominees.find((c) => c.id === choice);
      if (!candidate) {
        return socket.emit('action_error', { message: `Invalid selection for ${position.name}.` });
      }
      toRecord.push({ position, candidate });
    }

    let counted = 0;
    for (const { position, candidate } of toRecord) {
      if (candidate) {
        position.votes[candidate.id] = (position.votes[candidate.id] || 0) + 1;
        counted++;
      }
      voter.votedPositions.push(position.name); // abstentions count as decided
    }
    voter.lastSeenAt = new Date().toISOString();

    saveNow(); // a whole ballot is a milestone — write it immediately
    syncAll();
    broadcastVoters();
    socket.emit('ballot_accepted', { positions: toRecord.length, counted });
  });

  // -- HOST: EVENT SETUP --
  socket.on('create_event', (data) => {
    if (!requireHost(socket)) return;

    // Refuse to silently destroy a running election.
    if (eventDetails.name && !(data && data.confirmReset)) {
      return socket.emit('host_error', {
        message: `An election ("${eventDetails.name}") is already running. End it first, or reload this page to take over.`
      });
    }

    const name = cleanText(data && data.name, 120);
    const mode = (data && data.mode === MODE.STATIC) ? MODE.STATIC : MODE.LIVE;
    const rawPositions = Array.isArray(data && data.positions) ? data.positions : [];

    const positions = [];
    for (const raw of rawPositions) {
      const posName = cleanText(raw);
      if (posName && !positions.some((p) => p.name.toLowerCase() === posName.toLowerCase())) {
        positions.push({ name: posName, nominees: [], votes: {}, isFinished: false, turnout: null });
      }
    }

    if (!name || positions.length === 0) {
      return socket.emit('host_error', { message: 'Please provide an event name and at least one position.' });
    }

    eventDetails = { name, mode, positions, voters: {} };
    appState = { phase: PHASE.IDLE, activePosition: mode === MODE.STATIC ? '' : positions[0].name };
    socketToVoter.clear();

    saveNow();
    io.emit('event_reset'); // any voter still holding an old token starts fresh
    syncAll();
    broadcastVoters();
  });

  socket.on('add_position', (posName) => {
    if (!requireHost(socket)) return;

    const name = cleanText(posName);
    if (!name) return;
    if (eventDetails.positions.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
      return socket.emit('host_error', { message: `"${name}" already exists.` });
    }

    eventDetails.positions.push({ name, nominees: [], votes: {}, isFinished: false, turnout: null });
    scheduleSave();
    syncAll();
  });

  socket.on('remove_position', (posName) => {
    if (!requireHost(socket)) return;

    const position = findPosition(posName);
    if (!position) return;
    if (votesCastFor(position) > 0) {
      return socket.emit('host_error', { message: `"${position.name}" already has votes and cannot be removed. Use Re-Elect to clear it first.` });
    }

    position.nominees.forEach((c) => deletePhoto(c.photo));
    eventDetails.positions = eventDetails.positions.filter((p) => p.name !== position.name);
    for (const id of Object.keys(eventDetails.voters)) {
      eventDetails.voters[id].votedPositions = eventDetails.voters[id].votedPositions.filter((n) => n !== position.name);
    }
    if (appState.activePosition === position.name) {
      appState.activePosition = eventDetails.positions.length ? eventDetails.positions[0].name : '';
      appState.phase = PHASE.IDLE;
    }

    scheduleSave();
    syncAll();
    broadcastVoters();
  });

  // -- HOST: CANDIDATE MANAGEMENT (the pre-declared list) --
  socket.on('add_candidate', (data) => {
    if (!requireHost(socket)) return;

    const position = findPosition(data && data.position);
    if (!position) return socket.emit('host_error', { message: 'That position does not exist.' });
    if (position.isFinished) {
      return socket.emit('host_error', { message: `"${position.name}" is finished. Use Re-Elect before changing its candidates.` });
    }

    const name = cleanText(data && data.name);
    if (!name) return socket.emit('host_error', { message: 'A candidate needs a name.' });
    if (position.nominees.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      return socket.emit('host_error', { message: `${name} is already a candidate for ${position.name}.` });
    }

    const candidate = {
      id: crypto.randomUUID(),
      name,
      photo: data && data.photo ? savePhotoFromDataUrl(data.photo) : null,
      motto: cleanText(data && data.motto, MAX_MOTTO_LEN),
      section: cleanText(data && data.section, MAX_SECTION_LEN)
    };

    if (data && data.photo && !candidate.photo) {
      socket.emit('host_error', { message: `Photo for ${name} could not be saved (unsupported or too large) — the candidate was added without it.` });
    }

    position.nominees.push(candidate);
    scheduleSave();
    syncAll();
    socket.emit('candidate_saved', { position: position.name, name });
  });

  socket.on('update_candidate', (data) => {
    if (!requireHost(socket)) return;

    const position = findPosition(data && data.position);
    if (!position) return;
    if (position.isFinished) {
      return socket.emit('host_error', { message: `"${position.name}" is finished. Use Re-Elect before changing its candidates.` });
    }

    const candidate = position.nominees.find((c) => c.id === String(data && data.id));
    if (!candidate) return socket.emit('host_error', { message: 'That candidate no longer exists.' });

    const name = cleanText(data && data.name);
    if (!name) return socket.emit('host_error', { message: 'A candidate needs a name.' });
    if (position.nominees.some((c) => c.id !== candidate.id && c.name.toLowerCase() === name.toLowerCase())) {
      return socket.emit('host_error', { message: `Another candidate for ${position.name} is already called ${name}.` });
    }

    candidate.name = name;
    candidate.motto = cleanText(data && data.motto, MAX_MOTTO_LEN);
    candidate.section = cleanText(data && data.section, MAX_SECTION_LEN);

    if (data && data.photo) {
      const saved = savePhotoFromDataUrl(data.photo);
      if (saved) { deletePhoto(candidate.photo); candidate.photo = saved; }
      else socket.emit('host_error', { message: 'The new photo could not be saved — the previous one was kept.' });
    } else if (data && data.removePhoto) {
      deletePhoto(candidate.photo);
      candidate.photo = null;
    }

    scheduleSave();
    syncAll();
    socket.emit('candidate_saved', { position: position.name, name });
  });

  // Accepts a candidate id, or a bare name for anything created by v1.
  socket.on('delete_nominee', (payload) => {
    if (!requireHost(socket)) return;

    const positionName = (payload && typeof payload === 'object' && payload.position)
      ? payload.position : appState.activePosition;
    const target = (payload && typeof payload === 'object') ? String(payload.id || '') : cleanText(payload, 200);

    const position = findPosition(positionName);
    if (!position || position.isFinished) return;

    const candidate = position.nominees.find((c) => c.id === target || c.name === target);
    if (!candidate) return;

    deletePhoto(candidate.photo);
    position.nominees = position.nominees.filter((c) => c.id !== candidate.id);
    delete position.votes[candidate.id];

    scheduleSave();
    syncAll();
  });

  // -- HOST: RUNNING THE ELECTION --
  socket.on('change_state', (data) => {
    if (!requireHost(socket)) return;

    const phase = Number(data && data.phase);
    if (![PHASE.IDLE, PHASE.NOMINATING, PHASE.VOTING, PHASE.FINISHED].includes(phase)) return;

    // ---- STATIC MODE: one ballot covering every open position ----
    if (isStatic()) {
      if (phase === PHASE.NOMINATING) {
        return socket.emit('host_error', { message: 'This election uses a pre-declared candidate list, so there is no nomination round.' });
      }

      if (phase === PHASE.VOTING) {
        const openPositions = eventDetails.positions.filter((p) => !p.isFinished);
        if (openPositions.length === 0) {
          return socket.emit('host_error', { message: 'Every position is already finished. Use Re-Elect to reopen one.' });
        }
        const empty = openPositions.filter((p) => p.nominees.length === 0).map((p) => p.name);
        if (empty.length === openPositions.length) {
          return socket.emit('host_error', { message: 'Add candidates before opening the ballot.' });
        }
        if (empty.length > 0) {
          socket.emit('host_notice', { message: `Voting opened. These positions have no candidates and will be skipped: ${empty.join(', ')}.` });
        }
      }

      if (phase === PHASE.FINISHED) {
        const eligible = Object.keys(eventDetails.voters).length;
        for (const position of eventDetails.positions) {
          if (!position.isFinished) {
            position.isFinished = true;
            position.turnout = { eligible, cast: votesCastFor(position), closedAt: new Date().toISOString() };
          }
        }
      }

      appState.phase = phase;
      appState.activePosition = '';
      saveNow();
      syncAll();
      return;
    }

    // ---- LIVE MODE: one position at a time ----
    const targetName = cleanText(data && data.position) || appState.activePosition;
    const position = findPosition(targetName);
    if (!position) return socket.emit('host_error', { message: 'That position no longer exists.' });

    // A finished position is locked; reopening it must go through Re-Elect.
    if (position.isFinished && phase !== PHASE.IDLE && phase !== PHASE.FINISHED) {
      return socket.emit('host_error', {
        message: `"${position.name}" is already finished. Use "Re-Elect" to reopen it.`
      });
    }

    if (phase === PHASE.VOTING && position.nominees.length === 0) {
      return socket.emit('host_error', {
        message: `Cannot start voting for "${position.name}" — there are no candidates yet.`
      });
    }

    appState.activePosition = position.name; // always kept in sync, including when finishing
    appState.phase = phase;

    if (phase === PHASE.FINISHED) {
      position.isFinished = true;
      // Freeze turnout so the numbers stop moving after the position closes.
      position.turnout = {
        eligible: Object.keys(eventDetails.voters).length,
        cast: votesCastFor(position),
        closedAt: new Date().toISOString()
      };
      saveNow(); // milestone — write immediately rather than waiting on the debounce
    } else {
      scheduleSave();
    }

    syncAll();
  });

  socket.on('reset_position', (posName) => {
    if (!requireHost(socket)) return;

    const position = findPosition(posName);
    if (!position) return;

    position.votes = {};
    position.isFinished = false;
    position.turnout = null;
    // In live mode the candidate list is built by the voters, so it is cleared too.
    // In static mode the host's pre-declared list is kept for the re-run.
    if (!isStatic()) {
      position.nominees.forEach((c) => deletePhoto(c.photo));
      position.nominees = [];
    }

    for (const id of Object.keys(eventDetails.voters)) {
      eventDetails.voters[id].votedPositions = eventDetails.voters[id].votedPositions.filter((p) => p !== position.name);
    }

    if (!isStatic()) {
      appState.activePosition = position.name;
      appState.phase = PHASE.IDLE;
    }

    saveNow();
    syncAll();
    broadcastVoters();
  });

  socket.on('end_event', () => {
    if (!requireHost(socket)) return;
    if (!eventDetails.name) return;

    const archived = archiveEvent();
    if (archived) console.log(`[archive] Saved final results to ${path.basename(archived)}`);

    // Clear the snapshot so a restart doesn't resurrect the finished election.
    try {
      if (fs.existsSync(SNAPSHOT_FILE)) fs.unlinkSync(SNAPSHOT_FILE);
    } catch (err) {
      console.error('[end_event] Could not clear snapshot:', err.message);
    }

    io.emit('event_ended');

    eventDetails = { name: '', mode: MODE.LIVE, positions: [], voters: {} };
    appState = { phase: PHASE.IDLE, activePosition: '' };
    socketToVoter.clear();
  });

  // -- DISCONNECT: mark offline, never delete --
  socket.on('disconnect', () => {
    hostSockets.delete(socket.id);
    pinAttempts.delete(socket.id);

    const voterId = socketToVoter.get(socket.id);
    socketToVoter.delete(socket.id);
    if (!voterId) return;

    // Another tab on the same device may still hold this identity.
    const stillOnline = [...socketToVoter.values()].includes(voterId);
    const voter = eventDetails.voters[voterId];
    if (voter && !stillOnline) {
      voter.connected = false;
      voter.lastSeenAt = new Date().toISOString();
      scheduleSave();
      broadcastVoters();
    }
  });
});

// ---------------------------------------------------------------------------
// STARTUP
// ---------------------------------------------------------------------------

function lanAddresses() {
  const found = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) found.push(net.address);
    }
  }
  return found;
}

const restored = restoreSnapshot();

server.listen(PORT, () => {
  const addresses = lanAddresses();
  const primary = addresses[0] || 'localhost';

  console.log('');
  console.log('==================================================');
  console.log('  STUDENT ORGANIZATION ELECTION SYSTEM');
  console.log('==================================================');
  console.log(`  Voters       : http://${primary}:${PORT}`);
  console.log(`  Host Control : http://${primary}:${PORT}/host`);
  console.log(`  Host PIN     : ${HOST_PIN}`);
  console.log('--------------------------------------------------');
  console.log(`  On this PC   : http://localhost:${PORT}`);
  if (addresses.length > 1) {
    console.log(`  Other IPs    : ${addresses.slice(1).join(', ')}`);
  }
  console.log('==================================================');

  if (restored) {
    console.log(`  RESTORED: "${eventDetails.name}" [${eventDetails.mode.toUpperCase()}] — ` +
                `${eventDetails.positions.length} position(s), ` +
                `${Object.keys(eventDetails.voters).length} registered voter(s).`);
    console.log('  Voters will rejoin automatically when they reconnect.');
    console.log('==================================================');
  }
  console.log('');
});

// Flush any pending write before the process exits.
function shutdown() {
  saveNow();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
