const express   = require('express');
const cors      = require('cors');
const path      = require('path');
const crypto    = require('crypto');
const jwt       = require('jsonwebtoken');
const bcryptjs  = require('bcryptjs');
const { MongoClient, ObjectId } = require('mongodb');

const IS_PROD    = process.env.NODE_ENV === 'production';
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

// Seed data — solo se usa si la colección 'users' de MongoDB está vacía,
// o como fallback de emergencia si la BD no está disponible en el login.
const USERS_SEED = [
  { username: 'BMS-Regenera-admin',          role: 'admin',   hash: '$2b$12$c0kWO7MahiyPdpo7gFE2aO9MeljRfgGm9mdTaSH5CIQJP.6qz3Riu' },
  { username: 'BMS-OficinaRegenera-manager', role: 'manager', hash: '$2b$12$PCvQsn4a95IbLZlPI5E4oOuNHMJPsjevj5ZAaKDy8IP3ajdSM3vEK' },
  { username: 'BMS-OficinaRegenera',         role: 'viewer',  hash: '$2b$12$Zdm90BW9vJkU.z7Hw.4KHendmdWMG90Gstqm4o5TiPD8vfyAw4kje' },
];
const USERS_FALLBACK = Object.fromEntries(USERS_SEED.map(u => [u.username, u]));

function requireAuth(req, res, next) {
  const auth = req.headers.authorization ?? '';
  if (!auth.startsWith('Bearer ')) return res.status(401).json({ error: 'No autorizado' });
  try {
    req.jwtPayload = jwt.verify(auth.slice(7), JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Token inválido o expirado' });
  }
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.jwtPayload?.role !== 'admin') return res.status(403).json({ error: 'Acceso restringido' });
    next();
  });
}

const MONGO_URIS = [
  process.env.MONGO_URI,
  'mongodb://192.168.1.110:27017',
  'mongodb://localhost:27017',
].filter(Boolean);

const DB_NAME   = process.env.DB_NAME || 'Oficina-REGENERA';
const PORT      = process.env.PORT    || 3001;
const TIMEOUT   = 8000; // ms por intento

const DEYE_ID  = 'dev_deye_2211137014';
const CIAT_ID  = 'dev_clima_ciat';
const BUCKET_MS = 10 * 60 * 1000;
const TOTALS_CACHE_TTL_MS = 31 * 60 * 1000; // 31 min — mayor que StatsBar (30 min), garantiza cache hit en cada 2.º poll
const totalsCache = new Map();              // key: 'day'|'week' → { ts, data }

// Devuelve el RequestCharge (RU) de la última operación Cosmos DB.
// Solo funciona contra Cosmos DB (ignora errores silenciosamente).
async function lastRU() {
  try {
    const s = await db.command({ getLastRequestStatistics: 1 });
    return +(s.RequestCharge ?? 0);
  } catch { return 0; }
}
// Acumulador de RU por endpoint para loguear cada 5 min
const ruAccum = {};
function trackRU(label, ru) {
  if (!ru) return;
  ruAccum[label] = (ruAccum[label] ?? 0) + ru;
}
setInterval(() => {
  const entries = Object.entries(ruAccum);
  if (!entries.length) return;
  const total = entries.reduce((s, [, v]) => s + v, 0);
  const detail = entries.map(([k, v]) => `${k}=${v.toFixed(0)}`).join(' ');
  console.log(`[RU/5min] total=${total.toFixed(0)} | ${detail}`);
  for (const k of Object.keys(ruAccum)) ruAccum[k] = 0;
}, 5 * 60 * 1000);

// Campos CIAT a mostrar en el selector de variables, independientemente de
// su valor. Mapeo dirección Modbus → campo, confirmado contra la tabla del
// fabricante (columna "Nombre en BBDD") y las constantes *_ADDRESS de
// servicio_clima.py. Direcciones solicitadas sin variable implementada en el
// script (no se leen del equipo CIAT, no pueden aparecer): 60 (habOnOffHor),
// 117 (compresorRec), 120 (arrForzado), 255 (posicionEEVC1Pct),
// 256 (posicionEEVC2Pct), 5206 (velocidadFan2Rpm).
const CIAT_ALLOWED_FIELDS = new Set([
  // Digitales (coils) — 16, 17, 76, 77, 188, 330, 331, 332, 333
  'clima.compresor1', 'clima.compresor2', 'clima.compresor1_2', 'clima.compresor2_2',
  'clima.notSyson1',
  'clima.disableComp1', 'clima.disableComp1_2', 'clima.disableComp2', 'clima.disableComp2_2',
  // Analógicas — 1,2,3,4,7,8,9,14,39,123,124,131,132,133,140,201,204,205,206,207,
  // 239,240,251,252,253,254,267,315,321,326,327,328,330,331
  // (330 y 331 tienen doble variable: digital de arriba + analógica de energía aquí)
  'clima.tempRetornoC', 'clima.tempExteriorC', 'clima.presionHPC1Bar', 'clima.presionHPC2Bar',
  'clima.tempImpulsionC', 'clima.tempMezclaC', 'clima.tempAmbienteC', 'clima.tempTcoC',
  'clima.zonaMuertaTempC', 'clima.tempCalcHPC1C', 'clima.tempCalcHPC2C',
  'clima.corrienteL1A', 'clima.corrienteL2A', 'clima.corrienteL3A', 'clima.potenciaTotalkW',
  'clima.caudalRenovacionM3h', 'clima.presionLPC1Bar', 'clima.presionLPC2Bar',
  'clima.tempCalcLPC1C', 'clima.tempCalcLPC2C', 'clima.potTermicakW', 'clima.eerCop',
  'clima.tempAspiracionC1C', 'clima.tempAspiracionC2C', 'clima.sobrecalentC1C', 'clima.sobrecalentC2C',
  'clima.setTempDisplayC', 'clima.potReactivaTotalkVAr', 'clima.seer',
  'clima.thEnergyFrioMWh', 'clima.elecEnergyImpMWh', 'clima.elecEnergyRetMWh',
  'clima.elecEnergyFansMWh', 'clima.elecEnergyFrioMWh',
  // Enteras 5000+ — 5004, 5174, 5176, 5178, 5199, 5200, 5205
  // (5176/5178 se leen en el script como 5175/5177 — mismo dato, ver comentario arriba)
  'clima.co2Zona1Ppm', 'clima.factorPotencia', 'clima.energiaReactivakVArh', 'clima.energiakWh',
  'clima.caudalVintMedidoM3h', 'clima.velocidadVintRpm', 'clima.caudalVretMedidoM3h',
]);

// Offset UTC de Madrid: CEST (+2h) en verano, CET (+1h) en invierno.
// servicio_clima.py almacena timestamps en hora local → necesitamos este offset
// para comparar correctamente con los filtros UTC que manda el cliente.
function madridOffsetMs(date) {
  const y = date.getUTCFullYear();
  const lastSunMarch = new Date(Date.UTC(y, 2, 31));
  lastSunMarch.setUTCDate(31 - lastSunMarch.getUTCDay());
  lastSunMarch.setUTCHours(1, 0, 0, 0);        // 01:00 UTC = 02:00 CET → empieza CEST
  const lastSunOct = new Date(Date.UTC(y, 9, 31));
  lastSunOct.setUTCDate(31 - lastSunOct.getUTCDay());
  lastSunOct.setUTCHours(1, 0, 0, 0);          // 01:00 UTC = 03:00 CEST → vuelve CET
  return date >= lastSunMarch && date < lastSunOct ? 7200000 : 3600000;
}

// Genera el string de hora local de Madrid equivalente a una fecha UTC.
// Ejemplo: 2026-07-27T22:00:00Z → "2026-07-28T00:00:00" (CEST, UTC+2)
function toMadridStr(utcDate) {
  const loc = new Date(utcDate.getTime() + madridOffsetMs(utcDate));
  const p = n => String(n).padStart(2, '0');
  return `${loc.getUTCFullYear()}-${p(loc.getUTCMonth()+1)}-${p(loc.getUTCDate())}T${p(loc.getUTCHours())}:${p(loc.getUTCMinutes())}:${p(loc.getUTCSeconds())}`;
}

// Construye un filtro de rango temporal.
// localStrings=true usa un rango de string ampliado que cubre tanto strings UTC (sin Z)
// como strings en hora local de Madrid (caso de servicio_clima.py).
//   - sinceStr: ISO UTC sin milisegundos/Z  → "2026-07-28T22:00:00"
//     Cubre strings UTC sin Z desde el inicio del rango, y strings locales del día
//     siguiente (el carácter de día "29" > "28" lo filtra correctamente).
//   - untilStr: hora local de Madrid         → "2026-07-29T23:59:00"
//     Cubre strings locales hasta el final del rango, y strings UTC sin Z hasta ~21:59.
// Puede incluir ±2 h de datos extra en los extremos; se prefiere sobre perder datos.
function tsRange(since, until, localStrings = false) {
  const sinceIso = since.toISOString();
  const untilIso = until.toISOString();
  const sinceStr = localStrings ? sinceIso.slice(0, 19)  : sinceIso;
  const untilStr = localStrings ? toMadridStr(until)     : untilIso;
  return { $or: [
    { ts: { $gte: since,    $lte: until    } },  // BSON Date
    { ts: { $gte: sinceStr, $lte: untilStr } },  // string (UTC sin Z o local Madrid)
  ]};
}

// Expresión de agregación que convierte $ts (Date o string) a milisegundos UTC.
const EPOCH = new Date(0);
function tsMsExpr() {
  return { $subtract: [
    { $convert: { input: '$ts', to: 'date', onError: EPOCH, onNull: EPOCH } },
    EPOCH,
  ]};
}

const app = express();
app.use(cors());
app.use(express.json());
app.use((req, res, next) => {
  if (req.path.startsWith('/api/') && req.path !== '/api/health') {
    console.log(`[REQ] ${new Date().toISOString()} ${req.method} ${req.path}${req.query.period ? '?period='+req.query.period : ''}`);
  }
  next();
});

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({ status: dbReady ? 'ok' : 'starting', db: dbReady });
});

// ── Autenticación ─────────────────────────────────────────────────────────────
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body ?? {};
  let user = null;
  if (dbReady) {
    user = await db.collection('users').findOne({ username });
  }
  // Fallback a seed hardcodeado si la BD no está lista todavía
  if (!user) user = USERS_FALLBACK[username] ?? null;

  if (!user || !await bcryptjs.compare(password ?? '', user.hash)) {
    return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
  }
  const token = jwt.sign({ username, role: user.role }, JWT_SECRET, { expiresIn: '8h' });
  res.json({ token, role: user.role });
});

app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  if (req.path.startsWith('/auth/')) return next();
  requireAuth(req, res, next);
});

// 503 mientras MongoDB no esté lista
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path.startsWith('/auth/')) return next();
  if (!dbReady) return res.status(503).json({ error: 'Base de datos no disponible todavía. Inténtalo en unos segundos.' });
  next();
});

let db;
let connectedUri = null;
let dbReady = false;

async function connectMongo() {
  for (const uri of MONGO_URIS) {
    try {
      const client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: TIMEOUT });
      connectedUri = uri;
      console.log('[MongoDB] Conectado a:', uri);
      return client.db(DB_NAME);
    } catch (err) {
      console.warn(`[MongoDB] No se pudo conectar a ${uri}:`, err.message);
    }
  }
  throw new Error(`No se pudo conectar a ningún servidor MongoDB. URIs probadas: ${MONGO_URIS.join(', ')}`);
}

// Arrancar HTTP inmediatamente para que Azure App Service pase el health check
app.listen(PORT, () => console.log(`[API] Escuchando en http://localhost:${PORT}`));

// Conectar MongoDB en background (no bloquea el arranque del servidor)
(async () => {
  try {
    db = await connectMongo();
    dbReady = true;
    console.log(`[API] BD lista: ${connectedUri}/${DB_NAME}`);
    // Índices para acelerar queries de /api/data
    for (const col of ['readings', 'readings_power']) {
      db.collection(col).createIndex({ ts: 1 }).catch(() => {});
      db.collection(col).createIndex({ 'metadata.deviceId': 1, ts: 1 }).catch(() => {});
    }
    // Migrar usuarios hardcodeados a MongoDB si la colección está vacía
    const userCount = await db.collection('users').countDocuments();
    if (userCount === 0) {
      await db.collection('users').insertMany(USERS_SEED);
      console.log('[users] Colección inicializada con usuarios seed');
    }
  } catch (err) {
    console.error('[FATAL] MongoDB no disponible:', err.message);
    // No exit(1): el servidor HTTP sigue vivo para health checks.
    // Las rutas de API devolverán 503 hasta que la BD conecte.
  }
})();

// ── /api/debug ──────────────────────────────────────────────────────────────
app.get('/api/debug', async (req, res) => {
  try {
    const col      = db.collection('readings');
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const tr24h    = tsRange(since24h, new Date());

    const [total, last24h, last24hDeye, latest] = await Promise.all([
      col.countDocuments(),
      col.countDocuments(tr24h),
      col.countDocuments({ 'metadata.deviceId': DEYE_ID, ...tr24h }),
      col.find({}).sort({ ts: -1 }).limit(5).toArray(),
    ]);

    res.json({
      connectedUri,
      database:   DB_NAME,
      totalDocs:  total,
      docs24h:    last24h,
      deyeDocs24h: last24hDeye,
      latestDocs: latest.map(d => ({
        ts:       d.ts,
        tsType:   typeof d.ts === 'object' ? (d.ts instanceof Date ? 'Date' : 'object') : typeof d.ts,
        deviceId: d.metadata?.deviceId,
        climaKeys: d.metrics?.clima ? Object.keys(d.metrics.clima) : null,
        deyeKeys:  d.metrics?.pv    ? Object.keys(d.metrics)       : null,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── /api/live ───────────────────────────────────────────────────────────────
app.get('/api/live', async (req, res) => {
  try {
    const col = db.collection('readings');

    // Acotar a última hora para reducir RUs en Cosmos DB.
    // DEYE y readings_power almacenan ts como BSON Date → filtro Date directo.
    // CIAT almacena ts como string en hora local de Madrid → usar tsRange(localStrings:true)
    // para generar un $or que cubre ambos formatos (evita que findOne devuelva null).
    const recentTs  = new Date(Date.now() - 60 * 60 * 1000);
    const ciatRange = tsRange(recentTs, new Date(), true); // $or: [{Date},{string Madrid}]
    const [deye, ciat, power] = await Promise.all([
      col.findOne({ 'metadata.deviceId': DEYE_ID, ts: { $gte: recentTs } }, { sort: { ts: -1 } }),
      col.findOne({ 'metadata.deviceId': CIAT_ID, ...ciatRange },           { sort: { ts: -1 } }),
      db.collection('readings_power').findOne({ ts: { $gte: recentTs } },   { sort: { ts: -1 } }),
    ]);
    trackRU('live', await lastRU());

    const dm = deye?.metrics ?? {};
    const cm = ciat?.metrics?.clima ?? {};

    const deyeFlat  = flattenDoc(dm);
    // Suma de strings DC (va a 0 de noche, a diferencia de inverter.totalW que
    // incluye descarga de batería y produciría falsa generación nocturna).
    const pvActiveW = (dm.pv?.powerPv1W ?? 0) + (dm.pv?.powerPv2W ?? 0)
                    + (dm.pv?.powerPv3W ?? 0) + (dm.pv?.powerPv4W ?? 0);
    const climakW   = power?.metrics?.clima?.potenciaTotalkW ?? cm.potenciaTotalkW ?? 0;

    // metrics.clima.notSyson1: 0 = máquina arrancada, 1 = máquina parada
    const notSyson1 = cm.notSyson1 ?? null;
    const maquinaArranacada = notSyson1 !== null ? notSyson1 === 0 : null;

    res.json({
      pvGeneration:       +(pvActiveW / 1000).toFixed(2),
      totalConsumption:   +((dm.grid?.totalW ?? 0) / 1000).toFixed(2),
      climaConsumption:   +(climakW).toFixed(2),
      gridDemand:         +((dm.grid?.totalW ?? 0) / 1000).toFixed(2),
      batteryFlow:        +(-(dm.battery?.powerW ?? 0) / 1000).toFixed(2),
      batteryLevel:       +(dm.battery?.socPct   ?? 0).toFixed(1),
      maquinaArrancada:   maquinaArranacada,  // null | true | false
      exterior: { temperature: cm.tempExteriorC ?? null, humidity: null, radiation: null },
      interior: { temperature: cm.tempAmbienteC ?? null, humidity: null, co2: cm.co2Ppm ?? null },
      clima:     cm,
      timestamp: deye?.ts ?? ciat?.ts ?? new Date().toISOString(),
      _sources:  { deye: deye?.ts ?? null, ciat: ciat?.ts ?? null },
      _deyeMetrics: deyeFlat,
    });
  } catch (err) {
    console.error('/api/live error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── /api/historical ─────────────────────────────────────────────────────────
app.get('/api/historical', async (req, res) => {
  try {
    const col   = db.collection('readings');
    const since = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 24 * 60 * 60 * 1000);
    const until = req.query.to   ? new Date(req.query.to)   : new Date();

    const docs = await col
      .find(tsRange(since, until))
      .sort({ ts: 1 })
      .toArray();

    trackRU('historical', await lastRU());
    console.log(`/api/historical ${since.toISOString()} → ${until.toISOString()}: ${docs.length} docs`);

    const deyeMap = new Map();
    const ciatMap = new Map();

    for (const doc of docs) {
      const deviceId = doc.metadata?.deviceId;
      const key      = new Date(Math.floor(new Date(doc.ts).getTime() / BUCKET_MS) * BUCKET_MS).toISOString();
      if (deviceId === DEYE_ID) deyeMap.set(key, doc);
      if (deviceId === CIAT_ID) ciatMap.set(key, doc);
    }

    const allKeys = [...new Set([...deyeMap.keys(), ...ciatMap.keys()])].sort();

    const result = allKeys.map(key => {
      const d  = deyeMap.get(key);
      const c  = ciatMap.get(key);
      const dm = d?.metrics ?? {};
      const cm = c?.metrics?.clima ?? {};
      const ts = d?.ts ?? c?.ts ?? new Date(key);

      return {
        time:             new Date(ts).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }),
        datetime:         new Date(ts).toISOString(),
        pvGeneration:     +(((dm.pv?.powerPv1W ?? 0) + (dm.pv?.powerPv2W ?? 0) + (dm.pv?.powerPv3W ?? 0) + (dm.pv?.powerPv4W ?? 0)) / 1000).toFixed(2),
        totalConsumption: +((dm.grid?.totalW ?? 0) / 1000).toFixed(2),
        climaConsumption: +(cm.potenciaTotalkW  ?? 0).toFixed(2),
        gridDemand:       +((dm.grid?.totalW ?? 0) / 1000).toFixed(2),
        batteryFlow:      +(-(dm.battery?.powerW ?? 0) / 1000).toFixed(2),
        batteryLevel:     +(dm.battery?.socPct   ?? 0).toFixed(1),
        clima:            cm,
      };
    });

    res.json(result);
  } catch (err) {
    console.error('/api/historical error:', err.message, err.stack);
    res.status(500).json({ error: err.message });
  }
});

// ── Helpers para aplanar documentos ─────────────────────────────────────────

function flattenKeys(obj, prefix, result) {
  prefix = prefix ?? '';
  result = result ?? new Set();
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return result;
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      flattenKeys(v, key, result);
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      result.add(key);
    }
  }
  return result;
}

function flattenDoc(obj, prefix) {
  prefix = prefix ?? '';
  const result = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return result;
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(result, flattenDoc(v, key));
    } else {
      result[key] = v;
    }
  }
  return result;
}

function getMetricsObj(doc) {
  if (doc.metrics && typeof doc.metrics === 'object') return doc.metrics;
  const { _id, ts, metadata, __v, createdAt, updatedAt, ...rest } = doc;
  return rest;
}

// ── /api/fields ──────────────────────────────────────────────────────────────
// Devuelve las claves numéricas/booleanas disponibles en la colección.
// ?source=power|readings  ?device=ciat|deye  (device opcional, regex case-insensitive)
// Solo mira los últimos 2 días para evitar mezclar campos de versiones antiguas
// del script con los campos actuales. Si no hay docs recientes, usa los últimos 30.
app.get('/api/fields', async (req, res) => {
  try {
    const { source = 'power', device } = req.query;
    const colName = source === 'power' ? 'readings_power' : 'readings';
    const col = db.collection(colName);

    const deviceFilter = {};
    if (device) deviceFilter['metadata.deviceId'] = { deye: DEYE_ID, ciat: CIAT_ID }[device.toLowerCase()] ?? new RegExp(device, 'i');

    const since48h = new Date(Date.now() - 48 * 60 * 60 * 1000);
    let samples = await col
      .find({ ...deviceFilter, ts: { $gte: since48h } })
      .sort({ ts: -1 })
      .limit(50)
      .toArray();

    // Fallback: si no hay datos recientes, usar los últimos 30 sin filtro temporal
    if (samples.length === 0) {
      samples = await col.find(deviceFilter).sort({ ts: -1 }).limit(30).toArray();
    }

    // Recoger todos los campos numéricos/booleanos presentes en la muestra
    // (sin filtrar por valor: una variable en 0/false sigue siendo válida,
    // p.ej. un compresor apagado).
    const keys = new Set();
    for (const doc of samples) {
      const flat = flattenDoc(getMetricsObj(doc));
      for (const [k, v] of Object.entries(flat)) {
        if (typeof v !== 'number' && typeof v !== 'boolean') continue;
        keys.add(k);
      }
    }

    // CIAT: restringir al whitelist de variables solicitado (por dirección
    // Modbus), independientemente de su valor.
    let result = [...keys];
    if (device && device.toLowerCase() === 'ciat') {
      result = result.filter(k => CIAT_ALLOWED_FIELDS.has(k));
    }

    res.json(result.sort());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Agregación temporal ───────────────────────────────────────────────────────
const GRAN_MS = { '5m': 300_000, '10m': 600_000, '15m': 900_000, '20m': 1_200_000, '1h': 3_600_000 };

function bucketKeyForDoc(ts, granularity) {
  const d   = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  if (GRAN_MS[granularity]) {
    return String(Math.floor(d.getTime() / GRAN_MS[granularity]) * GRAN_MS[granularity]);
  }
  if (granularity === '1d')  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  if (granularity === '1mo') return `${d.getFullYear()}-${pad(d.getMonth()+1)}`;
  if (granularity === '1y')  return `${d.getFullYear()}`;
  return d.toISOString(); // 'raw' — sin agrupación
}

function bucketKeyToIso(key, granularity) {
  if (GRAN_MS[granularity]) return new Date(Number(key)).toISOString();
  if (granularity === '1d')  return new Date(key + 'T00:00:00.000Z').toISOString();
  if (granularity === '1mo') return new Date(key + '-01T00:00:00.000Z').toISOString();
  if (granularity === '1y')  return new Date(key + '-01-01T00:00:00.000Z').toISOString();
  return key;
}

function agregateData(docs, granularity) {
  if (!docs.length) return [];

  if (granularity === 'raw') {
    return docs.map(doc => ({
      datetime: new Date(doc.ts).toISOString(),
      ...flattenDoc(getMetricsObj(doc)),
    }));
  }

  const buckets = new Map();
  for (const doc of docs) {
    const key = bucketKeyForDoc(doc.ts, granularity);
    if (!buckets.has(key)) buckets.set(key, { _n: 0, _sums: {} });
    const b   = buckets.get(key);
    const flat = flattenDoc(getMetricsObj(doc));
    b._n++;
    for (const [k, v] of Object.entries(flat)) {
      if (typeof v === 'number') b._sums[k] = (b._sums[k] ?? 0) + v;
    }
  }

  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, b]) => {
      const out = { datetime: bucketKeyToIso(key, granularity) };
      for (const [k, sum] of Object.entries(b._sums)) {
        out[k] = Math.round(sum / b._n * 100) / 100;
      }
      return out;
    });
}

// ── /api/data ────────────────────────────────────────────────────────────────
// ?source=power|readings  ?device=ciat|deye  ?from=ISO  ?to=ISO
// ?granularity=raw|5m|10m|15m|20m|1h|1d|1mo|1y
app.get('/api/data', async (req, res) => {
  try {
    const { source = 'power', device, from, to, granularity = '10m' } = req.query;
    const since = from ? new Date(from) : new Date(Date.now() - 24 * 3600 * 1000);
    const until = to   ? new Date(to)   : new Date();

    const colName = source === 'power' ? 'readings_power' : 'readings';
    const col = db.collection(colName);

    const deviceVal = device ? ({ deye: DEYE_ID, ciat: CIAT_ID }[device.toLowerCase()] ?? new RegExp(device, 'i')) : null;
    const isCiat = source === 'power' || device?.toLowerCase() === 'ciat';
    const filter = deviceVal
      ? { 'metadata.deviceId': deviceVal, ...tsRange(since, until, isCiat) }
      : tsRange(since, until, isCiat);

    let docs;
    const ms = GRAN_MS[granularity];

    if (ms) {
      // Bucketing en MongoDB: un doc por cubo temporal → 10-100× menos datos transferidos
      const tsMs = tsMsExpr();
      const pipeline = [
        { $match: filter },
        { $sort: { ts: 1 } },
        { $group: {
          _id: { $subtract: [tsMs, { $mod: [tsMs, ms] }] },
          doc: { $first: '$$ROOT' },
        }},
        { $replaceRoot: { newRoot: '$doc' } },
        { $sort: { ts: 1 } },
      ];
      docs = await col.aggregate(pipeline, { allowDiskUse: true }).toArray();
    } else if (granularity === '1d' || granularity === '1mo' || granularity === '1y') {
      const fmt = granularity === '1y' ? '%Y' : granularity === '1mo' ? '%Y-%m' : '%Y-%m-%d';
      const tsDate = { $convert: { input: '$ts', to: 'date', onError: new Date(0), onNull: new Date(0) } };
      const pipeline = [
        { $match: filter },
        { $sort: { ts: 1 } },
        { $group: {
          _id: { $dateToString: { format: fmt, date: tsDate } },
          doc: { $first: '$$ROOT' },
        }},
        { $replaceRoot: { newRoot: '$doc' } },
        { $sort: { ts: 1 } },
      ];
      docs = await col.aggregate(pipeline, { allowDiskUse: true }).toArray();
    } else if (granularity === 'raw') {
      const rangeMs  = until.getTime() - since.getTime();
      // Con datos cada 30 s, un día completo produce 2880 docs.
      // Bajamos el umbral a 30 s para que rangeMs/2000 ≥ 30 000 (≥ ~16,7 h)
      // active el pipeline y evite el límite de 2000 docs y los duplicados por minuto.
      const sampleMs = Math.max(30_000, Math.floor(rangeMs / 2_000));
      if (sampleMs >= 30_000) {
        const tsMs = tsMsExpr();
        const pipeline = [
          { $match: filter },
          { $sort: { ts: 1 } },
          { $group: {
            _id: { $subtract: [tsMs, { $mod: [tsMs, sampleMs] }] },
            doc: { $first: '$$ROOT' },
          }},
          { $replaceRoot: { newRoot: '$doc' } },
          { $sort: { ts: 1 } },
        ];
        docs = await col.aggregate(pipeline, { allowDiskUse: true }).toArray();
      } else {
        docs = await col.find(filter).sort({ ts: 1 }).limit(5_000).toArray();
      }
    } else {
      docs = await col.find(filter).sort({ ts: 1 }).limit(50_000).toArray();
    }

    trackRU(`data_${source}_${granularity}`, await lastRU());
    console.log(`/api/data source=${source} device=${device ?? '-'} granularity=${granularity} → ${docs.length} docs`);
    res.json(agregateData(docs, granularity));
  } catch (err) {
    console.error('/api/data error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Ayudantes de zona horaria (Europe/Madrid) ─────────────────────────────────
// Devuelve el instante UTC que corresponde a la medianoche del día
// en que cae `date` según la hora de Madrid.
function madridMidnight(date = new Date()) {
  const localStr = date.toLocaleString('sv', { timeZone: 'Europe/Madrid' }); // "YYYY-MM-DD HH:MM:SS"
  const localMs  = new Date(localStr.replace(' ', 'T') + 'Z').getTime();    // Madrid local tratado como UTC
  const offsetMs = date.getTime() - localMs;                                  // p.ej. -7200000 en verano (UTC+2)
  const [datePart] = localStr.split(' ');
  const [y, m, d]  = datePart.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + offsetMs);
}

// Devuelve el lunes (00:00 Madrid) de la semana en que cae `date`.
function madridStartOfWeek(date = new Date()) {
  const midnight = madridMidnight(date);
  const dowStr   = new Intl.DateTimeFormat('en', {
    timeZone: 'Europe/Madrid', weekday: 'short',
  }).format(midnight);
  const dow             = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(dowStr);
  const daysSinceMonday = dow === 0 ? 6 : dow - 1;
  return new Date(midnight.getTime() - daysSinceMonday * 86_400_000);
}

// ── Cálculo de totales para un intervalo ──────────────────────────────────────
// Usa aggregation en lugar de find().toArray() para reducir documentos transferidos:
// - 2 pipelines en paralelo → 2 RU en lugar de 3 find completos
// - Agrupa por cubo de 10 min en BD, transfiere ~144 filas/día en vez de ~2880
async function computeTotals(since, until) {
  const tr   = tsRange(since, until);
  const tsMs = tsMsExpr();
  const H    = 10 / 60;

  // DEYE almacena ts como BSON Date → filtro directo sin $or (más barato en Cosmos DB)
  const [deyeResult, powerResult] = await Promise.all([
    db.collection('readings').aggregate([
      { $match: { 'metadata.deviceId': DEYE_ID, ts: { $gte: since, $lte: until } } },
      { $group: {
          _id:       { $subtract: [tsMs, { $mod: [tsMs, BUCKET_MS] }] },
          pvSolarW:  { $first: '$metrics.pv.totalSolarW'    },
          inverterW: { $first: '$metrics.inverter.totalW'   },
          gridW:     { $first: '$metrics.grid.totalW'       },
          batteryW:  { $first: '$metrics.battery.powerW'    },
      }},
      { $group: {
          _id:         null,
          pvSolarWSum: { $sum: { $ifNull: ['$pvSolarW', { $ifNull: ['$inverterW', 0] }] } },
          gridWSum:    { $sum: { $ifNull: ['$gridW',    0] } },
          batteryWSum: { $sum: { $ifNull: ['$batteryW', 0] } },
      }},
    ]).toArray(),

    db.collection('readings_power').aggregate([
      { $match: tr },
      { $group: {
          _id:     { $subtract: [tsMs, { $mod: [tsMs, BUCKET_MS] }] },
          climaKw: { $first: '$metrics.clima.potenciaTotalkW' },
      }},
      { $group: {
          _id:        null,
          climaKwSum: { $sum: { $ifNull: ['$climaKw', 0] } },
      }},
    ]).toArray(),
  ]);

  const deye  = deyeResult[0]  ?? {};
  const power = powerResult[0] ?? {};

  const pvGen =  (deye.pvSolarWSum  ?? 0) / 1000 * H;
  const grid  =  (deye.gridWSum     ?? 0) / 1000 * H;
  const bat   = -(deye.batteryWSum  ?? 0) / 1000 * H;
  const clima  = (power.climaKwSum  ?? 0) * H;

  const generacion     = pvGen + Math.max(0, -bat);
  const consumoOficina = pvGen + grid + bat;

  return {
    pvGeneration:     +pvGen.toFixed(2),
    gridDemand:       +grid.toFixed(2),
    batteryFlow:      +bat.toFixed(2),
    climaConsumption: +clima.toFixed(2),
    generacion:       +generacion.toFixed(2),
    consumoOficina:   +consumoOficina.toFixed(2),
  };
}

// ── /api/totals ──────────────────────────────────────────────────────────────
// ?period=day   → desde las 00:00 de hoy (hora Madrid) hasta ahora
//               + mismo intervalo del día anterior (para comparativa)
// ?period=week  → desde el lunes 00:00 de esta semana (hora Madrid) hasta ahora
//               + misma semana anterior (para comparativa)
app.get('/api/totals', async (req, res) => {
  try {
    const { period = 'day' } = req.query;

    const cached = totalsCache.get(period);
    if (cached && Date.now() - cached.ts < TOTALS_CACHE_TTL_MS) {
      return res.json(cached.data);
    }

    const now = new Date();

    let since, prevSince;
    if (period === 'week') {
      since     = madridStartOfWeek(now);
      prevSince = new Date(since.getTime() - 7 * 86_400_000);
    } else {
      since     = madridMidnight(now);
      prevSince = new Date(since.getTime() - 86_400_000);
    }

    const elapsed   = now.getTime() - since.getTime();
    const prevUntil = new Date(prevSince.getTime() + elapsed);

    const [current, prev] = await Promise.all([
      computeTotals(since, now),
      computeTotals(prevSince, prevUntil),
    ]);

    console.log(`[totals] period=${period} since=${since.toISOString()} cur.consumo=${current.consumoOficina} prev.consumo=${prev.consumoOficina}`);
    const data = { ...current, prev };
    totalsCache.set(period, { ts: Date.now(), data });
    trackRU(`totals_${period}`, await lastRU());
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── /api/control/hvac ────────────────────────────────────────────────────────
let hvacConfig = {
  maquina:     false,  // coil 120 — arranque/paro general del equipo
  setpoint:    22.0,
  hysteresis:  1.0,    // banda simétrica — registro 39
  compressors: [false, false, false, false],
};

app.get('/api/control/hvac', (req, res) => {
  res.json(hvacConfig);
});

app.post('/api/control/hvac', (req, res) => {
  const { maquina, setpoint, hysteresis, compressors } = req.body;
  if (typeof maquina    === 'boolean') hvacConfig.maquina    = maquina;
  if (typeof setpoint   === 'number')  hvacConfig.setpoint   = setpoint;
  if (typeof hysteresis === 'number')  hvacConfig.hysteresis = hysteresis;
  if (Array.isArray(compressors) && compressors.length === 4) hvacConfig.compressors = compressors;
  console.log('[hvac-control]', JSON.stringify(hvacConfig));
  res.json({ ok: true, config: hvacConfig });
});

// ── enviarConsigna() ─────────────────────────────────────────────────────────
// Inserta el comando en la colección `consignas_log` con estado 'pendiente'.
// El agente en la Raspberry Pi (agent-ciat.js) lo leerá, lo ejecutará sobre
// el equipo CIAT y actualizará el documento con el resultado.
// `modo` ('frio' | 'calor' | null) no se guarda en hvacConfig: solo viaja en el
// comando que lo pide, para que un modo antiguo en memoria nunca se reimponga al
// equipo en una consigna posterior.
async function enviarConsigna(config, origen, modo = null) {
  const doc = {
    ts:          new Date(),
    origen,                      // 'manual' | 'cron'
    estado:      'pendiente',    // pendiente → ejecutado | error
    modo,                        // null = no cambiar el modo actual del equipo
    maquina:     config.maquina,
    setpoint:    config.setpoint,
    hysteresis:  config.hysteresis,
    compressors: config.compressors,
    tsEjecutado: null,
    resultado:   null,
    error:       null,
  };

  const { insertedId } = await db.collection('consignas_log').insertOne(doc);
  console.log(`[consigna] Encolada _id=${insertedId} origen=${origen} setpoint=${config.setpoint}°C`);
  return insertedId;
}

// ── POST /api/consignas ──────────────────────────────────────────────────────
// Llamado por el frontend al pulsar "Aplicar configuración".
// Actualiza hvacConfig, llama a enviarConsigna() y devuelve el resultado.
app.post('/api/consignas', async (req, res) => {
  const { maquina, setpoint, hysteresis, compressors, modo } = req.body;
  if (modo != null && modo !== 'frio' && modo !== 'calor') {
    return res.status(400).json({ ok: false, error: "modo debe ser 'frio' o 'calor'" });
  }
  if (typeof maquina    === 'boolean') hvacConfig.maquina    = maquina;
  if (typeof setpoint   === 'number')  hvacConfig.setpoint   = setpoint;
  if (typeof hysteresis === 'number')  hvacConfig.hysteresis = hysteresis;
  if (Array.isArray(compressors) && compressors.length === 4) hvacConfig.compressors = compressors;

  try {
    const id = await enviarConsigna(hvacConfig, 'manual', modo ?? null);
    res.json({ ok: true, id, config: hvacConfig });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message, config: hvacConfig });
  }
});

// ── GET /api/consignas/log ───────────────────────────────────────────────────
// Devuelve los últimos N envíos registrados (para auditoría/debug).
app.get('/api/consignas/log', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 500);
    const docs  = await db.collection('consignas_log')
      .find({})
      .sort({ ts: -1 })
      .limit(limit)
      .toArray();
    res.json(docs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── /api/schedule  (CRUD programas horarios) ─────────────────────────────────
app.get('/api/schedule', async (req, res) => {
  try {
    const docs = await db.collection('schedules').find({}).toArray();
    res.json(docs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/schedule', async (req, res) => {
  try {
    const { nombre, activo = true, tipo = 'semanal', dias, fecha, festivos, tramos, ejecutado = false } = req.body;
    const doc = { nombre, activo, tipo, dias, fecha: fecha || null, festivos: festivos || [], tramos: tramos || [], ejecutado };
    const { insertedId } = await db.collection('schedules').insertOne(doc);
    res.json({ ok: true, _id: insertedId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/schedule/:id', async (req, res) => {
  try {
    const { nombre, activo, tipo, dias, fecha, festivos, tramos, ejecutado } = req.body;
    console.log(`[PUT /api/schedule/${req.params.id}] nombre="${nombre}" tipo=${tipo} ejecutado=${ejecutado}`);
    const result = await db.collection('schedules').updateOne(
      { _id: new ObjectId(req.params.id) },
      { $set: { nombre, activo, tipo, dias, fecha: fecha || null, festivos: festivos || [], tramos: tramos || [], ejecutado } }
    );
    console.log(`[PUT /api/schedule/${req.params.id}] matchedCount=${result.matchedCount} modifiedCount=${result.modifiedCount}`);
    res.json({ ok: true });
  } catch (err) {
    console.error(`[PUT /api/schedule/${req.params.id}] ERROR:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/schedule/:id', async (req, res) => {
  try {
    await db.collection('schedules').deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Gestión de usuarios (admin) ──────────────────────────────────────────────
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    // Se ordena aquí y no en la consulta: Cosmos DB rechaza ordenar por dos campos
    // sin un índice compuesto, y la colección solo tiene unos pocos usuarios.
    const users = await db.collection('users')
      .find({}, { projection: { hash: 0 } })
      .toArray();
    const cmp = (a, b) => String(a ?? '').localeCompare(String(b ?? ''));
    users.sort((a, b) => cmp(a.role, b.role) || cmp(a.username, b.username));
    res.json(users);
  } catch (err) {
    console.error('[GET /api/admin/users] ERROR:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/users/:username/password', requireAdmin, async (req, res) => {
  try {
    const { password } = req.body ?? {};
    if (!password || password.length < 8) {
      return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres' });
    }
    const hash   = await bcryptjs.hash(password, 12);
    const result = await db.collection('users').updateOne(
      { username: req.params.username },
      { $set: { hash } }
    );
    if (result.matchedCount === 0) return res.status(404).json({ error: 'Usuario no encontrado' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Panel de despliegue (admin) ──────────────────────────────────────────────
app.get('/api/admin/deploy/status', requireAdmin, async (req, res) => {
  try {
    const last = await db.collection('deploy_log').findOne({}, { sort: { ts: -1 } });
    res.json({
      lastDeploy: last ? new Date(last.ts).toLocaleString('es-ES') : null,
      branch:     last?.branch  || null,
      status:     last?.status  || null,
    });
  } catch (_) {
    res.json({ lastDeploy: null, branch: null, status: null });
  }
});

app.get('/api/admin/deploy/runs', requireAdmin, async (req, res) => {
  const GH_TOKEN = process.env.GITHUB_TOKEN;
  const GH_REPO  = process.env.GITHUB_REPO;
  if (!GH_TOKEN || !GH_REPO) return res.json({ ok: false, runs: [] });
  try {
    const ghRes = await fetch(
      `https://api.github.com/repos/${GH_REPO}/actions/runs?per_page=10`,
      { headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github.v3+json', 'User-Agent': 'BMS-OficinaRegenera' } }
    );
    if (!ghRes.ok) return res.json({ ok: false, runs: [] });
    const { workflow_runs } = await ghRes.json();
    res.json({
      ok: true,
      runs: workflow_runs.map(r => ({
        id:         r.id,
        status:     r.status,
        conclusion: r.conclusion,
        branch:     r.head_branch,
        createdAt:  r.created_at,
        url:        r.html_url,
        runNumber:  r.run_number,
      })),
    });
  } catch (err) {
    res.json({ ok: false, runs: [], error: err.message });
  }
});

app.post('/api/admin/deploy', requireAdmin, async (req, res) => {
  const { branch = 'main' } = req.body;
  const GH_TOKEN = process.env.GITHUB_TOKEN;
  const GH_REPO  = process.env.GITHUB_REPO; // e.g. "usuario/BMS-OficinaRegenera"

  try {
    await db.collection('deploy_log').insertOne({ ts: new Date(), branch, status: 'triggered' });
  } catch (_) {}

  if (!GH_TOKEN || !GH_REPO) {
    return res.json({
      ok:    false,
      error: 'GitHub Actions no configurado. Define GITHUB_TOKEN y GITHUB_REPO en las variables de entorno de Azure.',
    });
  }

  try {
    const ghRes = await fetch(`https://api.github.com/repos/${GH_REPO}/dispatches`, {
      method:  'POST',
      headers: {
        Authorization:  `Bearer ${GH_TOKEN}`,
        Accept:         'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        'User-Agent':   'BMS-OficinaRegenera',
      },
      body: JSON.stringify({ event_type: 'deploy-bms', client_payload: { branch } }),
    });
    if (ghRes.status === 204) {
      try { await db.collection('deploy_log').updateOne({ ts: { $gte: new Date(Date.now() - 5000) } }, { $set: { status: 'dispatched' } }); } catch (_) {}
      res.json({ ok: true });
    } else {
      const txt = await ghRes.text();
      res.json({ ok: false, error: `GitHub API ${ghRes.status}: ${txt}` });
    }
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ── Servir frontend (solo en producción) ────────────────────────────────────
if (IS_PROD) {
  const buildDir = path.join(__dirname, 'build');
  app.use(express.static(buildDir));
  app.use((req, res) => res.sendFile(path.join(buildDir, 'index.html')));
}
