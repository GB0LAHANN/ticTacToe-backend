const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' } // tighten for production
});

const PORT = process.env.PORT || 3000;

io.on('connection', (socket) => {
  console.log(`Connected: ${socket.id}`);

  // --- Create a room (host) ---
  socket.on('create room', (roomName) => {
    socket.join(roomName);
    socket.data.room = roomName;
    socket.data.player = 'X';
    socket.to(roomName).emit('opponent joined');
    socket.emit('room ready', { room: roomName, player: 'X' });
  });

  // --- Join an existing room (guest) ---
  socket.on('join room', (roomName) => {
    const room = io.sockets.adapter.rooms.get(roomName);
    if (!room || room.size >= 2) {
      socket.emit('room full');
      return;
    }
    socket.join(roomName);
    socket.data.room = roomName;
    socket.data.player = 'O';
    socket.to(roomName).emit('opponent joined');
    socket.emit('room ready', { room: roomName, player: 'O' });
  });

  // --- Relay a move to the other player in the room ---
  socket.on('move', (data) => {
    // data = { row, col, player }
    socket.to(socket.data.room).emit('move', data);
  });

  // --- Notify opponent of disconnect ---
  socket.on('disconnect', () => {
    if (socket.data.room) {
      socket.to(socket.data.room).emit('opponent left');
    }
    console.log(`Disconnected: ${socket.id}`);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});   