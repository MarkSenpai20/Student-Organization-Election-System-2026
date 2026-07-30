# Student Organization Election — Setup & Event-Day Guide

## Prerequisites

Install **Node.js** (version 18 or newer) from [https://nodejs.org](https://nodejs.org).

## First-time setup

Open a terminal **in this folder** and run this once:

```bash
npm install
```

## Starting the server

```bash
npm start
```

You'll see something like this:

```
==================================================
  STUDENT ORGANIZATION ELECTION SYSTEM
==================================================
  Voters       : http://192.168.1.14:3000
  Host Control : http://192.168.1.14:3000/host
  Host PIN     : 418302
--------------------------------------------------
  On this PC   : http://localhost:3000
==================================================
```

**Keep this window open for the whole event.** Everything you need is on screen —
you no longer have to look up your IP address by hand.

---

# Choose your voting mode

When you create an event you pick one of two modes.

## 🎤 Live Voting

Use when everyone has a device and you want to run the election as a live meeting.

- Voters nominate candidates on the spot
- You run **one position at a time**: Open Nominations → Start Voting → End Voting
- Everyone votes together in real time

## 📋 Static Ballot — *for the computer-lab rotation*

Use when you don't have enough computers for everyone at once.

- You collect who wants to run **beforehand** (per section / year level) and type
  the list into the system
- Each student votes for **all positions in one sitting**
- After they submit, the station **resets automatically for the next student**
- Classes take turns entering the lab

This is the mode to use when a whole class comes in, votes, leaves, and the next
class takes the same computers.

---

# Running a Static Ballot election

### 1. Create the event
Pick **📋 Static Ballot**, enter the event name and the positions.

### 2. Enter the candidates you collected

In **📋 Declared Candidates**, each position has an **+ Add Candidate** button.

| Field | Required? |
|---|---|
| Full Name | **Required** |
| Section / Year Level | Optional |
| Motto / Tagline | Optional |
| 1x1 ID Picture | Optional |

Candidates without a photo show their initials instead, so you can leave photos out
entirely if you're short on time.

**⇪ Bulk Add** is the fastest way to enter a list. Paste one candidate per line:

```
Maria Cruz | BSIT 2-A | Serve with honor, lead with heart.
Juan Dela Cruz | BSIT 2-B
Ana Reyes
```

Section and motto are optional — just leave them off. You can attach photos
afterwards with each candidate's **Edit** button.

### 3. Open the ballot
Press **▶ Open Ballot**. Candidate editing locks automatically while voting is open
so nobody can change the ballot mid-election.

### 4. Run the classes through the lab

At each station a student:
1. Types their name and signs in
2. Sees every position on one page, with each candidate's photo, section and motto
3. Picks one candidate per position (or **Abstain**)
4. Reviews their choices, then submits
5. Gets a **✅ Vote Recorded** screen with a **Next Voter →** button

The station returns to the sign-in screen automatically after 25 seconds, or
immediately when **Next Voter →** is pressed. The next student just sits down and
signs in.

Watch the top of your dashboard for live counts: **Registered**, **Completed
Ballot**, and **At a Station**.

> **⏸ Pause & Edit** stops voting temporarily if you need to correct a candidate
> between classes. Press **▶ Open Ballot** again to resume.

### 5. Close and publish
**⏹ Close Ballot & Show Results** locks in every position and publishes the
results to everyone. **🏆 Elected Officers** shows the winners.

### 6. Finish
**🛑 End Event** archives the final results and clears the system.

---

# Running a Live Voting election

1. Create the event with **🎤 Live Voting** selected.
2. For each position, in order:
   - **📖 Open Nominations** — voters submit names. Remove any inappropriate
     entries from the Nominee Management list.
   - **🗳️ Start Voting** — voters pick one candidate.
   - **🏁 End Voting** — locks the result and freezes the turnout numbers.
   - Pick the next position from the **Currently Managing** dropdown.
3. **🛑 End Event** when finished.

---

## If something goes wrong

| Situation | What happens |
|---|---|
| **A voter refreshes the page** | They return to their session automatically. Their name and their votes are remembered — and they cannot vote twice. |
| **A voter's phone locks or drops Wi-Fi** | They stay on the roster, greyed out as "Away", and reconnect on their own. |
| **You refresh the host page** | You come straight back to the dashboard with the full roster intact. The PIN is remembered. |
| **The server crashes or you close the terminal** | Run `npm start` again. The event, candidates, photos and votes are all restored from disk. Voters reconnect automatically. |
| **A student walks away without pressing Next Voter** | The station resets by itself after 25 seconds. |
| **A save-to-disk warning appears** | Results are still safe in memory. Press **💾 Export JSON** immediately as a backup, then check the folder isn't locked (OneDrive sync can do this). |
| **You need to re-run one position** | **⚠️ Re-Elect** clears that position's votes. In Static mode your declared candidate list is **kept**; in Live mode nominations start over. |

## Folders

| Folder / file | Purpose |
|---|---|
| `Event_History/_active_session.json` | Live snapshot used to recover from a crash. Deleted when you End Event. |
| `Event_History/<Event Name>.json` | Running copy of the current election. |
| `Event_History/<Event Name>_2026-07-30_1432.json` | Permanent timestamped archive with a readable results summary, written when you End Event. |
| `Event_History/.host-key.json` | Your Host PIN. Delete this file to generate a new PIN on the next start. |
| `Candidate_Photos/` | Candidate ID pictures. Automatically shrunk to 400px before saving. |

## Notes

- **Host PIN:** without it, anyone on the Wi-Fi could open `/host` and end your
  election. The PIN stays the same across restarts so a crash can't lock you out.
- **Changing the port:** `PORT=8080 npm start` (or `$env:PORT=8080; npm start` in
  PowerShell).
- **Abstaining** is recorded as a decision, not a vote — the percentages are
  calculated from votes actually cast, so an abstention lowers the total rather
  than counting for anyone.
