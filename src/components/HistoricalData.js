import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import {
  LineChart, Line, AreaChart, Area, BarChart, Bar,
  XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
  usePlotArea, useXAxisInverseDataSnapScale, useYAxisInverseScale,
} from 'recharts';
import './HistoricalData.css';
import HVACControl from './HVACControl';
import ScheduleManager from './ScheduleManager';

import apiFetch, { API_BASE } from '../apiFetch';

const TABS = [
  { id: 'clima',    label: 'Clima',    icon: '🌬️' },
  { id: 'inversor', label: 'Inversor', icon: '☀️', source: 'readings', device: 'deye' },
];

// Sub-fuentes de la pestaña Clima
const CLIMA_SUBS = [
  { id: 'ciat',  label: 'Clima',   source: 'readings', device: 'ciat' },
  { id: 'power', label: 'Energía', source: 'power',    device: null   },
];

const GRANULARITIES = [
  { id: 'raw', label: 'Máx.' },
  { id: '5m',  label: '5 min' },
  { id: '10m', label: '10 min' },
  { id: '15m', label: '15 min' },
  { id: '20m', label: '20 min' },
  { id: '1h',  label: '1 hora' },
  { id: '1d',  label: 'Diaria' },
  { id: '1mo', label: 'Mensual' },
  { id: '1y',  label: 'Anual' },
];

const MAX_RANGE = {
  raw:  { ms: 7   * 86_400_000, label: '7 días' },
  '5m': { ms: 60  * 86_400_000, label: '60 días' },
  '10m':{ ms: 60  * 86_400_000, label: '60 días' },
  '15m':{ ms: 90  * 86_400_000, label: '90 días' },
  '20m':{ ms: 90  * 86_400_000, label: '90 días' },
  '1h': { ms: 365 * 86_400_000, label: '1 año' },
};

// Inserta un punto null entre dos muestras consecutivas cuando el hueco
// supera 3 veces el intervalo típico, para que Recharts muestre el corte.
function insertGapNulls(data) {
  if (data.length < 3) return data;
  const ts = data.slice(0, 20).map(d => new Date(d.datetime).getTime());
  const diffs = ts.slice(1).map((t, i) => t - ts[i]).filter(d => d > 0).sort((a, b) => a - b);
  if (diffs.length === 0) return data;
  const median = diffs[Math.floor(diffs.length / 2)];
  const threshold = median * 3;
  const result = [data[0]];
  for (let i = 1; i < data.length; i++) {
    const prev = new Date(data[i - 1].datetime).getTime();
    const curr = new Date(data[i].datetime).getTime();
    if (curr - prev > threshold) {
      result.push({ datetime: new Date((prev + curr) / 2).toISOString() });
    }
    result.push(data[i]);
  }
  return result;
}

function smartGranularity(from, to) {
  const ms = to - from;
  const h = 3_600_000, d = 86_400_000;
  if (ms <=  2 * h)   return 'raw';
  if (ms <= 12 * h)   return '5m';
  if (ms <=  3 * d)   return '15m';
  if (ms <=  7 * d)   return '1h';
  if (ms <= 60 * d)   return '1d';
  if (ms <= 730 * d)  return '1mo';
  return '1y';
}

// Series marcadas al abrir la pestaña Clima, en este orden
const DEFAULT_CLIMA_FIELDS = [
  'clima.tempTcoC',
  'clima.tempAmbienteC',
  'clima.tempExteriorC',
  'clima.setTempDisplayC',
  'clima.potenciaTotalkW',
];

// Si el origen no tiene ninguna de las anteriores, se marcan las 3 primeras
function defaultClimaSelection(fields) {
  const defaults = DEFAULT_CLIMA_FIELDS.filter(k => fields.includes(k));
  return new Set(defaults.length ? defaults : fields.slice(0, 3));
}

// Las potencias (kW, kVAr; no las energías kWh/kVArh) van en el eje secundario
const isPowerField = (key) => /(kW|kVAr)$/.test(key);

// Unidad según el final del nombre del campo ('' si no tiene: COP, factor de potencia, estados…)
const FIELD_UNITS = [
  [/kVArh$/, 'kVArh'], [/kVAr$/, 'kVAr'], [/[kK]Wh$/, 'kWh'], [/MWh$/, 'MWh'], [/kW$/, 'kW'],
  [/M3h$/, 'm³/h'], [/Ppm$/, 'ppm'], [/Rpm$/, 'rpm'], [/Bar$/, 'bar'], [/Hz$/, 'Hz'],
  [/Pct$/, '%'], [/Ah$/, 'Ah'],
  [/[a-z0-9]W$/, 'W'], [/[a-z0-9]V$/, 'V'], [/[a-z0-9]A$/, 'A'], [/[a-z0-9]C$/, '°C'],
];
const fieldUnit = (key) => FIELD_UNITS.find(([re]) => re.test(key))?.[1] ?? '';

// Marcas "redondas" (pasos de 1, 2, 2,5 o 5) dentro de un rango ampliado arbitrario
function niceTicks([min, max], count = 6) {
  const raw  = (max - min) / count;
  const pow  = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(m => m * pow).find(v => v >= raw);
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-6; v += step) ticks.push(+v.toFixed(6));
  return ticks;
}

// Se coloca dentro de la gráfica y guarda en `geomRef` el área de dibujo y las escalas
// inversas (píxel → dato), que hacen falta para traducir el rectángulo de zoom.
function ChartGeometry({ geomRef }) {
  const plot  = usePlotArea();
  const xAt   = useXAxisInverseDataSnapScale();
  const left  = useYAxisInverseScale('left');
  const right = useYAxisInverseScale('right');
  useEffect(() => { geomRef.current = { plot, xAt, left, right }; });
  return null;
}

const COLOR_PALETTE = [
  '#fbbf24','#60a5fa','#22d3ee','#f87171','#a78bfa','#34d399',
  '#fb923c','#818cf8','#2dd4bf','#f43f5e','#c084fc','#4ade80',
  '#f97316','#6366f1','#06b6d4','#e11d48','#9333ea','#10b981',
  '#84cc16','#f59e0b','#3b82f6','#14b8a6','#ef4444','#8b5cf6',
  '#ec4899','#0ea5e9','#d97706','#7c3aed','#059669','#dc2626',
];

/* ── Helpers ────────────────────────────────────────────────────────────────── */

// Agrupación de campos de clima por prefijo del nombre de campo.
// ⚠ El orden importa: se devuelve el PRIMER grupo cuyo prefijo coincide con startsWith.
// Prefijos basados en la columna "Nombre en BBDD" de la tabla Modbus de CIAT.
const CLIMA_FIELD_GROUPS = [
  [['temp', 'sobrecalent', 'setTemp', 'zonaMuertaTemp'],         'Temperaturas'],
  [['presion'],                                                   'Presiones'],
  [['potencia', 'potReactiva', 'corriente', 'factor'],           'Potencia eléctrica'],
  [['eerCop', 'seer', 'potTermica'],                             'Rendimiento'],
  [['elecEnergy', 'thEnergy', 'energiaReactiva', 'energia'],     'Energía acumulada'],
  [['caudal', 'velocidadFan'],                                   'Ventilación'],
  [['posicionEEV'],                                              'Válvulas EEV'],
  [['co2'],                                                      'Calidad del aire'],
  [['compresor', 'notSyson', 'arrForzado', 'disable', 'habOnOff'], 'Estado'],
];

const CLIMA_GROUP_ORDER = CLIMA_FIELD_GROUPS.map(([, g]) => g);

function climaSubgroup(fieldName) {
  for (const [prefixes, group] of CLIMA_FIELD_GROUPS) {
    if (prefixes.some(p => fieldName.startsWith(p))) return group;
  }
  return 'Otros';
}

function prettifyKey(dotKey) {
  const last = dotKey.split('.').pop();
  // La unidad final se separa antes, para no partirla ("Totalk W", "M Wh")
  const unit = last.match(/(kVArh|kVAr|[kK]Wh|MWh|kW)$/)?.[0] ?? '';
  const name = last.slice(0, last.length - unit.length)
    .replace(/([A-Z])/g, ' $1')
    .replace(/[_-]/g, ' ')
    .replace(/\b([a-z])/g, c => c.toUpperCase())
    .trim();
  return [name, unit.replace(/^K/, 'k')].filter(Boolean).join(' ');
}

function groupFromKey(dotKey) {
  const parts = dotKey.split('.');
  if (parts.length === 1) return 'General';
  if (parts[0] === 'clima') return climaSubgroup(parts[1] ?? '');
  const g = parts[0];
  return g.charAt(0).toUpperCase() + g.slice(1);
}

// Color propio para la potencia: el de la paleta se confunde con la temperatura exterior
const FIELD_COLORS = { 'clima.potenciaTotalkW': '#1d4ed8' };

function fieldColor(key, allFields) {
  if (FIELD_COLORS[key]) return FIELD_COLORS[key];
  const idx = allFields.indexOf(key);
  return COLOR_PALETTE[Math.max(0, idx) % COLOR_PALETTE.length];
}

// Devuelve { source, device } efectivos según el tab activo y la sub-fuente de Clima
function effectiveSource(tabId, climaSubId) {
  if (tabId === 'clima') {
    return CLIMA_SUBS.find(s => s.id === climaSubId) ?? CLIMA_SUBS[0];
  }
  return TABS.find(t => t.id === tabId);
}

function toLocalInput(date) {
  const d = new Date(date);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDatetime(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth()+1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatChartTick(isoStr, granularity) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  const pad = n => String(n).padStart(2, '0');
  if (granularity === '1y')  return `${d.getUTCFullYear()}`;
  if (granularity === '1mo') return `${pad(d.getUTCMonth()+1)}/${d.getUTCFullYear()}`;
  if (granularity === '1d')  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth()+1)}/${d.getUTCFullYear()}`;
  return `${pad(d.getDate())}/${pad(d.getMonth()+1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* ── Tooltip ────────────────────────────────────────────────────────────────── */
const CustomTooltip = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  return (
    <div className="custom-tooltip">
      <p className="tooltip-label">{formatDatetime(label)}</p>
      {payload.map((p) => (
        <div key={p.dataKey} className="tooltip-row" style={{ color: p.color }}>
          <span className="tooltip-name">{p.name}:</span>
          <span className="tooltip-value">{p.value != null ? p.value : '—'}</span>
        </div>
      ))}
    </div>
  );
};

/* ── CSV export ─────────────────────────────────────────────────────────────── */
function downloadCSV(data, selectedKeys, filename) {
  if (!data.length) return;
  const headers = ['datetime', ...selectedKeys];
  const rows = data.map(row => headers.map(h => `"${row[h] ?? ''}"`).join(','));
  const csvContent = [headers.join(','), ...rows].join('\n');
  const blob = new Blob(['﻿' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

/* ══════════════════════════════════════════════════════════════════════════════
   Componente principal
══════════════════════════════════════════════════════════════════════════════ */
export default function HistoricalData({ canControl = true, liveData }) {
  const now = new Date();
  const defaultFrom = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const [activeTab, setActiveTab]     = useState('clima');
  const [climaSubId, setClimaSubId]   = useState('ciat'); // sub-fuente activa en tab Clima
  const [chartType, setChartType]     = useState('area');
  const [showTable, setShowTable]     = useState(false);
  const [pageSize]                    = useState(20);
  const [page, setPage]               = useState(0);

  const [loading, setLoading]         = useState(false);
  const [apiError, setApiError]       = useState(null);
  const [histData, setHistData]       = useState([]);

  const [tabFields, setTabFields]             = useState({ clima: [], inversor: [] });
  const [tabFieldsLoading, setTabFieldsLoading] = useState(true);

  const [selectedFields, setSelectedFields]   = useState({ clima: new Set(), inversor: new Set() });
  const [openGroup, setOpenGroup]             = useState(null); // grupo cuyo desplegable está abierto
  const selectorRef = useRef(null);
  // Zoom por rectángulo: `zoom` = { x: {from, to} (ms) | null, left: [min, max] | null, right: … }
  // `drag` = rectángulo en dibujo, en píxeles relativos a la gráfica
  const [zoom, setZoom] = useState(null);
  const [drag, setDrag] = useState(null);
  const plotRef = useRef(null); // contenedor de la gráfica
  const geomRef = useRef(null); // lo rellena <ChartGeometry>

  const [draftFrom, setDraftFrom]     = useState(toLocalInput(defaultFrom));
  const [draftTo,   setDraftTo]       = useState(toLocalInput(now));
  const [appliedFrom, setAppliedFrom] = useState(defaultFrom);
  const [appliedTo,   setAppliedTo]   = useState(now);
  const [draftGranularity, setDraftGranularity] = useState(() => smartGranularity(defaultFrom, now));
  const [granularity,      setGranularity]      = useState(() => smartGranularity(defaultFrom, now));

  const [showHVACControl,   setShowHVACControl]   = useState(false);
  const [showScheduleManager, setShowScheduleManager] = useState(false);

  /* ── Carga de campos ────────────────────────────────────────────────────── */

  async function loadFields(source, device) {
    const params = new URLSearchParams({ source });
    if (device) params.set('device', device);
    const res = await apiFetch(`/api/fields?${params}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // Carga inicial: Clima/ciat + Inversor
  useEffect(() => {
    let cancelled = false;
    async function init() {
      setTabFieldsLoading(true);
      const [climaF, inversorF] = await Promise.allSettled([
        loadFields('readings', 'ciat'),
        loadFields('readings', 'deye'),
      ]);
      if (cancelled) return;
      const clima    = climaF.status    === 'fulfilled' ? climaF.value    : [];
      const inversor = inversorF.status === 'fulfilled' ? inversorF.value : [];
      setTabFields({ clima, inversor });
      setSelectedFields({
        clima:    defaultClimaSelection(clima),
        inversor: new Set(inversor.slice(0, 3)),
      });
      setTabFieldsLoading(false);
    }
    init().catch(() => { if (!cancelled) setTabFieldsLoading(false); });
    return () => { cancelled = true; };
  }, []); // eslint-disable-line

  // Recarga campos de Clima cuando cambia la sub-fuente
  useEffect(() => {
    if (activeTab !== 'clima') return;
    let cancelled = false;
    const sub = CLIMA_SUBS.find(s => s.id === climaSubId) ?? CLIMA_SUBS[0];
    loadFields(sub.source, sub.device)
      .then(fields => {
        if (cancelled) return;
        setTabFields(prev => ({ ...prev, clima: fields }));
        setSelectedFields(prev => ({ ...prev, clima: defaultClimaSelection(fields) }));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [climaSubId]); // eslint-disable-line

  /* ── Fetch de datos ─────────────────────────────────────────────────────── */
  const doFetch = useCallback(async (from, to, tabId, subId, gran) => {
    const eff = effectiveSource(tabId, subId);
    if (!eff) return;
    setLoading(true);
    setApiError(null);
    try {
      const params = new URLSearchParams({
        source:      eff.source,
        from:        from.toISOString(),
        to:          to.toISOString(),
        granularity: gran,
      });
      if (eff.device) params.set('device', eff.device);
      const res = await apiFetch(`/api/data?${params}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const result = await res.json();
      if (result.length === 0) {
        setApiError('La API respondió correctamente pero no hay datos en este rango de fechas.');
      }
      setHistData(result);
    } catch (err) {
      setApiError(`Error al conectar con la API: ${err.message}. Comprueba que el servidor está corriendo (${API_BASE}).`);
      setHistData([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    doFetch(appliedFrom, appliedTo, activeTab, climaSubId, granularity);
  }, [appliedFrom, appliedTo, activeTab, climaSubId, granularity]); // eslint-disable-line

  /* ── Filtro de fechas ───────────────────────────────────────────────────── */
  const rangeError = useMemo(() => {
    const limit = MAX_RANGE[draftGranularity];
    if (!limit) return null;
    const ms = new Date(draftTo).getTime() - new Date(draftFrom).getTime();
    if (ms > limit.ms) return `La granularidad "${GRANULARITIES.find(g => g.id === draftGranularity)?.label}" admite un máximo de ${limit.label} por consulta.`;
    return null;
  }, [draftFrom, draftTo, draftGranularity]);

  const applyFilter = () => {
    if (rangeError) return;
    setAppliedFrom(new Date(draftFrom));
    setAppliedTo(new Date(draftTo));
    setGranularity(draftGranularity);
    setPage(0);
  };

  const applyLast24h = () => {
    const t = new Date();
    const f = new Date(t.getTime() - 24 * 60 * 60 * 1000);
    setDraftFrom(toLocalInput(f));
    setDraftTo(toLocalInput(t));
    setAppliedFrom(f);
    setAppliedTo(t);
    const sg = smartGranularity(f, t);
    setDraftGranularity(sg);
    setGranularity(sg);
    setPage(0);
  };

  /* ── Selección de campos ────────────────────────────────────────────────── */
  const toggleField = useCallback((key) => {
    setSelectedFields(prev => {
      const next = new Set(prev[activeTab]);
      if (next.has(key)) next.delete(key); else next.add(key);
      return { ...prev, [activeTab]: next };
    });
  }, [activeTab]);

  const selectAll = useCallback(() => {
    setSelectedFields(prev => ({ ...prev, [activeTab]: new Set(tabFields[activeTab]) }));
  }, [activeTab, tabFields]);

  const clearAll = useCallback(() => {
    setSelectedFields(prev => ({ ...prev, [activeTab]: new Set() }));
  }, [activeTab]);

  // Marca (on) o desmarca todas las variables de un grupo sin tocar las de los demás
  const setGroupSelection = useCallback((group, on) => {
    const keys = (tabFields[activeTab] ?? []).filter(k => groupFromKey(k) === group);
    setSelectedFields(prev => {
      const next = new Set(prev[activeTab]);
      keys.forEach(k => (on ? next.add(k) : next.delete(k)));
      return { ...prev, [activeTab]: next };
    });
  }, [activeTab, tabFields]);

  // Cierra el desplegable al hacer clic fuera o pulsar Escape, y al cambiar de pestaña
  useEffect(() => { setOpenGroup(null); }, [activeTab, climaSubId]);
  useEffect(() => {
    if (!openGroup) return;
    const onDown = (e) => { if (selectorRef.current && !selectorRef.current.contains(e.target)) setOpenGroup(null); };
    const onKey  = (e) => { if (e.key === 'Escape') setOpenGroup(null); };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openGroup]);

  /* ── Derivados ──────────────────────────────────────────────────────────── */
  const currentFields   = useMemo(() => tabFields[activeTab]     ?? [], [tabFields, activeTab]);
  const currentSelected = useMemo(() => selectedFields[activeTab] ?? new Set(), [selectedFields, activeTab]);

  const currentGroups = useMemo(() => {
    const groups = [...new Set(currentFields.map(groupFromKey))];
    return groups.sort((a, b) => {
      const ia = CLIMA_GROUP_ORDER.indexOf(a);
      const ib = CLIMA_GROUP_ORDER.indexOf(b);
      if (ia === -1 && ib === -1) return a.localeCompare(b);
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    });
  }, [currentFields]);

  // Variables de cada grupo, en el orden en que llegan de la API
  const fieldsByGroup = useMemo(() => {
    const map = {};
    currentFields.forEach(k => { (map[groupFromKey(k)] ??= []).push(k); });
    return map;
  }, [currentFields]);

  const activeMetrics = useMemo(() => (
    [...currentSelected]
      .filter(k => currentFields.includes(k))
      .map(k => ({ key: k, name: prettifyKey(k), color: fieldColor(k, currentFields) }))
  ), [currentSelected, currentFields]);

  // Al cargar datos nuevos (otro rango, granularidad o pestaña) el zoom deja de tener sentido
  useEffect(() => { setZoom(null); setDrag(null); }, [histData]);
  // Al cambiar las series, los rangos verticales pueden dejarlas fuera: solo se conserva el de tiempo
  useEffect(() => {
    setZoom(z => (z?.x ? { x: z.x, left: null, right: null } : null));
  }, [currentSelected]);

  // Posición del ratón en la gráfica, limitada al área de dibujo
  const pointIn = (e) => {
    const { plot } = geomRef.current ?? {};
    const box = plotRef.current?.getBoundingClientRect();
    if (!plot || !box) return null;
    const x = e.clientX - box.left;
    const y = e.clientY - box.top;
    return {
      x: Math.min(Math.max(x, plot.x), plot.x + plot.width),
      y: Math.min(Math.max(y, plot.y), plot.y + plot.height),
      inside: x >= plot.x && x <= plot.x + plot.width && y >= plot.y && y <= plot.y + plot.height,
    };
  };

  // Convierte el rectángulo dibujado en rangos de tiempo y de cada eje vertical.
  // Un arrastre casi horizontal solo amplía el tiempo; uno casi vertical, solo los valores.
  const applyZoom = ({ x0, y0, x1, y1 }) => {
    const { xAt, left, right } = geomRef.current ?? {};
    const MIN_PX = 8;
    let x = null;
    if (Math.abs(x1 - x0) >= MIN_PX && xAt) {
      const t1 = new Date(xAt(Math.min(x0, x1))).getTime();
      const t2 = new Date(xAt(Math.max(x0, x1))).getTime();
      if (!isNaN(t1) && !isNaN(t2) && t1 !== t2) x = { from: Math.min(t1, t2), to: Math.max(t1, t2) };
    }
    const rangeOf = (scale) => {
      if (Math.abs(y1 - y0) < MIN_PX || !scale) return null;
      const v = [Number(scale(y0)), Number(scale(y1))].sort((a, b) => a - b);
      return v.every(Number.isFinite) && v[0] < v[1] ? v.map(n => +n.toFixed(3)) : null;
    };
    const l = rangeOf(left);
    const r = rangeOf(right);
    if (!x && !l && !r) return; // simple clic: no es una selección
    setZoom(prev => ({ x: x ?? prev?.x ?? null, left: l ?? prev?.left ?? null, right: r ?? prev?.right ?? null }));
  };

  const onPlotMouseDown = (e) => {
    // Doble clic = quitar zoom. Se mira aquí (detail === 2) porque Recharts repinta el trazo
    // bajo el cursor y el navegador no llega a emitir el evento dblclick.
    if (e.detail === 2) { setZoom(null); return; }
    if (e.button !== 0) return;
    const start = pointIn(e);
    if (!start?.inside) return;
    e.preventDefault(); // evita seleccionar texto al arrastrar

    // Los escuchadores van en window para seguir el arrastre aunque salga de la gráfica
    let rect = { x0: start.x, y0: start.y, x1: start.x, y1: start.y };
    const onMove = (ev) => {
      const p = pointIn(ev);
      if (!p) return;
      rect = { ...rect, x1: p.x, y1: p.y };
      setDrag(rect);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      setDrag(null);
      applyZoom(rect);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // El servidor ya agregó: solo limitamos el nº de puntos en el gráfico.
  // Con zoom se parte de los datos completos del tramo, así que aparece más detalle.
  const displayData  = useMemo(() => {
    const range = zoom?.x;
    let data = range
      ? histData.filter(r => { const t = new Date(r.datetime).getTime(); return t >= range.from && t <= range.to; })
      : histData;
    if (data.length > 500) {
      const step = Math.ceil(data.length / 500);
      data = data.filter((_, i) => i % step === 0);
    }
    return insertGapNulls(data);
  }, [histData, zoom?.x]);

  const pagedData  = histData.slice(page * pageSize, (page + 1) * pageSize);
  const totalPages = Math.ceil(histData.length / pageSize);

  /* ── Render gráfico ─────────────────────────────────────────────────────── */
  const renderChart = () => {
    if (activeMetrics.length === 0) {
      return <div className="chart-loading">Selecciona al menos una variable.</div>;
    }
    const tickInterval = Math.max(0, Math.floor(displayData.length / 8) - 1);
    const xAxis   = (
      <XAxis dataKey="datetime" tickFormatter={s => formatChartTick(s, granularity)}
        tick={{ fill: '#475569', fontSize: 10 }} tickLine={false}
        axisLine={{ stroke: '#1e293b' }} interval={tickInterval} />
    );
    // Eje izquierdo para el resto de variables, derecho (secundario) para potencias
    const axisOf    = (key) => (isPowerField(key) ? 'right' : 'left');
    const hasLeft   = activeMetrics.some(m => axisOf(m.key) === 'left');
    const powerKeys = activeMetrics.filter(m => axisOf(m.key) === 'right').map(m => m.key);
    const mainAxis  = hasLeft ? 'left' : 'right'; // referencia para la rejilla y el zoom
    const axisProps = {
      tick: { fill: '#475569', fontSize: 11 }, tickLine: false, axisLine: false,
      tickFormatter: v => +Number(v).toFixed(2),
    };
    // Con zoom vertical el eje se fija al rango dibujado y se recorta lo que quede fuera
    const zoomProps = (side) => (zoom?.[side]
      ? { type: 'number', domain: zoom[side], allowDataOverflow: true, ticks: niceTicks(zoom[side]) }
      : {});
    const axisLabel = (value, side) => (value ? {
      value, angle: side === 'left' ? -90 : 90, position: side === 'left' ? 'insideLeft' : 'insideRight',
      fill: '#475569', fontSize: 11,
    } : undefined);
    // Unidad del eje izquierdo: la de la primera variable seleccionada de ese eje
    const firstLeft = activeMetrics.find(m => axisOf(m.key) === 'left');
    const leftUnit  = firstLeft ? fieldUnit(firstLeft.key) : '';
    const powerUnit = ['kW', 'kVAr'].filter(u => powerKeys.some(k => k.endsWith(u))).join(' / ');
    const yAxis     = [
      hasLeft && (
        <YAxis key="left" yAxisId="left" width={55} {...axisProps} {...zoomProps('left')}
          label={axisLabel(leftUnit, 'left')} />
      ),
      powerKeys.length > 0 && (
        <YAxis key="right" yAxisId="right" orientation="right" width={60} {...axisProps} {...zoomProps('right')}
          label={axisLabel(powerUnit, 'right')} />
      ),
    ];
    const grid    = <CartesianGrid yAxisId={mainAxis} strokeDasharray="3 3" stroke="#1e293b" vertical={false} />;
    const tooltip = <Tooltip content={<CustomTooltip />} />;
    const legend  = <Legend wrapperStyle={{ paddingTop: '20px', fontSize: '12px', color: '#94a3b8' }} />;
    const common  = { data: displayData, margin: { top: 10, right: powerKeys.length ? 0 : 30, left: 0, bottom: 0 } };
    const geometry = <ChartGeometry geomRef={geomRef} />;

    if (chartType === 'bar') return (
      <BarChart {...common}>{grid}{xAxis}{yAxis}{tooltip}{legend}{geometry}
        {activeMetrics.map(m => (
          <Bar key={m.key} yAxisId={axisOf(m.key)} dataKey={m.key} name={m.name} fill={m.color} opacity={0.8} radius={[2,2,0,0]} />
        ))}
      </BarChart>
    );

    if (chartType === 'line') return (
      <LineChart {...common}>{grid}{xAxis}{yAxis}{tooltip}{legend}{geometry}
        {activeMetrics.map(m => (
          <Line key={m.key} yAxisId={axisOf(m.key)} type="monotone" dataKey={m.key} name={m.name}
            stroke={m.color} strokeWidth={2} dot={false} activeDot={{ r: 4 }} connectNulls={false} />
        ))}
      </LineChart>
    );

    return (
      <AreaChart {...common}>
        <defs>
          {activeMetrics.map(m => (
            <linearGradient key={m.key} id={`grad-${m.key}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%"  stopColor={m.color} stopOpacity={0.25} />
              <stop offset="95%" stopColor={m.color} stopOpacity={0}    />
            </linearGradient>
          ))}
        </defs>
        {grid}{xAxis}{yAxis}{tooltip}{legend}{geometry}
        {activeMetrics.map(m => (
          <Area key={m.key} yAxisId={axisOf(m.key)} type="monotone" dataKey={m.key} name={m.name}
            stroke={m.color} strokeWidth={2} fill={`url(#grad-${m.key})`}
            dot={false} activeDot={{ r: 4 }} connectNulls={false} />
        ))}
      </AreaChart>
    );
  };

  // Texto con los rangos ampliados: tiempo y, si los hay, valores de cada eje
  const zoomLabel = zoom && [
    zoom.x && `${formatDatetime(new Date(zoom.x.from).toISOString())} — ${formatDatetime(new Date(zoom.x.to).toISOString())}`,
    ...['left', 'right'].map(side => {
      const first = activeMetrics.find(m => isPowerField(m.key) === (side === 'right'));
      return zoom[side] && first && `${+zoom[side][0].toFixed(1)} a ${+zoom[side][1].toFixed(1)} ${fieldUnit(first.key)}`.trim();
    }),
  ].filter(Boolean).join(' · ');

  /* ── Render ─────────────────────────────────────────────────────────────── */
  return (
    <div className="historical-section">

      {/* Header */}
      <div className="historical-header">
        <div className="historical-title">
          <h2>Histórico de Datos</h2>
          <span className="historical-range">
            {formatDatetime(appliedFrom.toISOString())} — {formatDatetime(appliedTo.toISOString())}
            {loading
              ? <span className="loading-indicator"> · Cargando…</span>
              : <span> · {histData.length} registros</span>}
          </span>
        </div>
        <div className="historical-actions">
          {canControl && (
            <button className="hvac-control-btn" onClick={() => setShowHVACControl(true)}>
              ❄️ Control CIAT
            </button>
          )}
          {canControl && (
            <button className="schedule-control-btn" onClick={() => setShowScheduleManager(true)}>
              🕐 Programar
            </button>
          )}
          <div className="chart-type-selector">
            {['area', 'line', 'bar'].map(type => (
              <button key={type} className={`chart-type-btn ${chartType === type ? 'active' : ''}`}
                onClick={() => setChartType(type)}>
                {type === 'area' ? 'Área' : type === 'line' ? 'Línea' : 'Barras'}
              </button>
            ))}
          </div>
          <button className="toggle-table-btn" onClick={() => setShowTable(v => !v)}>
            {showTable ? '📊 Ver Gráfica' : '📋 Ver Tabla'}
          </button>
          <button className="download-btn"
            onClick={() => downloadCSV(
              histData,
              [...currentSelected],
              `regenera-${activeTab}-${climaSubId}-${new Date().toISOString().split('T')[0]}.csv`,
            )}>
            ⬇ CSV
          </button>
        </div>
      </div>

      {/* Filtro de fechas */}
      <div className="date-filter-bar">
        <span className="date-filter-label">Filtro:</span>
        <div className="date-filter-group">
          <label className="date-filter-item">
            <span>Desde</span>
            <input type="datetime-local" value={draftFrom}
              onChange={e => setDraftFrom(e.target.value)} className="datetime-input" />
          </label>
          <label className="date-filter-item">
            <span>Hasta</span>
            <input type="datetime-local" value={draftTo}
              onChange={e => setDraftTo(e.target.value)} className="datetime-input" />
          </label>
        </div>
        <div className="granularity-selector">
          {GRANULARITIES.map(g => (
            <button
              key={g.id}
              className={`granularity-btn ${draftGranularity === g.id ? 'active' : ''}`}
              onClick={() => setDraftGranularity(g.id)}
              disabled={loading}
            >{g.label}</button>
          ))}
        </div>
        <div className="date-filter-actions">
          <button className="filter-apply-btn" onClick={applyFilter} disabled={loading || !!rangeError}>Aplicar</button>
          <button className="filter-preset-btn" onClick={applyLast24h} disabled={loading}>Últimas 24h</button>
        </div>
        {rangeError && (
          <div className="range-error-msg">⚠ {rangeError}</div>
        )}
      </div>

      {/* Tabs principales */}
      <div className="tab-bar">
        {TABS.map(tab => (
          <button key={tab.id} className={`tab-btn ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => { setActiveTab(tab.id); setPage(0); }}>
            <span>{tab.icon}</span> {tab.label}
          </button>
        ))}
      </div>

      {/* Selector de variables */}
      <div className="clima-selector">
        {/* Sub-fuentes + acciones — solo visible en tab Clima */}
        {!tabFieldsLoading && activeTab === 'clima' && (
          <div className="selector-top-row">
            <div className="subsource-bar">
              {CLIMA_SUBS.map(sub => (
                <button
                  key={sub.id}
                  className={`subsource-btn ${climaSubId === sub.id ? 'active' : ''}`}
                  onClick={() => { setClimaSubId(sub.id); setPage(0); }}
                >
                  {sub.label}
                </button>
              ))}
            </div>
            {currentFields.length > 0 && (
              <div className="selector-actions">
                <button className="clima-group-btn select-all-btn" onClick={selectAll}>
                  Seleccionar todo
                </button>
                <button className="clima-group-btn" onClick={clearAll}>Limpiar</button>
              </div>
            )}
          </div>
        )}

        {/* Contenido según estado */}
        {tabFieldsLoading ? (
          <div className="fields-loading-msg">Cargando variables disponibles…</div>
        ) : currentFields.length === 0 ? (
          <div className="fields-loading-msg">No se encontraron variables para este origen.</div>
        ) : (
          <>
            {/* Series a mostrar: un desplegable por grupo, con contador de seleccionadas */}
            <div className="series-picker" ref={selectorRef}>
              <span className="series-picker-label">Series a mostrar:</span>
              {currentGroups.map(g => {
                const keys     = fieldsByGroup[g] ?? [];
                const nSel     = keys.filter(k => currentSelected.has(k)).length;
                const isOpen   = openGroup === g;
                return (
                  <div key={g} className="series-dd">
                    <button
                      type="button"
                      className={`series-dd-btn ${isOpen ? 'open' : ''} ${nSel > 0 ? 'has-sel' : ''}`}
                      aria-expanded={isOpen}
                      onClick={() => setOpenGroup(isOpen ? null : g)}
                    >
                      <span className="series-dd-name">{g}</span>
                      <span className="series-dd-count">{nSel}</span>
                      <span className="series-dd-caret">{isOpen ? '▲' : '▼'}</span>
                    </button>

                    {isOpen && (
                      <div className="series-dd-panel">
                        <div className="series-dd-actions">
                          <button type="button" className="series-dd-link" onClick={() => setGroupSelection(g, true)}>Todas</button>
                          <button type="button" className="series-dd-link" onClick={() => setGroupSelection(g, false)}>Ninguna</button>
                        </div>
                        <div className="series-dd-list">
                          {keys.map(key => {
                            const color = fieldColor(key, currentFields);
                            const sel   = currentSelected.has(key);
                            return (
                              <div key={key} className="series-item">
                                <span className="series-item-name">
                                  <span className="series-item-swatch" style={{ background: color }} />
                                  {prettifyKey(key)}
                                </span>
                                <button
                                  type="button"
                                  className={`series-pill ${sel ? 'on' : ''}`}
                                  style={sel ? { borderColor: color, background: color + '26', color: '#1e293b' } : {}}
                                  aria-pressed={sel}
                                  onClick={() => toggleField(key)}
                                >{sel ? 'Mostrada' : 'Mostrar'}</button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              {activeTab !== 'clima' && (
                <div className="selector-actions">
                  <button className="clima-group-btn select-all-btn" onClick={selectAll}>
                    Seleccionar todo
                  </button>
                  <button className="clima-group-btn" onClick={clearAll}>Limpiar</button>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Error de API */}
      {apiError && (
        <div className="api-error-banner">
          <span className="api-error-icon">⚠</span>
          {apiError}
          <button className="api-error-retry" onClick={() => doFetch(appliedFrom, appliedTo, activeTab, climaSubId, granularity)}>
            Reintentar
          </button>
        </div>
      )}

      {/* Contenido */}
      {!showTable ? (
        <div className="chart-container">
          {!loading && histData.length > 0 && (
            <div className="chart-zoom-bar">
              {zoom ? (
                <>
                  <span className="chart-zoom-range">🔍 {zoomLabel}</span>
                  <button className="chart-zoom-reset" onClick={() => setZoom(null)}>↺ Restablecer zoom</button>
                </>
              ) : (
                <span className="chart-zoom-hint">Dibuja un rectángulo sobre la gráfica para ampliar</span>
              )}
            </div>
          )}
          {loading ? (
            <div className="chart-loading">Cargando datos…</div>
          ) : histData.length === 0 ? (
            <div className="chart-loading">Sin datos en el rango seleccionado.</div>
          ) : (
            <div className="chart-plot" ref={plotRef} onMouseDown={onPlotMouseDown}>
              <ResponsiveContainer width="100%" height={420}>
                {renderChart()}
              </ResponsiveContainer>
              {drag && (
                <div className="chart-zoom-rect" style={{
                  left:   Math.min(drag.x0, drag.x1),
                  top:    Math.min(drag.y0, drag.y1),
                  width:  Math.abs(drag.x1 - drag.x0),
                  height: Math.abs(drag.y1 - drag.y0),
                }} />
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="table-container">
          <table className="data-table">
            <thead>
              <tr>
                <th>Fecha y Hora</th>
                {[...currentSelected].filter(k => currentFields.includes(k)).map(k => (
                  <th key={k}>{prettifyKey(k)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pagedData.map((row, i) => (
                <tr key={i} className={i % 2 === 0 ? 'even' : 'odd'}>
                  <td>{formatDatetime(row.datetime)}</td>
                  {[...currentSelected].filter(k => currentFields.includes(k)).map(k => (
                    <td key={k}>{row[k] != null ? row[k] : '—'}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <div className="pagination">
            <button onClick={() => setPage(p => Math.max(0, p-1))} disabled={page === 0}>← Anterior</button>
            <span>Página {page+1} de {totalPages} — {histData.length} registros</span>
            <button onClick={() => setPage(p => Math.min(totalPages-1, p+1))} disabled={page === totalPages-1}>Siguiente →</button>
          </div>
        </div>
      )}

      {showHVACControl     && <HVACControl      onClose={() => setShowHVACControl(false)} maquinaArrancada={liveData?.maquinaArrancada} clima={liveData?.clima} />}
      {showScheduleManager && <ScheduleManager  onClose={() => setShowScheduleManager(false)} />}
    </div>
  );
}
