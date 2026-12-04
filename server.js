const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 5e7
});

app.use(express.static('public'));

const salas = {};

function generarCodigoSala() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let codigo = '';
  for (let i = 0; i < 4; i++) {
    codigo += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return salas[codigo] ? generarCodigoSala() : codigo;
}

function emitirListaConectados(codigo) {
  const sala = salas[codigo];
  if (!sala) return;
  const lista = [];
  sala.autorizados.forEach((id) => {
    const s = io.sockets.sockets.get(id);
    if (s) {
      lista.push({
        id,
        nombre: s.data.nombre,
        esAdmin: id === sala.adminId
      });
    }
  });
  io.to(codigo).emit('actualizar_conectados', lista);
}

io.on('connection', (socket) => {
  socket.on('ping_reloj', (clientTime) => {
    socket.emit('pong_reloj', {
      clientTime,
      serverTime: Date.now()    });
  });

  socket.on('crear_sala', ({ nombre, clave }) => {
    const clavesPermitidas = (process.env.CLAVE_ADMIN || '')
      .split(',')
      .map(c => c.trim())
      .filter(Boolean);

    if (clavesPermitidas.length > 0 && !clavesPermitidas.includes((clave || '').trim())) {
      socket.emit('error_sala', 'Clave de anfitrión incorrecta.');
      return;
    }

    const codigo = generarCodigoSala();
    const nombreFinal = (nombre || '').trim() || 'Anfitrión';

    salas[codigo] = {
      adminId: socket.id,
      pendientes: {},
      autorizados: new Set([socket.id]),
      archivoActual: null,
      estadoActual: {
        reproduciendo: false,
        tiempo: 0,
        timestamp: Date.now(),
        djId: socket.id,
        djNombre: nombreFinal,
        cancionActual: null
      }
    };

    socket.join(codigo);
    socket.data.sala = codigo;
    socket.data.nombre = nombreFinal;

    socket.emit('acceso_concedido', {
      codigo,
      esAdmin: true,
      estado: salas[codigo].estadoActual
    });
    emitirListaConectados(codigo);
  });


  socket.on('unirse_sala', ({ codigo, nombre }) => {
    const cod = (codigo || '').toUpperCase().trim();
    const sala = salas[cod];

    if (!sala) {
      socket.emit('error_sala', 'La sala no existe o ya terminó.');
      return;
    }

    const nombreFinal = (nombre || '').trim() || 'Invitado ' + socket.id.slice(0, 4);
    socket.data.sala = cod;
    socket.data.nombre = nombreFinal;

    sala.pendientes[socket.id] = nombreFinal;
    socket.emit('en_sala_espera', { codigo: cod });
    io.to(sala.adminId).emit('actualizar_pendientes', sala.pendientes);
  });
  socket.on('responder_acceso', ({ targetId, aceptar }) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || socket.id !== sala.adminId) return;

    delete sala.pendientes[targetId];
    io.to(sala.adminId).emit('actualizar_pendientes', sala.pendientes);

    const targetSocket = io.sockets.sockets.get(targetId);
    if (!targetSocket) return;

    if (aceptar) {
      sala.autorizados.add(targetId);
      targetSocket.join(cod);
      targetSocket.emit('acceso_concedido', {
        codigo: cod,
        esAdmin: false,
        estado: sala.estadoActual
      });

      if (sala.archivoActual) {
        targetSocket.emit('cargar_cancion', sala.archivoActual);
      }

      emitirListaConectados(cod);
    } else {
      targetSocket.emit('acceso_rechazado');
    }
  });

  socket.on('expulsar_usuario', (targetId) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || socket.id !== sala.adminId || targetId === sala.adminId) return;

    const targetSocket = io.sockets.sockets.get(targetId);
    if (targetSocket) {
      sala.autorizados.delete(targetId);
      targetSocket.leave(cod);
      targetSocket.emit('expulsado');
      emitirListaConectados(cod);
    }
  });

  socket.on('pedir_dj', () => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || !sala.autorizados.has(socket.id)) return;

    sala.estadoActual.djId = socket.id;
    sala.estadoActual.djNombre = socket.data.nombre;
    sala.estadoActual.reproduciendo = false;
    sala.estadoActual.tiempo = 0;

    io.to(cod).emit('cambio_dj', {
      djId: sala.estadoActual.djId,
      djNombre: sala.estadoActual.djNombre
    });
  });

  socket.on('nueva_cancion', (datos) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || socket.id !== sala.estadoActual.djId) return;

    sala.estadoActual.reproduciendo = false;
    sala.estadoActual.tiempo = 0;
    sala.estadoActual.cancionActual = datos.nombreCancion;
    sala.archivoActual = datos;

    socket.to(cod).emit('cargar_cancion', datos);
  });

  socket.on('control', (datos) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || socket.id !== sala.estadoActual.djId) return;

    sala.estadoActual.reproduciendo = datos.reproduciendo;
    sala.estadoActual.tiempo = datos.tiempo;
    sala.estadoActual.timestamp = Date.now();

    socket.to(cod).emit('sincronizar', sala.estadoActual);
  });

  socket.on('disconnect', () => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala) return;

    sala.autorizados.delete(socket.id);
    if (sala.pendientes[socket.id]) {
      delete sala.pendientes[socket.id];
      io.to(sala.adminId).emit('actualizar_pendientes', sala.pendientes);
    }

    if (socket.id === sala.adminId) {
      io.to(cod).emit('sala_cerrada');
      delete salas[cod];
      return;
    }

    if (socket.id === sala.estadoActual.djId) {
      sala.estadoActual.djId = null;
      sala.estadoActual.djNombre = 'Nadie (libre)';
      sala.estadoActual.reproduciendo = false;
      io.to(cod).emit('cambio_dj', { djId: null, djNombre: sala.estadoActual.djNombre });
    }

    emitirListaConectados(cod);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log('JuntaSound v3.1 listo en el puerto ' + PORT);
});

