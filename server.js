const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);

function normalizeOrigin(value) {
  return value.trim().replace(/\/+$/, '').toLowerCase();
}

const parsedOrigins = (process.env.CLIENT_ORIGIN || '')
  .split(',')
  .map(normalizeOrigin)
  .filter(Boolean);

const allowAllOrigins =
  parsedOrigins.length === 0 || parsedOrigins.includes('*');

function checkCorsOrigin(requestOrigin, callback) {
  // Allow non-browser requests (e.g., Fly.io health checks, curl) or wildcard mode
  if (!requestOrigin || allowAllOrigins) {
    callback(null, true);
    return;
  }

  if (parsedOrigins.includes(normalizeOrigin(requestOrigin))) {
    callback(null, true);
    return;
  }

  console.warn(
    `[CORS] Blocked origin "${requestOrigin}". Allowed: ${parsedOrigins.join(', ')}`
  );
  callback(new Error('Not allowed by CORS'));
}

// Apply CORS headers to Express HTTP routes (such as /health) as well
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (allowAllOrigins) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && parsedOrigins.includes(normalizeOrigin(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

const io = new Server(server, {
  cors: {
    origin: checkCorsOrigin,
    methods: ['GET', 'POST'],
  },
});

app.get(['/', '/health'], (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

const DEFAULT_PORT = process.env.FLY_APP_NAME ? 8080 : 3000;
const PORT = Number(process.env.PORT) || DEFAULT_PORT;
const WIN_SCORE = 3;

const emptyBoard = () => Array(9).fill("");

const winningLines = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

function calculateWinner(squares) {
  for (const line of winningLines) {
    const [a, b, c] = line;
    if (squares[a] && squares[a] === squares[b] && squares[a] === squares[c]) {
      return squares[a];
    }
  }
  return null;
}

function createRoomState(roomName, duration) {
  return {
    name: roomName,
    duration,
    players: {}, // 'X' -> socket.id, 'O' -> socket.id
    board: emptyBoard(),
    turn: 'X',
    scores: { X: 0, O: 0, draws: 0 },
    roundNumber: 1,
    roundFinished: false,
    winner: null,
    timeUp: false,
  };
}

const rooms = new Map(); // roomName -> state
const socketRoom = new Map(); // socket.id -> roomName

function getRoom(socket) {
  const roomName = socketRoom.get(socket.id);
  return roomName ? rooms.get(roomName) : null;
}

function getPlayer(socket, room) {
  for (const [player, id] of Object.entries(room.players)) {
    if (id === socket.id) return player;
  }
  return null;
}

function broadcastState(room) {
  const data = {
    board: room.board,
    turn: room.turn,
    scores: room.scores,
    roundFinished: room.roundFinished,
    winner: room.winner,
    timeUp: room.timeUp,
    roundNumber: room.roundNumber,
    duration: room.duration,
  };
  io.to(room.name).emit('game-state', data);
}


function resetRound(room, nextRound = false) {
  room.board = emptyBoard();
  room.roundFinished = false;
  room.winner = null;
  room.timeUp = false;

  if (nextRound) {
    room.roundNumber += 1;

    // Alternate the starting player every round
    room.turn = room.roundNumber % 2 === 0 ? 'O' : 'X';
  }
}


io.on('connection', (socket) => {
  console.log(`Connected: ${socket.id}`);

  // --- Create a room (host becomes X) ---
  socket.on('create-room', ({ roomName, duration } = {}) => {
    const name = (roomName || '').trim();

    if (!name) {
      socket.emit('room-error', 'Please enter a room name.');
      return;
    }
    if (rooms.has(name)) {
      socket.emit('room-error', 'That room already exists.');
      return;
    }

    const room = createRoomState(name, duration || 120);
    rooms.set(name, room);
    socketRoom.set(socket.id, name);

    socket.data.room = name;
    socket.data.player = 'X';
    room.players.X = socket.id;

    socket.join(name);
    socket.emit('room-ready', { room: name, player: 'X' });
  });

  // --- Join an existing room (guest becomes O) ---
  socket.on('join-room', ({ roomName } = {}) => {
    const name = (roomName || '').trim();
    const room = rooms.get(name);

    if (!room) {
      socket.emit('room-error', 'Room not found.');
      return;
    }
    if (room.players.O) {
      socket.emit('room-error', 'Room is full.');
      return;
    }

    socketRoom.set(socket.id, name);
    socket.data.room = name;
    socket.data.player = 'O';
    room.players.O = socket.id;

    socket.join(name);
    socket.emit('room-ready', { room: name, player: 'O' });

    // Both players are in — start the game for everyone in the room
    io.to(name).emit('game-start', { duration: room.duration });
    broadcastState(room);
  });

  // --- A player makes a move ---
  socket.on('make-move', ({ index } = {}) => {
    const room = getRoom(socket);
    if (!room) return;

    const player = getPlayer(socket, room);
    if (!player) return;
    if (room.roundFinished || room.winner) return;
    if (player !== room.turn) return;
    if (index < 0 || index > 8 || room.board[index] !== '') return;

    room.board[index] = player;

    const winner = calculateWinner(room.board);
    const isDraw = !winner && room.board.every((cell) => cell !== '');

    if (winner) {
      room.scores[winner] += 1;
      room.winner = winner;
      room.roundFinished = true;
    } else if (isDraw) {
      room.scores.draws += 1;
      room.roundFinished = true;
    } else {
      room.turn = player === 'X' ? 'O' : 'X';
    }

    broadcastState(room);
  });

  // --- Both players agree to start the next round ---
  socket.on('next-round', () => {
    const room = getRoom(socket);
    if (!room || !room.roundFinished) return;

    // Only advance once both players have requested it
    room[`nextReady_${socket.id}`] = true;
    const readyCount = Object.keys(room.players).filter(
      (p) => room[`nextReady_${room.players[p]}`]
    ).length;

    if (readyCount < 2) return;

    for (const p of Object.keys(room.players)) {
      delete room[`nextReady_${room.players[p]}`];
    }

    resetRound(room, true);
    broadcastState(room);
  });

  // --- Time ran out on the round ---
  socket.on('time-up', () => {
    const room = getRoom(socket);
    if (!room || room.roundFinished) return;

    room.timeUp = true;
    room.roundFinished = true;

    broadcastState(room);
  });

  // --- Reset all scores ---
  socket.on('reset-scores', () => {
    const room = getRoom(socket);
    if (!room) return;

    room.scores = { X: 0, O: 0, draws: 0 };
    resetRound(room);

    broadcastState(room);
  });

  // --- Disconnect ---
  socket.on('disconnect', () => {
    const roomName = socketRoom.get(socket.id);
    if (roomName) {
      const room = rooms.get(roomName);
      if (room) {
        for (const p of Object.keys(room.players)) {
          if (room.players[p] === socket.id) delete room.players[p];
          delete room[`nextReady_${socket.id}`];
        }

        if (Object.keys(room.players).length === 0) {
          rooms.delete(roomName);
        } else {
          socket.to(roomName).emit('opponent-left');
        }
      }
    }

    socketRoom.delete(socket.id);
    console.log(`Disconnected: ${socket.id}`);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const corsSummary = allowAllOrigins ? '*' : parsedOrigins.join(', ');
  console.log(`Server running on port ${PORT} (CORS allowed origins: ${corsSummary})`);
});
