# Implementation Plan — Student Organization Election System

**Status:** Awaiting your review. Nothing has been changed yet.
**Date:** 2026-07-30
**Scope:** One upgrade pass over the existing 4-file project.

---

## 1. What the system does today

| File | Role |
|---|---|
| `server.js` | Express + Socket.IO server on port 3000. Holds **all** election state in RAM. Writes a JSON copy to `Event_History/<name>.json` after each change. |
| `host.html` | Host control panel at `/host`. Create event, add positions, open nominations, start/end voting, delete nominees, re-elect, end event. |
| `index.html` | Voter portal at `/`. Enter name → join → nominate → vote → see results. |
| `guide.md` | Setup instructions for running locally. |

The state machine is: `IDLE (1) → NOMINATING (2) → VOTING (4) → FINISHED (8)`, run one position at a time.

The design is sound. The problems below are all about **durability, identity, and trust** — the things that only bite you during a real live event.

---

## 2. Findings

### 2.1 The refresh problem you described — and it's worse than a hassle

You're right that a refresh is painful. But the current design turns it into a **vote-integrity hole**.

Voters are keyed by their Socket.IO connection id:

```js
// server.js:37
eventDetails.voters[socket.id] = { firstName, lastName, votedPositions: [] };

// server.js:143-148 — on disconnect the voter is DELETED
socket.on('disconnect', () => {
  if (eventDetails.voters[socket.id]) {
    delete eventDetails.voters[socket.id];
    ...
```

A `socket.id` is regenerated on every page load. So when a voter refreshes:

1. `disconnect` fires → their record, **including `votedPositions`, is deleted**.
2. They reconnect with a brand-new id and re-type their name.
3. `submit_vote` checks `voter.votedPositions.includes(activePosition)` — now empty.
4. **The vote is counted again.** Repeatable without limit.

Refreshing the page is a one-click double-vote. Any student who notices can decide the election. This is the highest-severity item in this document, and it is fixed by the same change that fixes the refresh hassle.

Three related consequences of deleting voters on disconnect:

- A phone that locks its screen or drops Wi-Fi for a moment silently vanishes from the host's roster.
- Turnout stats drift *after* a position closes, because `votes` are kept but the voters who cast them are removed. "Votes Cast: 3" can become "Votes Cast: 1" while the bars still show 3 votes.
- The host has no way to tell "hasn't voted yet" apart from "left the room."

### 2.2 A server restart loses the entire election

`saveEventToFile()` writes to disk, but **nothing ever reads it back**. There is no load-on-boot path. The file also omits `appState`, so it doesn't record which position is active or what phase you're in — it isn't a complete snapshot even if you loaded it by hand.

If Node crashes, you hit Ctrl+C, or the laptop sleeps: event name, positions, nominees, and every vote are gone. You re-type everything and every voter re-joins.

Two smaller issues in the same function:

```js
// server.js:151-158
} catch (err) {}   // failure is completely silent
```

The project lives in a **OneDrive** folder, where file locks during sync are a real possibility. A failed save currently produces no warning anywhere. Writes are also non-atomic (`writeFileSync` straight over the live file), so a crash mid-write can leave a truncated, unparseable JSON file.

### 2.3 Host refresh leaves the voter grid blank

The host page does recover its dashboard on refresh — but `currentVoters` is reset to `{}` and is only ever repopulated by a `voter_update` event, which fires only when somebody joins, votes, or leaves.

So refreshing the host page mid-voting shows **"No voters connected"** and zeroed stats until the next voter happens to act. The data is sitting right there in `sync_state.event.voters`; the host page just never reads it.

### 2.4 Anyone on the Wi-Fi can control the election

There is no authentication of any kind. `/host` is served to anyone who asks for it. Every student on the network can open `http://192.168.x.x:3000/host` and press **🛑 End Event**, delete nominees, or reset a finished position.

Even hiding the URL wouldn't help — the server never checks *who* sent a message, so any voter can open the browser console and run `socket.emit('end_event')`. `create_event` has no guard either: a second `/host` tab silently overwrites the entire running election.

### 2.5 Votes are accepted for candidates who were never nominated

```js
// server.js:62-65
let position = eventDetails.positions.find(p => p.name === appState.activePosition);
if (position) {
  position.votes[nominee] = (position.votes[nominee] || 0) + 1;
```

`nominee` is whatever string the client sent — there is no check that it's in `position.nominees`. A crafted message inflates the vote total (which the voter page uses as its percentage denominator) with a name that never renders, quietly skewing every displayed percentage.

### 2.6 Names are injected as raw HTML

Nominee names, voter names, and position names all reach the page through `innerHTML` with no escaping — in both `host.html` and `index.html`. A nominee named `<img src=x onerror=alert(1)>` runs script in the host's browser.

This one also has a plain functional cost today:

```js
// host.html:279
onclick="deleteNominee('${n}')"
```

A perfectly ordinary name — **O'Brien**, **D'Cruz** — terminates the JavaScript string and breaks that nominee's Delete button entirely.

### 2.7 The two pages compute different percentages

- Voter page (`index.html:214`) divides by the **sum of all votes**.
- Host page (`host.html:309`) divides by the **count of voters who voted**.

These should be identical numbers, but they diverge as soon as anyone disconnects (see 2.1). The host and the voters end up looking at different percentages for the same result.

### 2.8 Unguarded state transitions

`change_state` accepts any phase from any phase. The host can go from FINISHED back to NOMINATING and add candidates to a position that already has votes counted. There's no guard against starting a vote with zero nominees, and the FINISHED branch never updates `appState.activePosition`:

```js
// server.js:96-101
if (appState.phase === 8) {
  let pos = eventDetails.positions.find(p => p.name === data.position);
  if (pos) pos.isFinished = true;
} else {
  appState.activePosition = data.position;   // skipped when finishing
}
```

### 2.9 Smaller items

- **No `package.json`.** `guide.md` tells you to `npm init -y` in a *different* folder, so dependencies aren't recorded with the project and versions aren't pinned.
- **Nominee names aren't normalized.** "mark cruz" and "Mark Cruz" become two candidates and split the vote.
- **`Event_History/<name>.json` is overwritten**, with no timestamp. Running "2026 CS Club Election" twice destroys the first record.
- **The LAN address isn't printed.** The guide asks you to look up your IP by hand before an event.
- **`writeFileSync` on every single vote** blocks the event loop. Harmless at 30 voters, sluggish at 300.
- **Voters get no connection indicator.** A dropped phone looks identical to a quiet one.

---

## 3. Proposed changes

Ordered by priority. Parts A–C are interlocking (they all depend on the identity change in A1) and are what I'd recommend building in this single pass. Part D is opt-in.

### Part A — Session resilience & durability *(the core of this upgrade)*

**A1. Replace `socket.id` identity with a persistent voter token.**

The root fix. On join, the server issues a `voterId` (`crypto.randomUUID()`); the browser keeps it in `localStorage`. On every connect the client sends `resume_session` with its stored token, and the server re-binds the live socket to the existing voter record.

```
eventDetails.voters = {
  "<voterId>": {
    voterId, firstName, lastName,
    votedPositions: [],
    connected: true,          // NEW — replaces deletion on disconnect
    joinedAt, lastSeenAt      // NEW
  }
}
socketToVoter = { "<socket.id>": "<voterId>" }   // NEW, in-memory only
```

`disconnect` sets `connected = false` instead of deleting. Results:

- Refresh → straight back in, name already known, **no re-typing**.
- `votedPositions` survives, so **the double-vote hole closes**.
- A dropped phone stays on the roster, greyed out, and comes back automatically.

**A2. Restore full state from disk on server boot.**

Save a complete snapshot — `{ eventDetails, appState, savedAt }` — to `Event_History/_active_session.json`, written atomically (temp file + rename, so a crash can't truncate it). On startup the server loads it if present and not ended.

A restart now costs a few seconds instead of the whole event: the host page reconnects into the running event, and voters resume silently via their tokens.

**A3. Persist and print a host key.**

Generate a 6-digit PIN once, store it in `Event_History/.host-key.json`, and print it to the terminal on every boot:

```
  Host Control : http://192.168.1.14:3000/host   (PIN 418302)
  Voters       : http://192.168.1.14:3000
```

The host page asks for it once and remembers it in `localStorage`. The server validates it on **every** host-only message. This closes 2.4 and means a host refresh needs no re-authentication.

Because the PIN is stored in a file rather than regenerated per boot, it survives restarts — the host doesn't get locked out by a crash.

**A4. Seed `currentVoters` from `sync_state` on the host page.**

Fixes the blank roster after a host refresh (2.3).

**A5. Surface save failures.**

Replace the empty `catch` with a console error plus a `save_error` message to the host UI, so a OneDrive lock is visible instead of silent.

**A6. Connection-status banner for voters.**

A small "Reconnecting…" bar driven by Socket.IO's `disconnect` / `reconnect` events, so a voter knows whether their ballot actually went through.

### Part B — Integrity & security

**B1. Reject votes for non-nominees.** Validate `nominee` against `position.nominees` before counting (2.5).

**B2. Enforce host authorization server-side.** Every host handler checks the PIN. Voter connections literally cannot trigger them from the console (2.4).

**B3. Guard `create_event`.** Refuse to overwrite a running event unless the host explicitly confirms a reset.

**B4. Escape all user-supplied text.** Add an `escapeHtml()` helper in both pages and route every interpolated name through it. Replace the inline `onclick="deleteNominee('${n}')"` with event delegation on a `data-name` attribute — which also fixes the **O'Brien** bug (2.6).

**B5. Legal-transition guards.** A FINISHED position can only reopen through the existing explicit Re-Elect flow. Warn before starting a vote with zero nominees (2.8), and set `activePosition` on the FINISHED branch.

**B6. Freeze turnout when a position closes.** Store `position.turnout = { eligible, cast, closedAt }` at the moment of finishing, so results stop drifting as people come and go (2.1).

**B7. One percentage rule everywhere.** Both pages divide by votes actually cast for that position, reading the frozen snapshot (2.7).

### Part C — Robustness & event-day quality of life

**C1. Add `package.json`** with `express` and `socket.io` pinned, plus `npm start`. Simplify `guide.md` to `npm install` → `npm start`.

**C2. Print LAN URLs on boot** for both host and voter pages, so you don't have to look up your IP mid-event.

**C3. Archive completed events** as `Event_History/<name>_<YYYY-MM-DD_HHmm>.json` on End Event, so repeat elections never overwrite each other.

**C4. Normalize nominee names** — trim, collapse inner whitespace, and reject case-insensitive duplicates so votes don't split.

**C5. Debounce disk writes** (~250ms) so a burst of votes produces one write instead of dozens, with a guaranteed flush on phase change and End Event.

**C6. Show the roster in every phase** on the host page, with online/offline dots, and flag duplicate names as a possible double registration.

### Part D — Optional, not included unless you say so

- **D1. Terminal QR code** for the voter URL (adds the tiny `qrcode-terminal` dependency) — students scan instead of typing an IP.
- **D2. Automatic run-off** for tied positions, instead of handling ties manually via Re-Elect.
- **D3. CSV export** alongside the existing JSON export.
- **D4. Host-side undo** for the last destructive action.

---

## 4. File-by-file impact

| File | Change |
|---|---|
| `server.js` | Substantial rewrite of state handling: voter-token identity, snapshot load/save, host PIN checks, validation guards, debounced atomic writes, boot banner. Socket event names stay backward-compatible where possible. |
| `host.html` | PIN prompt + storage, seed voters from `sync_state`, `escapeHtml()`, delegated delete handler, always-on roster with status dots, frozen-turnout stats. |
| `index.html` | Token storage + `resume_session`, `escapeHtml()`, reconnect banner, percentage denominator aligned with host. |
| `guide.md` | Rewritten for `npm install` / `npm start`, plus the PIN and LAN-URL flow. |
| `package.json` | **New.** Pinned dependencies and start script. |
| `Event_History/` | Adds `_active_session.json` (live snapshot) and `.host-key.json` (PIN). Existing per-event files keep their current format, now timestamped on archive. |

**Compatibility:** existing JSON files in `Event_History/` remain readable — the new fields (`connected`, `voterId`, `turnout`) are additive, and the loader tolerates their absence. No data migration needed.

---

## 5. How I'd verify it

1. **Refresh mid-vote** — voter refreshes after voting, is returned to their session automatically, and the "already voted" state holds. Attempting a second vote is rejected.
2. **Double-vote attempt** — refresh repeatedly during VOTING; the tally must not move.
3. **Host refresh** — reload `/host` during VOTING; dashboard, PIN, and the full voter roster all return immediately.
4. **Server kill** — Ctrl+C mid-election, restart; event name, positions, nominees, and votes all restored. Voters reconnect without re-typing.
5. **Unauthorized host action** — from a voter console, `socket.emit('end_event')` must be rejected.
6. **Injection** — nominate `<img src=x onerror=alert(1)>`; it renders as literal text on both pages.
7. **Apostrophe** — nominate `O'Brien`; the Delete button works.
8. **Phantom vote** — `socket.emit('submit_vote', 'Nobody')`; rejected, totals unchanged.
9. **Turnout stability** — close a position, then have voters disconnect; the frozen numbers don't move.
10. **Percentage parity** — host and voter screens show identical percentages for the same position.
11. **Disk failure** — lock the JSON file and confirm the host sees a visible save warning.
12. **Multi-device** — two phones plus two desktop tabs through a full three-position election.

---

## 6. Decisions I'd like from you

Defaults are what I'll do if you just say "go."

1. **Host PIN** — *default: yes, 6-digit PIN stored in a file and printed at boot.* It's the only thing preventing any student on the Wi-Fi from ending your election. Costs you one typed code per browser. Say so if you'd rather skip it for a classroom demo.
2. **Voter identity fallback** — *default: token only.* A voter who switches to a different device or clears their browser data will re-join as a new person; the host sees a duplicate-name flag and can act on it. The alternative — letting anyone reclaim a session by typing a matching name — is an impersonation risk, so I'd avoid it.
3. **Part D extras** — *default: none.* Tell me if you want the QR code (D1) or CSV export (D3); both are small.
4. **Rewrite vs. patch** — *default: rewrite `server.js`, patch the two HTML files.* The identity change touches nearly every handler, so a clean rewrite is more reliable than layered edits. Your current `server.js` will be preserved as `server.legacy.js` so you can diff or roll back.

---

## 7. Summary

The single highest-value change is **A1** — persistent voter tokens. It fixes the refresh hassle you asked about, and closes a repeatable double-voting hole in the process. **A2** (snapshot restore) makes a server crash survivable, and **A3** (host PIN) stops anyone on the network from ending your election.

Everything else in Parts B and C rides along on the same pass because it touches the same code.

Nothing has been modified yet. Tell me which parts to build — or just approve the defaults in section 6.
