/**
 * agent-ciat.js  —  Raspberry Pi
 *
 * Desplegado en la Pi con: pm2 start ecosystem.pi.config.js
 *
 * Requisito de red: la interfaz Ethernet de la Pi conectada al CIAT debe tener
 * una IP en la subred 169.254.x.x (link-local), por ejemplo:
 *   sudo ip addr add 169.254.226.1/16 dev eth0
 *   (o configurarlo de forma permanente en /etc/dhcpcd.conf o /etc/network/interfaces)
 *
 * Mapa Modbus del equipo CIAT:
 *   Holding register 15  — Setpoint temperatura   (valor × 10, ej. 22.5 °C → 225, modpoll 16)
 *   Holding register 39  — Histéresis (banda simétrica, valor × 10)
 *   Coil 65              — Arranque/paro máquina (true = arrancar, false = parar, modpoll 66)
 *   Coil 330             — Forzar apagado Compresor 1  (true = forzado apagado)
 *   Coil 331             — Forzar apagado Compresor 2
 *   Coil 332             — Forzar apagado Compresor 3
 *   Coil 333             — Forzar apagado Compresor 4
 *
 * Nota sobre direccionamiento Modbus:
 *   modpoll-classic usa base 1 (la dirección que se escribe en CLI es doc+1).
 *   modbus-serial usa base 0 = dirección PDU = dirección del mapa CIAT directamente.
 *   Ejemplo verificado: doc=15 → modpoll=16 → writeRegister(15) ✓
 *   Lo mismo aplica a los coils: doc=120 → writeCoil(120) ✓
 */

'use strict';

const { MongoClient } = require('mongodb');
const ModbusRTU       = require('modbus-serial');
const cron            = require('node-cron');

// ── Configuración ─────────────────────────────────────────────────────────────
// MONGO_URI       → Base de datos principal (Azure Cosmos DB en producción)
// MONGO_URI_LOCAL → MongoDB local de la Pi (buffer 2 meses, opcional)
const MONGO_URI       = process.env.MONGO_URI       || 'mongodb://127.0.0.1:27017';
const MONGO_URI_LOCAL = process.env.MONGO_URI_LOCAL || null;   // null = no hay BD local separada
const DB_NAME         = process.env.DB_NAME         || 'Oficina-REGENERA';
const CIAT_IP   = process.env.CIAT_IP   || '169.254.226.19';
const CIAT_PORT = parseInt(process.env.CIAT_PORT)    || 502;
const CIAT_UNIT = parseInt(process.env.CIAT_UNIT_ID) || 1;
const POLL_MS   = parseInt(process.env.POLL_MS)      || 30_000;

// Direcciones Modbus — base 0 (PDU directo = dirección doc CIAT)
// modpoll-classic añade +1: doc 120 → modpoll 121, doc 65 → modpoll 66, etc.
const COIL_MAQUINA   = 65;               // coil — arranque/paro máquina (true = arrancar, false = parar)
const REG_SETPOINT   = 15;              // holding register — consigna de FRÍO (×10, modpoll 16)
const REG_SETPOINT_CALOR = 16;          // holding register — consigna de CALOR (×10, modpoll 17)
const REG_HISTERESIS = 39;              // holding register — histéresis simétrica (×10)
const COIL_COMP      = [330, 331, 332, 333]; // coils — forzar apagado compresores
const COIL_MODO_CALOR = 13;             // coil — modo calor (servicio_clima.py lo lee como modoCalor)
const COIL_MODO_FRIO  = 14;             // coil — modo frío  (servicio_clima.py lo lee como modoFrio)
const COIL_NOT_SYSON  = 188;            // coil — solo lectura: 0 = máquina arrancada, 1 = parada

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// ── Estado local de la máquina ────────────────────────────────────────────────
// Se actualiza con cada comando ejecutado para que el cron pueda mantener
// el estado correcto en tramos con arrancarMaquina:false
let estadoActual = {
  modo:        null,     // 'frio' | 'calor' | null (desconocido hasta el primer comando)
  maquina:     false,
  setpoint:    22.0,
  hysteresis:  1.0,
  compressors: [false, false, false, false],
};

// ── Conexión MongoDB ──────────────────────────────────────────────────────────
let db;        // principal (Azure Cosmos DB)
let dbLocal;   // local Pi — solo para purgado de datos antiguos

async function conectar() {
  const client = await MongoClient.connect(MONGO_URI, { serverSelectionTimeoutMS: 8000 });
  db = client.db(DB_NAME);
  console.log(`[agent-ciat] MongoDB principal conectado: ${DB_NAME}`);

  if (MONGO_URI_LOCAL && MONGO_URI_LOCAL !== MONGO_URI) {
    try {
      const localClient = await MongoClient.connect(MONGO_URI_LOCAL, { serverSelectionTimeoutMS: 5000 });
      dbLocal = localClient.db(DB_NAME);
      console.log('[agent-ciat] MongoDB local conectado (buffer Pi)');
    } catch (e) {
      console.warn('[agent-ciat] MongoDB local no disponible (continuando sin él):', e.message);
    }
  }
}

// ── Modo de funcionamiento (frío / calor) ─────────────────────────────────────
// Lee los coils 13 (calor) y 14 (frío). Devuelve 'calor' | 'frio' | null si la
// lectura falla o los dos coils no son coherentes.
async function leerModo(client) {
  try {
    const { data } = await client.readCoils(COIL_MODO_CALOR, 2);
    const calor = Boolean(data[0]);
    const frio  = Boolean(data[1]);
    if (calor && !frio) return 'calor';
    if (frio && !calor) return 'frio';
    return null;
  } catch (_e) {
    return null;
  }
}

// Cambia el modo escribiendo los coils 13/14 y comprueba que el equipo lo refleja.
// Solo se permite con la máquina parada. Lanza un Error descriptivo si no puede.
async function cambiarModo(client, destino) {
  let enMarcha;
  try {
    const { data } = await client.readCoils(COIL_NOT_SYSON, 1);
    enMarcha = !data[0];
  } catch (e) {
    throw new Error(`No se pudo comprobar si la máquina está parada antes de cambiar de modo: ${e.message}`);
  }
  if (enMarcha) throw new Error('La máquina está en marcha: pásala a paro antes de cambiar de modo.');

  try {
    // Primero se desactiva el modo contrario y después se activa el nuevo
    if (destino === 'calor') {
      await client.writeCoil(COIL_MODO_FRIO,  false);
      await client.writeCoil(COIL_MODO_CALOR, true);
    } else {
      await client.writeCoil(COIL_MODO_CALOR, false);
      await client.writeCoil(COIL_MODO_FRIO,  true);
    }
  } catch (e) {
    throw new Error(`El equipo rechazó la escritura del modo (coils ${COIL_MODO_CALOR}/${COIL_MODO_FRIO}): ${e.message}`);
  }
  console.log(`[agent-ciat] COIL[${COIL_MODO_CALOR}/${COIL_MODO_FRIO}] ← modo ${destino.toUpperCase()}`);

  // El equipo puede tardar un ciclo en reflejarlo: se reintenta unos segundos
  for (let i = 0; i < 5; i++) {
    await sleep(1000);
    if (await leerModo(client) === destino) return;
  }
  throw new Error(`El equipo no confirmó el cambio a modo ${destino.toUpperCase()}: los coils ${COIL_MODO_CALOR}/${COIL_MODO_FRIO} no reflejan el cambio (puede que el modo no se seleccione por ahí).`);
}

// ── Envío al equipo CIAT vía Modbus TCP ───────────────────────────────────────
async function ejecutarEnCIAT(cmd) {
  const client = new ModbusRTU();
  client.setTimeout(3000);

  try {
    await client.connectTCP(CIAT_IP, { port: CIAT_PORT });
    client.setID(CIAT_UNIT);

    // Modo frío / calor: se cambia primero, y si falla se aborta el comando entero
    // para no arrancar la máquina ni escribir consignas en el modo equivocado.
    // Sin cmd.modo (programador, comandos antiguos) se respeta el modo actual del equipo.
    const modoPedido = cmd.modo === 'frio' || cmd.modo === 'calor' ? cmd.modo : null;
    const modoActual = await leerModo(client);
    if (modoPedido && modoPedido !== modoActual) await cambiarModo(client, modoPedido);
    const modo = modoPedido ?? modoActual ?? 'frio';

    // Arranque / paro — coil 65 (true = arrancar, false = parar)
    await client.writeCoil(COIL_MAQUINA, Boolean(cmd.maquina));
    console.log(`[agent-ciat] COIL[${COIL_MAQUINA}] ← ${cmd.maquina}  (máquina ${cmd.maquina ? 'ARRANQUE' : 'PARO'})`);

    // Temperatura de consigna — registro 15 (frío) o 16 (calor), valor × 10
    const regSetpoint = modo === 'calor' ? REG_SETPOINT_CALOR : REG_SETPOINT;
    const setpointRaw = Math.round(cmd.setpoint * 10);
    await client.writeRegister(regSetpoint, setpointRaw);
    console.log(`[agent-ciat] REG[${regSetpoint}] ← ${setpointRaw}  (${cmd.setpoint}°C, modo ${modo})`);

    // Histéresis — registro 39, valor × 10 (banda simétrica)
    const histRaw = Math.round(cmd.hysteresis * 10);
    await client.writeRegister(REG_HISTERESIS, histRaw);
    console.log(`[agent-ciat] REG[${REG_HISTERESIS}] ← ${histRaw}  (±${cmd.hysteresis}°C)`);

    // Forzar apagado compresores — coils 330-333
    for (let i = 0; i < 4; i++) {
      await client.writeCoil(COIL_COMP[i], Boolean(cmd.compressors[i]));
      console.log(`[agent-ciat] COIL[${COIL_COMP[i]}] ← ${cmd.compressors[i]}  (Compresor ${i + 1})`);
    }

    // Actualizar estado local tras ejecución exitosa
    estadoActual = {
      modo,
      maquina:     cmd.maquina,
      setpoint:    cmd.setpoint,
      hysteresis:  cmd.hysteresis,
      compressors: cmd.compressors ?? [false, false, false, false],
    };

  } finally {
    try { client.close(); } catch (_e) {}
  }
}

// ── Procesado de comandos pendientes ─────────────────────────────────────────
async function procesarPendientes() {
  const pendientes = await db
    .collection('consignas_log')
    .find({ estado: 'pendiente' })
    .sort({ ts: 1 })
    .toArray();

  if (pendientes.length === 0) return;

  console.log(`[agent-ciat] ${pendientes.length} comando(s) pendiente(s)`);

  for (const cmd of pendientes) {
    const tsEjecutado = new Date();
    try {
      await ejecutarEnCIAT(cmd);
      await db.collection('consignas_log').updateOne(
        { _id: cmd._id },
        { $set: { estado: 'ejecutado', resultado: 'ok', tsEjecutado } }
      );
      console.log(`[agent-ciat] ✓ _id=${cmd._id} setpoint=${cmd.setpoint}°C hyst=±${cmd.hysteresis}°C`);
    } catch (err) {
      await db.collection('consignas_log').updateOne(
        { _id: cmd._id },
        { $set: { estado: 'error', error: err.message, tsEjecutado } }
      );
      console.error(`[agent-ciat] ✗ _id=${cmd._id}:`, err.message);
    }
  }
}

// ── Cron: programador de horarios ────────────────────────────────────────────
// Corre en la Pi porque tiene acceso directo a MongoDB y al CIAT.
// Llama a ejecutarEnCIAT() directamente, sin pasar por la cola de consignas.
function iniciarCron() {
  cron.schedule('* * * * *', async () => {
    if (!db) return;
    const now  = new Date();
    const hhmm = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
    const dow  = now.getDay();
    const hoy  = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;

    try {
      const programas = await db.collection('schedules').find({ activo: true }).toArray();
      for (const p of programas) {
        const tipo = p.tipo ?? 'semanal';
        const coincideHoy = tipo === 'puntual'
          ? p.fecha === hoy && !p.ejecutado
          : p.dias?.includes(dow);
        if (!coincideHoy) continue;
        if (tipo === 'semanal' && p.festivos?.includes(hoy)) continue; // festivo / no laborable

        const tramos = p.tramos?.length
          ? p.tramos
          : [{ horaInicio: p.horaArranque, horaFin: p.horaParo, setpoint: p.setpoint,
               hysteresis: p.hysteresis, arrancarMaquina: true, pararMaquina: true,
               compressors: [false, false, false, false] }];

        let enviadoParo = false;
        for (const tramo of tramos) {
          if (tramo.horaInicio === hhmm) {
            const arrancar = tramo.arrancarMaquina !== false;
            const cmd = {
              // 'frio' | 'calor' | null (mantener). Solo se aplica al inicio del tramo:
              // el equipo exige máquina parada para cambiar de modo (ver cambiarModo).
              modo:        tramo.modo === 'frio' || tramo.modo === 'calor' ? tramo.modo : null,
              maquina:     arrancar ? true : estadoActual.maquina,
              setpoint:    tramo.setpoint,
              hysteresis:  tramo.hysteresis,
              compressors: tramo.compressors ?? [false, false, false, false],
            };
            console.log(`[cron][${tipo}] "${p.nombre}" ${hhmm} maquina=${cmd.maquina} modo=${cmd.modo ?? 'sin cambio'} setpoint=${cmd.setpoint}°C`);
            await ejecutarEnCIAT(cmd).catch(e => console.error('[cron]', e.message));
          }
          if (tramo.horaFin === hhmm && tramo.pararMaquina !== false) {
            const tramoContinua = tramos.some(t => t !== tramo && t.horaInicio === hhmm);
            if (!tramoContinua && !enviadoParo) {
              const cmd = {
                maquina:     false,
                setpoint:    tramo.setpoint    ?? estadoActual.setpoint,
                hysteresis:  tramo.hysteresis  ?? estadoActual.hysteresis,
                compressors: tramo.compressors ?? estadoActual.compressors,
              };
              console.log(`[cron][${tipo}] "${p.nombre}" paro ${hhmm}`);
              await ejecutarEnCIAT(cmd).catch(e => console.error('[cron]', e.message));
              enviadoParo = true;
              if (tipo === 'puntual') {
                await db.collection('schedules').updateOne(
                  { _id: p._id },
                  { $set: { ejecutado: true } }
                );
              }
            }
          }
        }
      }
    } catch (err) {
      console.error('[cron]', err.message);
    }
  }, { timezone: 'Europe/Madrid' });

  console.log('[cron] Programador de horarios iniciado (Europe/Madrid)');

  // Purgado diario del buffer local: elimina lecturas con más de 2 meses
  cron.schedule('0 3 * * *', async () => {
    if (!dbLocal) return;
    const limite = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    try {
      const r1 = await dbLocal.collection('readings').deleteMany({ ts: { $lt: limite } });
      const r2 = await dbLocal.collection('readings_power').deleteMany({ ts: { $lt: limite } });
      console.log(`[cron-purga] Buffer local purgado — readings: ${r1.deletedCount}, readings_power: ${r2.deletedCount}`);
    } catch (e) {
      console.error('[cron-purga]', e.message);
    }
  }, { timezone: 'Europe/Madrid' });
}

// ── Bucle principal ───────────────────────────────────────────────────────────
(async () => {
  await conectar();
  console.log(`[agent-ciat] Iniciado — poll cada ${POLL_MS / 1000}s — CIAT ${CIAT_IP}:${CIAT_PORT} unit=${CIAT_UNIT}`);

  iniciarCron();

  await procesarPendientes().catch(e => console.error('[agent-ciat]', e.message));
  setInterval(
    () => procesarPendientes().catch(e => console.error('[agent-ciat]', e.message)),
    POLL_MS
  );
})();
