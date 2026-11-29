const express = require('express');
const { Server } = require('socket.io');
const http = require('http');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

const PORT = process.env.PORT || 3000;

// Load dashakams index (checks both ./data and ../data)
let dashakamIndex = [];
try {
  const localIndexPath = path.join(__dirname, 'data', 'dashakams_index.json');
  const parentIndexPath = path.join(__dirname, '..', 'data', 'dashakams_index.json');
  const indexPath = fs.existsSync(localIndexPath) ? localIndexPath : parentIndexPath;

  if (fs.existsSync(indexPath)) {
    dashakamIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    console.log(`[SERVER] Loaded ${dashakamIndex.length} dashakam metadata entries from ${indexPath}`);
  } else {
    console.warn("[SERVER] dashakams_index.json not found; using default 10 shlokas per dashakam.");
  }
} catch (err) {
  console.warn("[SERVER] Could not load dashakams_index.json:", err.message);
}

const connectedUsers = new Map();

let roomState = {
  currentStotra: "narayaneeyam",
  currentDashakam: 1,
  currentVerseIndex: 0,
  activeChanterIndex: 0,
  activeChanterId: null,
  shlokasPerTurn: 1,
  shlokasCompletedInTurn: 0,
  chanterQueue: [],
  isSessionStarted: false,
  allowManualUnmute: false,
  isPaused: false,
  playbackRate: 1.0,
  resetSpeedOnTurnEnd: true,
  includeCoordinatorInQueue: true
};

let lastSkipTimestamp = 0;

function syncQueueMembership(participant) {
  const shouldQueue =
    participant.role === 'chanter' ||
    (participant.role === 'coordinator' && roomState.includeCoordinatorInQueue);

  const existingIdx = roomState.chanterQueue.findIndex(
    c => c.socketId === participant.socketId || c.id === participant.id
  );

  if (shouldQueue) {
    if (existingIdx !== -1) {
      roomState.chanterQueue[existingIdx] = participant;
    } else {
      roomState.chanterQueue.push(participant);
    }
  } else if (existingIdx !== -1) {
    roomState.chanterQueue.splice(existingIdx, 1);
  }
}

function broadcastRoomState() {
  const queueLen = roomState.chanterQueue.length;
  if (queueLen > 0) {
    roomState.activeChanterIndex = ((Number(roomState.activeChanterIndex) % queueLen) + queueLen) % queueLen;
    roomState.activeChanterId = roomState.chanterQueue[roomState.activeChanterIndex].id;
  } else {
    roomState.activeChanterIndex = 0;
    roomState.activeChanterId = null;
  }

  console.log(
    `[SYNC] D${roomState.currentDashakam} V${roomState.currentVerseIndex + 1} | ` +
    `TurnProgress: ${roomState.shlokasCompletedInTurn}/${roomState.shlokasPerTurn} | ` +
    `Queue: [${roomState.chanterQueue.map(c => `${c.name}(${c.role})`).join(', ')}] | ` +
    `ActiveIndex: ${roomState.activeChanterIndex}`
  );

  io.emit('sync-state', roomState);
}

io.on('connection', (socket) => {
  console.log(`[PARTICIPANT JOINED] Socket ID: ${socket.id}`);

  socket.on('join-room', (userData = {}) => {
    const resolvedId = userData.id || `user_${socket.id}`;
    const participant = {
      ...userData,
      id: resolvedId,
      socketId: socket.id
    };

    connectedUsers.set(socket.id, participant);
    syncQueueMembership(participant);
    broadcastRoomState();
  });

  function stepVerseAndRotation(actionType) {
    const now = Date.now();
    if (now - lastSkipTimestamp < 600) {
      console.log(`[SERVER] Ignored duplicate ${actionType} within 600ms.`);
      return;
    }
    lastSkipTimestamp = now;

    roomState.shlokasCompletedInTurn++;
    roomState.currentVerseIndex++;

    const currentMeta = dashakamIndex.find(d => d.number === Number(roomState.currentDashakam));
    const maxShlokas = currentMeta ? currentMeta.shlokaCount : 10;

    if (roomState.currentVerseIndex >= maxShlokas) {
      if (Number(roomState.currentDashakam) < 100) {
        roomState.currentDashakam = Number(roomState.currentDashakam) + 1;
        roomState.currentVerseIndex = 0;
      } else {
        roomState.currentVerseIndex = maxShlokas - 1;
      }
    }

    const queueLen = roomState.chanterQueue.length;
    const perTurn = Math.max(1, Number(roomState.shlokasPerTurn) || 1);

    if (queueLen > 0 && roomState.shlokasCompletedInTurn >= perTurn) {
      roomState.shlokasCompletedInTurn = 0;
      roomState.activeChanterIndex = (Number(roomState.activeChanterIndex) + 1) % queueLen;

      if (roomState.resetSpeedOnTurnEnd) {
        roomState.playbackRate = 1.0;
        console.log(`[SERVER] Chanter turn ended. Playback speed reset to 1.0x`);
      }
    }

    broadcastRoomState();
  }

  socket.on('coord-action', (action) => {
    if (!action || !action.type) return;

    if (action.type === 'START_SESSION') {
      roomState.isSessionStarted = true;
      roomState.currentDashakam = Number(roomState.currentDashakam) || 1;
      roomState.currentVerseIndex = 0;
      roomState.activeChanterIndex = 0;
      roomState.shlokasCompletedInTurn = 0;
      roomState.playbackRate = 1.0;
      console.log(`[SERVER] Satsanga session started by coordinator.`);
      broadcastRoomState();
    }
    else if (action.type === 'ADVANCE_VERSE' || action.type === 'SKIP_VERSE') {
      stepVerseAndRotation(action.type);
    }
    else if (action.type === 'SET_SHLOKAS_PER_TURN') {
      roomState.shlokasPerTurn = Math.max(1, Number(action.count) || 1);
      roomState.shlokasCompletedInTurn = 0;
      console.log(`[SERVER] Shlokas per turn set to ${roomState.shlokasPerTurn}`);
      broadcastRoomState();
    }
    else if (action.type === 'SET_COORDINATOR_TURN') {
      roomState.includeCoordinatorInQueue = Boolean(action.include);
      for (const participant of connectedUsers.values()) {
        if (participant.role === 'coordinator') {
          syncQueueMembership(participant);
        }
      }
      console.log(`[SERVER] Include coordinator in queue: ${roomState.includeCoordinatorInQueue}`);
      broadcastRoomState();
    }
    else if (action.type === 'SET_DASHAKAM') {
      roomState.currentDashakam = Number(action.dashakam);
      roomState.currentVerseIndex = Number(action.shlokaIndex) || 0;
      roomState.shlokasCompletedInTurn = 0;
      broadcastRoomState();
    }
    else if (action.type === 'SET_PLAYBACK_SPEED') {
      roomState.playbackRate = Number(action.speed);
      console.log(`[SERVER] Playback speed updated to ${roomState.playbackRate}x`);
      broadcastRoomState();
    }
    else if (action.type === 'SET_SPEED_POLICY') {
      roomState.resetSpeedOnTurnEnd = Boolean(action.resetOnEnd);
      console.log(`[SERVER] Speed reset policy updated: Reset on turn end = ${roomState.resetSpeedOnTurnEnd}`);
      broadcastRoomState();
    }
    else if (action.type === 'JUMP_VERSE') {
      roomState.currentVerseIndex = Number(action.index);
      roomState.shlokasCompletedInTurn = 0;
      broadcastRoomState();
    }
  });

  socket.on('disconnect', () => {
    connectedUsers.delete(socket.id);
    const initialLength = roomState.chanterQueue.length;
    roomState.chanterQueue = roomState.chanterQueue.filter(c => c.socketId !== socket.id);
    if (roomState.chanterQueue.length !== initialLength) {
      if (roomState.activeChanterIndex >= roomState.chanterQueue.length) {
        roomState.activeChanterIndex = 0;
      }
      broadcastRoomState();
    }
  });
});

server.listen(PORT, () => {
  console.log(`Satsanga signaling server running successfully on http://localhost:${PORT}`);
});