const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const app = express();
const certPath = path.join(__dirname, 'certs', 'cert.pem');
const keyPath = path.join(__dirname, 'certs', 'key.pem');
// On cloud hosts (Render/Railway), SSL is handled by the platform proxy, so run HTTP internally
const isCloud = Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.PORT);
const useHttps = !isCloud && fs.existsSync(certPath) && fs.existsSync(keyPath);

const server = useHttps
  ? https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, app)
  : http.createServer(app);

const io = new Server(server, {
  cors: { origin: '*' }
});

const PORT = process.env.PORT || 3050;

function getLanIp() {
  const nets = os.networkInterfaces();
  const candidates = [];

  for (const name of Object.keys(nets)) {
    const lower = name.toLowerCase();
    // Skip VPN / Virtual adapters (e.g., CatoNetworks, vEthernet, VirtualBox, WSL)
    if (lower.includes('cato') || lower.includes('vpn') || lower.includes('virtual') || lower.includes('wsl') || lower.includes('docker')) {
      continue;
    }
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        candidates.push({ name: lower, address: net.address });
      }
    }
  }

  // Prefer Wi-Fi or 192.168.x.x first
  const wifi = candidates.find(c => c.name.includes('wi-fi') || c.name.includes('wifi') || c.address.startsWith('192.168.'));
  if (wifi) return wifi.address;
  if (candidates.length > 0) return candidates[0].address;
  return 'localhost';
}

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

function resolvePage(filename) {
  const inPublic = path.join(__dirname, 'public', filename);
  if (fs.existsSync(inPublic)) return inPublic;
  const inRoot = path.join(__dirname, filename);
  if (fs.existsSync(inRoot)) return inRoot;
  console.error(`Missing ${filename}. Files in __dirname:`, fs.readdirSync(__dirname));
  return inPublic;
}

app.get('/', (req, res) => {
  res.sendFile(resolvePage('host.html'));
});

app.get('/host', (req, res) => {
  res.sendFile(resolvePage('host.html'));
});

app.get('/join', (req, res) => {
  res.sendFile(resolvePage('join.html'));
});

app.get('/join/:roomId', (req, res) => {
  res.sendFile(resolvePage('join.html'));
});

app.get('/api/info', (req, res) => {
  res.json({
    protocol: useHttps ? 'https' : 'http',
    lanIp: getLanIp(),
    port: PORT
  });
});

app.get('/api/qr', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) {
    return res.status(400).json({ error: 'Missing url parameter' });
  }
  try {
    const dataUrl = await QRCode.toDataURL(targetUrl, {
      width: 320,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' }
    });
    res.json({ dataUrl });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate QR code' });
  }
});

// Room state store (in-memory for Sweet & Short simplicity)
const rooms = new Map();

function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      roomId,
      hostId: null,
      mode: 'operator', // 'operator' (Raise Hand -> Allow) | 'auto' (First-come lock)
      activeSpeaker: null, // { id, name, location }
      queue: [], // [{ id, name, location, requestedAt }]
      participants: new Map() // socketId -> { id, name, location, wantsListen }
    });
  }
  return rooms.get(roomId);
}

function serializeRoomState(room) {
  return {
    roomId: room.roomId,
    hasHost: Boolean(room.hostId),
    mode: room.mode,
    activeSpeaker: room.activeSpeaker,
    queue: room.queue,
    participantCount: room.participants.size,
    participants: Array.from(room.participants.values())
  };
}

function broadcastRoomState(room) {
  io.to(room.roomId).emit('room-state', serializeRoomState(room));
}

io.on('connection', (socket) => {
  socket.on('host-join', ({ roomId = 'main' } = {}) => {
    const room = getOrCreateRoom(roomId);
    room.hostId = socket.id;
    socket.data.roomId = roomId;
    socket.data.role = 'host';
    socket.join(roomId);

    socket.emit('room-state', serializeRoomState(room));
  });

  socket.on('audience-join', ({ roomId = 'main', name = 'Guest', location = 'offline', wantsListen = false } = {}) => {
    const cleanName = String(name).trim().slice(0, 40) || 'Guest';
    const room = getOrCreateRoom(roomId);

    socket.data.roomId = roomId;
    socket.data.role = 'audience';
    socket.join(roomId);

    const participant = {
      id: socket.id,
      name: cleanName,
      location: location === 'online' ? 'online' : 'offline',
      wantsListen: Boolean(wantsListen)
    };
    room.participants.set(socket.id, participant);

    broadcastRoomState(room);

    // Ask host to stream speaker audio if this participant wants to listen (e.g. online audience)
    if (participant.wantsListen && room.hostId) {
      io.to(room.hostId).emit('listener-joined', { listenerId: socket.id, name: cleanName });
    }
  });

  socket.on('audience-toggle-listen', ({ roomId = 'main', wantsListen = false } = {}) => {
    const room = rooms.get(roomId);
    if (!room) return;
    const p = room.participants.get(socket.id);
    if (!p) return;
    p.wantsListen = Boolean(wantsListen);
    if (p.wantsListen && room.hostId) {
      io.to(room.hostId).emit('listener-joined', { listenerId: socket.id, name: p.name });
    } else if (!p.wantsListen && room.hostId) {
      io.to(room.hostId).emit('listener-left', { listenerId: socket.id });
    }
  });

  socket.on('host-set-mode', ({ roomId = 'main', mode } = {}) => {
    const room = rooms.get(roomId);
    if (!room || room.hostId !== socket.id) return;
    if (mode === 'operator' || mode === 'auto') {
      room.mode = mode;
      broadcastRoomState(room);
    }
  });

  socket.on('audience-request-speak', ({ roomId = 'main' } = {}) => {
    const room = rooms.get(roomId);
    if (!room) return;
    const participant = room.participants.get(socket.id);
    if (!participant) return;

    // Already speaking
    if (room.activeSpeaker && room.activeSpeaker.id === socket.id) {
      return;
    }

    // If auto mode & no active speaker -> grant immediately and lock everyone else
    if (room.mode === 'auto' && !room.activeSpeaker) {
      room.activeSpeaker = {
        id: participant.id,
        name: participant.name,
        location: participant.location
      };
      room.queue = room.queue.filter((q) => q.id !== socket.id);
      io.to(socket.id).emit('speak-granted', { hostId: room.hostId });
      if (room.hostId) {
        io.to(room.hostId).emit('speaker-started', room.activeSpeaker);
      }
      broadcastRoomState(room);
      return;
    }

    // Otherwise add to queue if not already queued
    if (!room.queue.some((q) => q.id === socket.id)) {
      room.queue.push({
        id: participant.id,
        name: participant.name,
        location: participant.location,
        requestedAt: Date.now()
      });
      if (room.hostId) {
        io.to(room.hostId).emit('hand-raised', {
          id: participant.id,
          name: participant.name,
          location: participant.location
        });
      }
      broadcastRoomState(room);
    }
  });

  socket.on('audience-cancel-request', ({ roomId = 'main' } = {}) => {
    const room = rooms.get(roomId);
    if (!room) return;
    room.queue = room.queue.filter((q) => q.id !== socket.id);
    broadcastRoomState(room);
  });

  socket.on('audience-done-speaking', ({ roomId = 'main' } = {}) => {
    const room = rooms.get(roomId);
    if (!room) return;
    if (room.activeSpeaker && room.activeSpeaker.id === socket.id) {
      const ended = room.activeSpeaker;
      room.activeSpeaker = null;
      if (room.hostId) {
        io.to(room.hostId).emit('speaker-ended', ended);
      }
      broadcastRoomState(room);
    }
  });

  socket.on('host-allow-speaker', ({ roomId = 'main', targetId } = {}) => {
    const room = rooms.get(roomId);
    if (!room || room.hostId !== socket.id) return;
    const participant = room.participants.get(targetId);
    if (!participant) return;

    // Revoke previous active speaker if any
    if (room.activeSpeaker && room.activeSpeaker.id !== targetId) {
      io.to(room.activeSpeaker.id).emit('speak-revoked');
      io.to(room.hostId).emit('speaker-ended', room.activeSpeaker);
    }

    room.queue = room.queue.filter((q) => q.id !== targetId);
    room.activeSpeaker = {
      id: participant.id,
      name: participant.name,
      location: participant.location
    };

    io.to(targetId).emit('speak-granted', { hostId: room.hostId });
    io.to(room.hostId).emit('speaker-started', room.activeSpeaker);
    broadcastRoomState(room);
  });

  socket.on('host-skip-queue', ({ roomId = 'main', targetId } = {}) => {
    const room = rooms.get(roomId);
    if (!room || room.hostId !== socket.id) return;
    room.queue = room.queue.filter((q) => q.id !== targetId);
    io.to(targetId).emit('request-skipped');
    broadcastRoomState(room);
  });

  socket.on('host-end-speaker', ({ roomId = 'main' } = {}) => {
    const room = rooms.get(roomId);
    if (!room || room.hostId !== socket.id) return;
    if (room.activeSpeaker) {
      const ended = room.activeSpeaker;
      io.to(ended.id).emit('speak-revoked');
      room.activeSpeaker = null;
      io.to(room.hostId).emit('speaker-ended', ended);
      broadcastRoomState(room);
    }
  });

  socket.on('webrtc-signal', ({ targetId, signal, purpose } = {}) => {
    if (!targetId || !signal) return;
    io.to(targetId).emit('webrtc-signal', {
      fromId: socket.id,
      signal,
      purpose
    });
  });

  socket.on('disconnect', () => {
    const { roomId, role } = socket.data;
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);

    if (role === 'host' && room.hostId === socket.id) {
      room.hostId = null;
      if (room.activeSpeaker) {
        io.to(room.activeSpeaker.id).emit('speak-revoked');
        room.activeSpeaker = null;
      }
      broadcastRoomState(room);
      return;
    }

    if (role === 'audience') {
      room.participants.delete(socket.id);
      room.queue = room.queue.filter((q) => q.id !== socket.id);
      if (room.activeSpeaker && room.activeSpeaker.id === socket.id) {
        const ended = room.activeSpeaker;
        room.activeSpeaker = null;
        if (room.hostId) {
          io.to(room.hostId).emit('speaker-ended', ended);
        }
      }
      if (room.hostId) {
        io.to(room.hostId).emit('listener-left', { listenerId: socket.id });
      }
      broadcastRoomState(room);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const proto = useHttps ? 'https' : 'http';
  const lanIp = getLanIp();
  console.log(`\nMeet Rec Studio running (${proto.toUpperCase()})!`);
  console.log(`  Laptop Host URL : ${proto}://localhost:${PORT}/host`);
  console.log(`  Phone Join URL  : ${proto}://${lanIp}:${PORT}/join\n`);
});
