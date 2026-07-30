const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Auto-create folder for saving JSON files
const dataFolder = path.join(__dirname, 'Event_History');
if (!fs.existsSync(dataFolder)) {
  fs.mkdirSync(dataFolder);
}

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'host.html')));

// --- STATE MANAGEMENT ---
let eventDetails = {
  name: "",
  positions: [], // { name: "Pres", nominees: [], votes: {}, isFinished: false }
  voters: {}, // { socketId: { firstName, lastName, votedPositions: [] } }
};

let appState = {
  phase: 1, // 1: IDLE, 2: NOMINATING, 4: VOTING, 8: FINISHED
  activePosition: ""
};

io.on('connection', (socket) => {
  socket.emit('sync_state', { state: appState, event: eventDetails });
  
  // -- VOTER ACTIONS --
  socket.on('join_voter', (data) => {
    eventDetails.voters[socket.id] = {
      firstName: data.firstName,
      lastName: data.lastName,
      votedPositions: []
    };
    io.emit('voter_update', eventDetails.voters);
    socket.emit('sync_state', { state: appState, event: eventDetails });
  });
  
  socket.on('submit_nomination', (nomineeName) => {
    if (appState.phase !== 2) return;
    const posIndex = eventDetails.positions.findIndex(p => p.name === appState.activePosition);
    if (posIndex > -1 && !eventDetails.positions[posIndex].nominees.includes(nomineeName)) {
      eventDetails.positions[posIndex].nominees.push(nomineeName);
      saveEventToFile();
      io.emit('sync_state', { state: appState, event: eventDetails });
    }
  });
  
  socket.on('submit_vote', (nominee) => {
    if (appState.phase !== 4 || !eventDetails.voters[socket.id]) return;
    
    let voter = eventDetails.voters[socket.id];
    if (voter.votedPositions.includes(appState.activePosition)) return;
    
    let position = eventDetails.positions.find(p => p.name === appState.activePosition);
    if (position) {
      position.votes[nominee] = (position.votes[nominee] || 0) + 1;
      voter.votedPositions.push(appState.activePosition);
      
      saveEventToFile();
      io.emit('sync_state', { state: appState, event: eventDetails });
      io.emit('voter_update', eventDetails.voters);
    }
  });
  
  // -- HOST ACTIONS --
  socket.on('create_event', (data) => {
    eventDetails.name = data.name;
    eventDetails.positions = data.positions.map(p => ({ name: p, nominees: [], votes: {}, isFinished: false }));
    appState.phase = 1;
    appState.activePosition = data.positions[0];
    
    saveEventToFile();
    io.emit('sync_state', { state: appState, event: eventDetails });
    socket.emit('voter_update', eventDetails.voters);
  });
  
  // NEW: Add a position mid-event
  socket.on('add_position', (posName) => {
    if (posName && !eventDetails.positions.some(p => p.name === posName)) {
      eventDetails.positions.push({ name: posName, nominees: [], votes: {}, isFinished: false });
      saveEventToFile();
      io.emit('sync_state', { state: appState, event: eventDetails });
    }
  });
  
  socket.on('change_state', (data) => {
    appState.phase = data.phase;
    if (appState.phase === 8) {
      let pos = eventDetails.positions.find(p => p.name === data.position);
      if (pos) pos.isFinished = true;
    } else {
      appState.activePosition = data.position;
    }
    saveEventToFile();
    io.emit('sync_state', { state: appState, event: eventDetails });
  });
  
  socket.on('delete_nominee', (nomineeName) => {
    let position = eventDetails.positions.find(p => p.name === appState.activePosition);
    if (position) {
      position.nominees = position.nominees.filter(n => n !== nomineeName);
      delete position.votes[nomineeName];
      saveEventToFile();
      io.emit('sync_state', { state: appState, event: eventDetails });
    }
  });
  
  socket.on('reset_position', (posName) => {
    let position = eventDetails.positions.find(p => p.name === posName);
    if (position) {
      position.nominees = [];
      position.votes = {};
      position.isFinished = false;
      for (let id in eventDetails.voters) {
        eventDetails.voters[id].votedPositions = eventDetails.voters[id].votedPositions.filter(p => p !== posName);
      }
      appState.activePosition = posName;
      appState.phase = 1;
      saveEventToFile();
      io.emit('sync_state', { state: appState, event: eventDetails });
      io.emit('voter_update', eventDetails.voters);
    }
  });
  
  // NEW: End entire event
  socket.on('end_event', () => {
    saveEventToFile(); // Final save
    io.emit('event_ended'); // Tell all clients to reset
    
    // Reset server memory for a fresh start
    eventDetails = { name: "", positions: [], voters: {} };
    appState = { phase: 1, activePosition: "" };
  });
  
  socket.on('disconnect', () => {
    if (eventDetails.voters[socket.id]) {
      delete eventDetails.voters[socket.id];
      io.emit('voter_update', eventDetails.voters);
    }
  });
});

function saveEventToFile() {
  if (!eventDetails.name) return;
  try {
    const safeName = eventDetails.name.replace(/[^a-z0-9 _-]/gi, '');
    const filePath = path.join(dataFolder, `${safeName}.json`);
    fs.writeFileSync(filePath, JSON.stringify(eventDetails, null, 2));
  } catch (err) {}
}

server.listen(3000, () => console.log('Server listening on port 3000'));