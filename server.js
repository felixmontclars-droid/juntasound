const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 5e7
});

app.use(express.static('public'));

const salas = {};
const DURACION_DEMO_MS = 7 * 60 * 1000;

function obtenerSecretoFirma() {
  const base = (process.env.CLAVE_ADMIN || 'JUNTASOUND_SECRET').split(',')[0].trim();
  return crypto.createHash('sha256').update(base + '_RENT_V4').digest('hex');
}

function generarCodigoAlquiler(horas) {
  const expiraMs = Date.now() + Number(horas) * 60 * 60 * 1000;
  const expiraSeg = Math.floor(expiraMs / 1000);
  const base36 = expiraSeg.toString(36).toUpperCase();
  const firma = crypto
    .createHmac('sha256', obtenerSecretoFirma())
    .update(base36)
    .digest('hex')
    .slice(0, 6)
    .toUpperCase();
  return `JS-${base36}-${firma}`;
}

function validarClaveAcceso(claveIngresada) {
  const limpia = (claveIngresada || '').trim();
  const entradas = (process.env.CLAVE_ADMIN || '')
    .split(',')
    .map(c => c.trim())
    .filter(Boolean);

  if (entradas.length === 0) {
    return { valida: true, esMaestra: true, expiraEn: null };
  }

  const claveMaestra = entradas[0].split('|')[0].trim();
  if (limpia === claveMaestra) {
    return { valida: true, esMaestra: true, expiraEn: null };
  }

  const upper = limpia.toUpperCase();
  if (upper.startsWith('JS-')) {
    const partes = upper.split('-');
    if (partes.length === 3) {
      const [, base36, firma] = partes;
      const esperada = crypto
        .createHmac('sha256', obtenerSecretoFirma())
        .update(base36)
        .digest('hex')
        .slice(0, 6)
        .toUpperCase();

      if (firma === esperada) {
        const expiraMs = parseInt(base36, 36) * 1000;
        if (Date.now() < expiraMs) {
          return { valida: true, esMaestra: false, expiraEn: expiraMs };
        }
        return { valida: false, motivo: 'Este código de alquiler ya venció. Contacta a Félix (+591 79022024).' };
      }
    }
  }

  for (let i = 1; i < entradas.length; i++) {
    const [claveItem, fechaLimite] = entradas[i].split('|').map(s => s.trim());
    if (limpia === claveItem) {
      if (fechaLimite) {
        const limiteMs = new Date(fechaLimite + 'T23:59:59-04:00').getTime();
        if (!isNaN(limiteMs) && Date.now() > limiteMs) {
          return { valida: false, motivo: 'Tu alquiler venció el ' + fechaLimite + '. Contacta a Félix (+591 79022024).' };
        }
        return { valida: true, esMaestra: false, expiraEn: limiteMs };
      }
      return { valida: true, esMaestra: false, expiraEn: null };
    }
  }

  return { valida: false, motivo: 'Clave de anfitrión incorrecta o vencida.' };
}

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

function emitirJukebox(codigo) {
  const sala = salas[codigo];
  if (!sala) return;
  const listaOrdenada = [...sala.jukebox]
    .sort((a, b) => b.votos.length - a.votos.length || a.creado - b.creado)
    .map(item => ({
      id: item.id,
      videoId: item.videoId,
      titulo: item.titulo,
      sugeridoPor: item.sugeridoPor,
      votosCount: item.votos.length,
      votantes: item.votos
    }));
  io.to(codigo).emit('actualizar_jukebox', listaOrdenada);
}
function avanzarJukebox(codigo) {
  const sala = salas[codigo];
  if (!sala) return;
  if (sala.bloqueoSalto && Date.now() - sala.bloqueoSalto < 4000) return;
  sala.bloqueoSalto = Date.now();

  if (sala.timerJukebox) {
    clearTimeout(sala.timerJukebox);
    sala.timerJukebox = null;
  }
  if (!sala.jukebox || sala.jukebox.length === 0) return;

  const ordenadas = [...sala.jukebox].sort(
    (a, b) => b.votos.length - a.votos.length || a.creado - b.creado
  );
  const siguiente = ordenadas[0];
  sala.jukebox = sala.jukebox.filter((i) => i.id !== siguiente.id);
  emitirJukebox(codigo);

  sala.estadoActual = {
    modo: 'youtube',
    videoId: siguiente.videoId,
    titulo: siguiente.titulo || 'Canción del Jukebox',
    archivo: null,
    reproduciendo: true,
    tiempo: 0,
    timestamp: Date.now(),
    djId: sala.adminId
  };
  sala.duracionYt = 0;
  io.to(codigo).emit('cargar_youtube_cliente', sala.estadoActual);
}

function reprogramarTimerJukebox(codigo) {
  const sala = salas[codigo];
  if (!sala) return;
  if (sala.timerJukebox) {
    clearTimeout(sala.timerJukebox);
    sala.timerJukebox = null;
  }
  if (
    sala.estadoActual.modo !== 'youtube' ||
    !sala.estadoActual.reproduciendo ||
    !sala.duracionYt ||
    sala.duracionYt <= 0
  ) {
    return;
  }
  const restanteSeg = Math.max(0.5, sala.duracionYt - (sala.estadoActual.tiempo || 0) + 0.5);
  sala.timerJukebox = setTimeout(() => {
    avanzarJukebox(codigo);
  }, restanteSeg * 1000);
}

function cerrarSalaDefinitiva(codigo, motivo = 'El anfitrión cerró la sala.') {
  const sala = salas[codigo];
  if (!sala) return;
  if (sala.timerDesconexionAdmin) clearTimeout(sala.timerDesconexionAdmin);
  if (sala.timerDemo) clearTimeout(sala.timerDemo);
  io.to(codigo).emit('sala_cerrada', motivo);
  delete salas[codigo];
}
io.on('connection', (socket) => {
  socket.on('ping_reloj', (clientTime) => {
    socket.emit('pong_reloj', {
      clientTime,
      serverTime: Date.now()
    });
  });

  socket.on('generar_codigo_alquiler', ({ horas }) => {
    if (!socket.data.esMaestra) return;
    const horasNum = Math.max(1, Math.min(720, parseInt(horas, 10) || 24));
    const codigo = generarCodigoAlquiler(horasNum);
    const expiraEn = Date.now() + horasNum * 60 * 60 * 1000;
    socket.emit('codigo_alquiler_generado', { codigo, horas: horasNum, expiraEn });
  });

  socket.on('crear_sala', ({ nombre, clave, esDemo }) => {
    const modoDemo = Boolean(esDemo);
    let esMaestra = false;
    let expiraEn = modoDemo ? Date.now() + DURACION_DEMO_MS : null;

    if (!modoDemo) {
      const check = validarClaveAcceso(clave);
      if (!check.valida) {
        socket.emit('error_sala', check.motivo);
        return;
      }
      esMaestra = check.esMaestra;
      if (check.expiraEn) expiraEn = check.expiraEn;
    }

    const codigo = generarCodigoSala();
    const nombreFinal = (nombre || '').trim() || (modoDemo ? 'Usuario Demo' : 'Anfitrión');

    salas[codigo] = {
      adminId: socket.id,
      adminNombre: nombreFinal,
      esDemo: modoDemo,
      esMaestra,
      expiraEn,
      timerDemo: null,
      timerDesconexionAdmin: null,
      pendientes: {},
      autorizados: new Set([socket.id]),
      archivoActual: null,
      jukebox: [],
      fotos: [],
      estadoActual: {
        modo: 'mp3',
        videoId: null,
        reproduciendo: false,
        tiempo: 0,
        timestamp: Date.now(),
        djId: socket.id,
        djNombre: nombreFinal,
        cancionActual: null
      }
    };

    if (modoDemo) {
      salas[codigo].timerDemo = setTimeout(() => {
        cerrarSalaDefinitiva(codigo, 'DEMO_EXPIRADA');
      }, DURACION_DEMO_MS);
    }

    socket.join(codigo);
    socket.data.sala = codigo;
    socket.data.nombre = nombreFinal;
    socket.data.esMaestra = esMaestra;

    socket.emit('acceso_concedido', {
      codigo,
      esAdmin: true,
      esMaestra,
      esDemo: modoDemo,
      expiraEn,
      estado: salas[codigo].estadoActual,
      fotos: salas[codigo].fotos
    });

    emitirListaConectados(codigo);
    emitirJukebox(codigo);
  });

  socket.on('reclamar_admin', ({ codigo, nombre, clave }) => {
    const cod = (codigo || '').trim().toUpperCase();
    const sala = salas[cod];
    if (!sala) {
      socket.emit('error_reconexion');
      return;
    }

    if (!sala.esDemo) {
      const check = validarClaveAcceso(clave);
      if (!check.valida) {
        socket.emit('error_reconexion');
        return;
      }
    }

    if (sala.timerDesconexionAdmin) {
      clearTimeout(sala.timerDesconexionAdmin);
      sala.timerDesconexionAdmin = null;
    }

    const anteriorAdminId = sala.adminId;
    sala.autorizados.delete(anteriorAdminId);
    sala.adminId = socket.id;
    sala.autorizados.add(socket.id);

    if (sala.estadoActual.djId === anteriorAdminId) {
      sala.estadoActual.djId = socket.id;
    }

    socket.join(cod);
    socket.data.sala = cod;
    socket.data.nombre = (nombre || '').trim() || sala.adminNombre;
    socket.data.esMaestra = sala.esMaestra;

    socket.emit('acceso_concedido', {
      codigo: cod,
      esAdmin: true,
      esMaestra: sala.esMaestra,
      esDemo: sala.esDemo,
      expiraEn: sala.expiraEn,
      estado: sala.estadoActual,
      fotos: sala.fotos
    });

    if (sala.estadoActual.modo === 'mp3' && sala.archivoActual) {
      socket.emit('cargar_cancion', sala.archivoActual);
    }

    io.to(cod).emit('actualizar_pendientes', sala.pendientes);
    emitirListaConectados(cod);
    emitirJukebox(cod);
  });

  socket.on('unirse_sala', ({ codigo, nombre }) => {
    const cod = (codigo || '').trim().toUpperCase();
    const sala = salas[cod];

    if (!sala) {
      socket.emit('error_sala', 'La sala no existe o ya se cerró.');
      return;
    }

    if (sala.esDemo && sala.autorizados.size >= 2) {
      socket.emit('error_sala', 'La sala Demo permite máximo 2 dispositivos.');
      return;
    }

    const nombreFinal = (nombre || '').trim() || 'Invitado';
    socket.data.sala = cod;
    socket.data.nombre = nombreFinal;
    sala.pendientes[socket.id] = nombreFinal;

    socket.emit('en_sala_espera', { codigo: cod });
    io.to(sala.adminId).emit('actualizar_pendientes', sala.pendientes);
  });

  socket.on('responder_acceso', ({ targetId, aceptar }) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || sala.adminId !== socket.id) return;

    delete sala.pendientes[targetId];
    io.to(sala.adminId).emit('actualizar_pendientes', sala.pendientes);

    const targetSocket = io.sockets.sockets.get(targetId);
    if (!targetSocket) return;

    if (aceptar) {
      if (sala.esDemo && sala.autorizados.size >= 2) {
        targetSocket.emit('error_sala', 'La sala Demo ya alcanzó su límite de 2 dispositivos.');
        return;
      }
      sala.autorizados.add(targetId);
      targetSocket.join(cod);
      targetSocket.emit('acceso_concedido', {
        codigo: cod,
        esAdmin: false,
        esMaestra: false,
        esDemo: sala.esDemo,
        expiraEn: sala.expiraEn,
        estado: sala.estadoActual,
        fotos: sala.fotos
      });
      if (sala.estadoActual.modo === 'mp3' && sala.archivoActual) {
        targetSocket.emit('cargar_cancion', sala.archivoActual);
      }
      emitirListaConectados(cod);
      emitirJukebox(cod);
    } else {
      targetSocket.emit('acceso_rechazado');
    }
  });
  socket.on('expulsar_usuario', (targetId) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
        if (!sala || (!socket.data.esAdmin && sala.adminId !== socket.id) || targetId === socket.id) return;
    sala.adminId = socket.id;


    sala.autorizados.delete(targetId);
    if (sala.estadoActual.djId === targetId) {
      sala.estadoActual.djId = sala.adminId;
      sala.estadoActual.djNombre = sala.adminNombre;
      io.to(cod).emit('cambio_dj', {
        djId: sala.adminId,
        djNombre: sala.adminNombre
      });
    }

    const targetSocket = io.sockets.sockets.get(targetId);
    if (targetSocket) {
      targetSocket.leave(cod);
      targetSocket.data.sala = null;
      targetSocket.emit('expulsado');
    }
    emitirListaConectados(cod);
  });

  socket.on('pedir_dj', () => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || !sala.autorizados.has(socket.id)) return;

    sala.estadoActual.djId = socket.id;
    sala.estadoActual.djNombre = socket.data.nombre;

    io.to(cod).emit('cambio_dj', {
      djId: socket.id,
      djNombre: socket.data.nombre
    });
  });

  socket.on('nueva_cancion', (datos) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || sala.estadoActual.djId !== socket.id) return;

    sala.archivoActual = datos;
    sala.estadoActual.modo = 'mp3';
    sala.estadoActual.videoId = null;
    sala.estadoActual.reproduciendo = Boolean(datos.autoPlay);
    sala.estadoActual.tiempo = 0;
    sala.estadoActual.timestamp = Date.now();
    sala.estadoActual.cancionActual = datos.nombreCancion;

    socket.to(cod).emit('cargar_cancion', datos);
  });

  socket.on('cargar_youtube', ({ videoId, titulo }) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || sala.estadoActual.djId !== socket.id || !videoId) return;

    sala.archivoActual = null;
    sala.estadoActual.modo = 'youtube';
    sala.estadoActual.videoId = videoId;
    sala.estadoActual.reproduciendo = true;
    sala.estadoActual.tiempo = 0;
    sala.estadoActual.timestamp = Date.now();
    sala.estadoActual.cancionActual = titulo || `YouTube (${videoId})`;

    io.to(cod).emit('cargar_youtube_cliente', sala.estadoActual);
  });

    socket.on('control', (datos) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || (sala.estadoActual.djId !== socket.id && !socket.data.esAdmin)) return;
    sala.estadoActual.djId = socket.id;
    sala.estadoActual.reproduciendo = datos.reproduciendo;
    sala.estadoActual.tiempo = datos.tiempo;
    sala.estadoActual.timestamp = Date.now();

    socket.to(cod).emit('sincronizar', sala.estadoActual);
    reprogramarTimerJukebox(cod);
  });


  socket.on('jukebox_sugerir', ({ videoId, titulo }) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || !sala.autorizados.has(socket.id) || !videoId) return;

    const existente = sala.jukebox.find(item => item.videoId === videoId);
    if (existente) {
      if (!existente.votos.includes(socket.id)) {
        existente.votos.push(socket.id);
      }
    } else {
      sala.jukebox.push({
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        videoId,
        titulo: (titulo || '').trim() || `YouTube (${videoId})`,
        sugeridoPor: socket.data.nombre,
        votos: [socket.id],
        creado: Date.now()
      });
    }
    emitirJukebox(cod);
  });

  socket.on('jukebox_votar', (itemId) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || !sala.autorizados.has(socket.id)) return;

    const item = sala.jukebox.find(i => i.id === itemId);
    if (!item) return;

    const idx = item.votos.indexOf(socket.id);
    if (idx === -1) {
      item.votos.push(socket.id);
    } else {
      item.votos.splice(idx, 1);
    }
    emitirJukebox(cod);
  });

    

      socket.on('reportar_duracion_yt', (duracion) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || (sala.estadoActual.djId !== socket.id && !socket.data.esAdmin)) return;
    sala.estadoActual.djId = socket.id;
    sala.duracionYt = duracion;
    reprogramarTimerJukebox(cod);
  });

  socket.on('jukebox_lanzar', ({ itemId, videoId, titulo }) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || (sala.estadoActual.djId !== socket.id && !socket.data.esAdmin)) return;
    sala.estadoActual.djId = socket.id;
    sala.jukebox = sala.jukebox.filter(i => i.id !== itemId);
    emitirJukebox(cod);

    sala.estadoActual = {
      modo: 'youtube',
      videoId,
      titulo: titulo || 'Canción del Jukebox',
      archivo: null,
      reproduciendo: true,
      tiempo: 0,
      timestamp: Date.now(),
      djId: socket.id
    };
    sala.duracionYt = 0;
    io.to(cod).emit('cargar_youtube_cliente', sala.estadoActual);
  });

  socket.on('jukebox_siguiente', () => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || (sala.estadoActual.djId !== socket.id && !socket.data.esAdmin)) return;
    sala.estadoActual.djId = socket.id;
    avanzarJukebox(cod);
  });

  socket.on('expulsar_usuario', (targetId) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || !socket.data.esAdmin) return;
    if (sala.autorizados && sala.autorizados.has(targetId)) {
      sala.autorizados.delete(targetId);
      io.to(targetId).emit('expulsado', 'Has sido retirado de la sala por el anfitrión.');
      const targetSocket = io.sockets.sockets.get(targetId);
      if (targetSocket) targetSocket.leave(cod);
      const lista = [];
      sala.autorizados.forEach((id) => {
        const s = io.sockets.sockets.get(id);
        if (s) lista.push({ id, nombre: s.data.nombre, esAdmin: id === sala.adminId });
      });
      io.to(cod).emit('actualizar_conectados', lista);
    }
  });



  

  socket.on('subir_foto', (dataUrl) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || !sala.autorizados.has(socket.id)) return;
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return;

    const fotoObj = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      autor: socket.data.nombre,
      imagen: dataUrl,
      hora: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };

    sala.fotos.unshift(fotoObj);
    if (sala.fotos.length > 30) sala.fotos.pop();

    io.to(cod).emit('nueva_foto_recuerdo', fotoObj);
  });

  socket.on('eliminar_foto', (fotoId) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || sala.adminId !== socket.id) return;

    sala.fotos = sala.fotos.filter(f => f.id !== fotoId);
    io.to(cod).emit('actualizar_mural_fotos', sala.fotos);
  });

  socket.on('salir_sala', () => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala) return;

    if (sala.adminId === socket.id) {
      cerrarSalaDefinitiva(cod, 'El anfitrión cerró la sala.');
    } else {
      sala.autorizados.delete(socket.id);
      socket.leave(cod);
      socket.data.sala = null;

      if (sala.estadoActual.djId === socket.id) {
        sala.estadoActual.djId = sala.adminId;
        sala.estadoActual.djNombre = sala.adminNombre;
        io.to(cod).emit('cambio_dj', {
          djId: sala.adminId,
          djNombre: sala.adminNombre
        });
      }
      emitirListaConectados(cod);
    }
  });
  socket.on('pedir_cancion_msg', (texto) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || !texto) return;
    if (!sala.pedidosMsg) sala.pedidosMsg = [];
    const pedido = {
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      autor: socket.data.nombre || 'Invitado',
      texto: String(texto).trim().slice(0, 100)
    };
    sala.pedidosMsg.push(pedido);
    io.to(cod).emit('actualizar_pedidos_msg', sala.pedidosMsg);
  });
  socket.on('responder_pedido_msg', ({ pedidoId, respuesta }) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || (!socket.data.esAdmin && sala.adminId !== socket.id)) return;
    if (!sala.pedidosMsg || !respuesta) return;
    const item = sala.pedidosMsg.find((p) => p.id === pedidoId);
    if (item) {
      item.respuesta = String(respuesta).trim().slice(0, 100);
      io.to(cod).emit('actualizar_pedidos_msg', sala.pedidosMsg);
    }
  });

  socket.on('borrar_pedido_msg', (pedidoId) => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala || (!socket.data.esAdmin && sala.adminId !== socket.id)) return;
    if (!sala.pedidosMsg) return;
    sala.pedidosMsg = sala.pedidosMsg.filter((p) => p.id !== pedidoId);
    io.to(cod).emit('actualizar_pedidos_msg', sala.pedidosMsg);
  });

  socket.on('disconnect', () => {
    const cod = socket.data.sala;
    const sala = salas[cod];
    if (!sala) return;

    if (sala.pendientes[socket.id]) {
      delete sala.pendientes[socket.id];
      io.to(sala.adminId).emit('actualizar_pendientes', sala.pendientes);
    }

    if (sala.adminId === socket.id) {
      sala.timerDesconexionAdmin = setTimeout(() => {
        cerrarSalaDefinitiva(cod, 'La sala se cerró por desconexión del anfitrión.');
      }, 60000);
    } else if (sala.autorizados.has(socket.id)) {
      sala.autorizados.delete(socket.id);
      if (sala.estadoActual.djId === socket.id) {
        sala.estadoActual.djId = sala.adminId;
        sala.estadoActual.djNombre = sala.adminNombre;
        io.to(cod).emit('cambio_dj', {
          djId: sala.adminId,
          djNombre: sala.adminNombre
        });
      }
      emitirListaConectados(cod);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`JuntaSound v4.2 ALQUILER-AUTO listo en el puerto ${PORT}`);
});
