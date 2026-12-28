// app.js — hämtning från Nightscout + rendering. Samma dataflöde som iOS-appen:
// 3 dygn första gången, sedan inkrementellt; behandlingar senaste 3h hämtas om varje gång.
import * as C from "./calc.js";

const H = 3_600_000;
const HISTORY = 3 * 24 * H;          // grafen kan scrollas 3 dygn bakåt
const TX_WINDOW = HISTORY + 8 * H;   // + max DIA så de äldsta IOB-punkterna blir rätt
const TX_REFETCH = 3 * H;            // Tandem/Control-IQ synkar sent
const POLL_MS = 60_000;
const RANGES = [1, 3, 6, 12, 24];
const STORE_KEY = "t1d-web-config";
// Livslängd för nål/sensor — appens standardvärden
const SITE_DAYS = 3, SENSOR_DAYS = 10;

// MARK: - Local State

const state = {
  entries: [], treatments: [],
  profile: { basal: [], dia: 4, carbsHr: 20 },
  units: "mmol", lowMgdl: 70, highMgdl: 180,
  sensorStart: null, siteChange: null,
  isEntriesLoaded: false, isTreatmentsLoaded: false, lastEntryDate: null,
  derived: { basal: [], iob: [], cob: [], forecast: [], pumpSync: null },
};
const view = { rangeHours: 6, isLive: true };
let config = loadConfig();
let chart, pollTimer;

const $ = (id) => document.getElementById(id);

// MARK: - Config

function loadConfig() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) ?? null; } catch { return null; }
}
function saveConfig(c) {
  try { c ? localStorage.setItem(STORE_KEY, JSON.stringify(c)) : localStorage.removeItem(STORE_KEY); } catch {}
}

// MARK: - Fetch Helpers

async function api(path, params = {}) {
  const url = new URL(config.url.replace(/\/+$/, "") + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("token", config.token);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

// [since, nu] i dygnsbitar så att `count` aldrig kapar äldre poster; nyaste biten öppen uppåt
function dayChunks(since) {
  const now = Date.now(), out = [];
  for (let from = since; from < now; from += 24 * H) out.push([from, from + 24 * H < now ? from + 24 * H : null]);
  return out.length ? out : [[since, null]];
}

// MARK: - Fetch Entries

async function fetchEntries(since) {
  const parts = await Promise.all(dayChunks(since).map(([from, to]) =>
    api("/api/v1/entries.json", { "find[date][$gte]": from, ...(to && { "find[date][$lt]": to }), count: 1500 })));
  return parts.flat().filter((e) => e.sgv > 0).map(({ date, sgv, direction }) => ({ date, sgv, direction }));
}

// MARK: - Fetch Treatments

async function fetchTreatments(since) {
  const iso = (ms) => new Date(ms).toISOString();
  const parts = await Promise.all(dayChunks(since).map(([from, to]) =>
    api("/api/v1/treatments.json", { "find[created_at][$gte]": iso(from), ...(to && { "find[created_at][$lt]": iso(to) }), count: 2000 })));
  return parts.flat();
}

// MARK: - Fetch Profile & Status

async function fetchProfile() {
  const data = await api("/api/v1/profile.json");
  const record = Array.isArray(data) ? data[0] : data;
  const store = record?.store?.[record.defaultProfile] ?? Object.values(record?.store ?? {})[0];
  if (!store) return;
  const basal = (store.basal ?? []).map((b) => ({ value: +b.value, timeAsSeconds: +b.timeAsSeconds }));
  state.profile = {
    basal: basal.sort((a, b) => a.timeAsSeconds - b.timeAsSeconds),
    dia: +store.dia > 0 ? +store.dia : 4,
    carbsHr: +store.carbs_hr > 0 ? +store.carbs_hr : 20,
  };
}

async function fetchStatus() {
  const s = (await api("/api/v1/status.json")).settings ?? {};
  state.units = /mmol/i.test(s.units ?? "") ? "mmol" : "mgdl";
  state.lowMgdl = s.thresholds?.bgTargetBottom ?? 70;
  state.highMgdl = s.thresholds?.bgTargetTop ?? 180;
}

async function fetchSensorAndSite() {
  const all = await api("/api/v1/treatments.json", {
    "find[created_at][$gte]": new Date(Date.now() - 30 * 24 * H).toISOString(),
    "find[eventType][$regex]": "Sensor|Site Change|Cannula", "find[eventType][$options]": "i", count: 20,
  });
  const latest = (types) => Math.max(...all.filter((t) => types.includes((t.eventType ?? "").toLowerCase())).map(C.txDate), -Infinity);
  const s = latest(["sensor start", "sensor change", "sensor insert"]);
  const p = latest(["site change", "infusion site change", "cannula change"]);
  state.sensorStart = isFinite(s) ? s : null;
  state.siteChange = isFinite(p) ? p : null;
}

// MARK: - Poll

async function poll() {
  try {
    const now = Date.now();
    if (!state.isEntriesLoaded) await fetchStatus();

    // Entries: hela fönstret första gången, sedan från senaste värdet (1h överlapp — dedup städar)
    const since = state.isEntriesLoaded ? (state.entries[0]?.date ?? now) - H : now - HISTORY;
    const fresh = await fetchEntries(since);
    state.entries = C.deduplicated([...fresh, ...state.entries]).filter((e) => e.date >= now - HISTORY);
    state.isEntriesLoaded = true;

    // Behandlingar/profil bara när ett nytt CGM-värde kommit (som appen)
    const newest = state.entries[0]?.date ?? null;
    if (newest !== state.lastEntryDate) {
      state.lastEntryDate = newest;
      const txSince = now - (state.isTreatmentsLoaded ? TX_REFETCH : TX_WINDOW);
      const [freshTx] = await Promise.all([fetchTreatments(txSince), fetchProfile(), fetchSensorAndSite()]);
      // Nyhämtat är facit för [txSince, nu]; släng gammalt i spannet och allt äldre än fönstret
      state.treatments = state.treatments
        .filter((t) => { const d = C.txDate(t); return d >= now - TX_WINDOW && d < txSince; })
        .concat(freshTx.filter((t) => isFinite(C.txDate(t))));
      state.isTreatmentsLoaded = true;
      computeDerived(now);
    }
    $("error").hidden = true;
    setLive("ok", `Uppdaterad ${fmtTime(Date.now())}`);
    render();
  } catch (err) {
    console.error(err);
    $("error").textContent = `Kunde inte hämta från Nightscout: ${err.message}`;
    $("error").hidden = false;
    setLive("error", "Fel vid hämtning");
  }
}

// Tunga beräkningar — bara när ny data kommit
function computeDerived(now) {
  const { treatments: tx, profile } = state;
  const start = now - HISTORY;
  const end = Math.max(...tx.map(C.txDate), start); // senaste pumpsynk — inga extrapolerade kurvor
  state.derived = {
    pumpSync: tx.length ? end : null,
    basal: C.basalRatePoints(profile.basal, tx, start, end),
    iob: C.calculateIOB(tx, profile.dia, start, end),
    cob: C.calculateCOB(tx, profile.carbsHr, 20, start, end),
    forecast: C.ar2Forecast(state.entries),
  };
}

// MARK: - Function Section

const toUnit = (mgdl) => (state.units === "mmol" ? mgdl / 18 : mgdl);
const fmtBG = (mgdl) => (state.units === "mmol" ? (mgdl / 18).toFixed(1) : Math.round(mgdl).toString());
const unitLabel = () => (state.units === "mmol" ? "mmol/L" : "mg/dL");
const fmtTime = (ms) => new Date(ms).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" });
const fmtDateTime = (ms) => new Date(ms).toLocaleString("sv-SE", { weekday: "short", hour: "2-digit", minute: "2-digit" });
const ARROWS = { DoubleUp: "↑↑", SingleUp: "↑", FortyFiveUp: "↗", Flat: "→", FortyFiveDown: "↘", SingleDown: "↓", DoubleDown: "↓↓" };

// Status jämförs mot det avrundade visade värdet (som appen) — "3,9" ska aldrig bli röd
function bgStatus(mgdl) {
  const shown = state.units === "mmol" ? Math.round((mgdl / 18) * 10) / 10 : mgdl;
  if (shown < toUnit(state.lowMgdl)) return { key: "critical", label: "Lågt", icon: "▼" };
  if (shown > toUnit(state.highMgdl)) return { key: "warning", label: "Högt", icon: "▲" };
  return { key: "good", label: "I mål", icon: "●" };
}

// "nyss" / "12 min" / "5h" / "3d" — timmar de första 48h, sedan dygn
function ageText(ms, { long = false } = {}) {
  if (ms == null) return "–";
  const min = Math.floor((Date.now() - ms) / 60_000);
  if (min < 1) return "nyss";
  if (!long && min < 60) return `${min} min`;
  if (min < 48 * 60) return long ? `${Math.floor(min / 60)}h` : `${Math.floor(min / 60)}h ${min % 60}m`;
  return `${Math.floor(min / 1440)}d`;
}

// "nyss" eller "12 min sedan" — aldrig "nyss sedan"
const ago = (ms) => { const t = ageText(ms); return t === "nyss" ? t : `${t} sedan`; };

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const lastValue = (points) => points.at(-1)?.[1] ?? null;

// MARK: - Body (render)

function render() {
  renderTiles();
  renderChart();
  if ($("table-view").open) renderTable();
}

function setLive(stateKey, text) {
  $("live").dataset.state = stateKey;
  $("live-text").textContent = text;
}

function renderTiles() {
  const e = state.entries[0];
  if (e) {
    const st = bgStatus(e.sgv);
    const prev = state.entries[1];
    const delta = prev ? toUnit(e.sgv - prev.sgv) : null;
    const deltaText = delta == null ? "" : (delta >= 0 ? "+" : "") + (state.units === "mmol" ? delta.toFixed(1) : Math.round(delta));
    $("bg-value").textContent = fmtBG(e.sgv);
    $("bg-value").dataset.status = st.key;
    $("bg-arrow").textContent = ARROWS[e.direction] ?? "–";
    $("bg-unit").textContent = unitLabel();
    $("bg-status").dataset.status = st.key;
    $("bg-status").textContent = `${st.icon} ${st.label}`;
    $("bg-meta").innerHTML = `${deltaText ? `<b>${deltaText}</b> · ` : ""}${ago(e.date)} (${fmtTime(e.date)})`;
    $("bg-meta").classList.toggle("is-stale", Date.now() - e.date > 8 * 60_000);
  }
  const d = state.derived;
  const sync = d.pumpSync ? `pumpsynk ${ago(d.pumpSync)}` : "";
  // Gäller samma tidpunkt (senaste pumpsynk) — en gemensam rad under de tre värdena
  setValue("iob", lastValue(d.iob)?.toFixed(2), "E");
  setValue("cob", lastValue(d.cob)?.toFixed(0), "g");
  setValue("basal", lastValue(d.basal)?.toFixed(2), "E/h");
  $("pump-sync").textContent = sync;

  const tir = C.timeInRange(state.entries, state.lowMgdl, state.highMgdl);
  setTile("tir", tir?.toFixed(0), "%", `${fmtBG(state.lowMgdl)}–${fmtBG(state.highMgdl)} ${unitLabel()}`);
  setBar("tir", tir == null ? 0 : tir / 100, tir == null ? null : tir >= 70 ? "good" : tir >= 50 ? "warning" : "critical");

  setLifetimeTile("site", state.siteChange, SITE_DAYS);
  setLifetimeTile("sensor", state.sensorStart, SENSOR_DAYS);
}

function setValue(id, value, unit) {
  $(`${id}-value`).innerHTML = value == null ? "–" : `${value}<span class="tile-unit">${unit}</span>`;
}

function setTile(id, value, unit, sub) {
  setValue(id, value, unit);
  $(`${id}-sub`).textContent = sub;
}

function setBar(id, fraction, status) {
  const bar = $(`${id}-bar`);
  bar.firstElementChild.style.width = `${Math.min(Math.max(fraction, 0), 1) * 100}%`;
  status ? (bar.dataset.status = status) : delete bar.dataset.status;
}

// Som klockans nål/sensor-staplar: förfluten tid räknas upp; sista dygnet blir stapeln röd
// och värdet räknar ner timmar som återstår
function setLifetimeTile(id, since, days) {
  if (since == null) return setTile(id, null, "", "");
  const total = days * 24 * H, elapsed = Date.now() - since, remaining = total - elapsed;
  const isUrgent = remaining < 24 * H;
  const value = isUrgent ? `${Math.max(0, Math.floor(remaining / H))}h` : ageText(since, { long: true });
  setTile(id, value, isUrgent ? "kvar" : "", `bytt ${fmtDateTime(since)} · ${days} dagar`);
  setBar(id, elapsed / total, isUrgent ? "critical" : null);
}

// MARK: - Chart

// En graf med samma skalor som appen (GlucoseChartView): insulin (IOB/bolus/basal) fyller
// bandet upp till 4 mmol/L (72 mg/dL), kolhydrater bandet därovan upp till toppen. Banden har
// egna y-axlar till vänster (glukos till höger) med etiketter bara på halva och max — som appen.
const CHART = { top: 34, height: 420 };
// Pekskärm utan hovring (telefon/surfplatta) — tooltip bara vid tryck, aldrig vid scroll
const IS_TOUCH = matchMedia("(hover: none)").matches;
const CHART_HEIGHT = CHART.top + 40 + CHART.height + 30; // + ev. legendrad + x-axeletiketter

function renderChart() {
  if (!state.entries.length) return;
  const c = {
    text: cssVar("--text-secondary"), muted: cssVar("--text-muted"), grid: cssVar("--grid"), axis: cssVar("--axis"),
    surface: cssVar("--surface-1"), insulin: cssVar("--series-insulin"), carbs: cssVar("--series-carbs"), pumpBG: cssVar("--series-pumpbg"),
    basal: cssVar("--series-basal"), good: cssVar("--status-good"), warning: cssVar("--status-warning"),
    critical: cssVar("--status-critical"), band: cssVar("--target-band"),
  };
  const { derived: d } = state;
  const xMax = state.entries[0].date + 30 * 60_000; // plats för prognosen
  const xMin = Date.now() - HISTORY;
  const bgMax = Math.max(...state.entries.map((e) => toUnit(e.sgv)));
  const statusColor = (mgdl) => c[bgStatus(mgdl).key];
  const bolus = state.treatments.filter((t) => C.isBolus(t) && C.txDate(t) >= xMin).map((t) => [C.txDate(t), t.insulin]);
  const carbs = state.treatments.filter((t) => C.hasCarbs(t) && C.txDate(t) >= xMin).map((t) => [C.txDate(t), t.carbs]);
  // Pumpens BG vid bolus (appens "Loop BG") — värden < 30 antas vara mmol/L, som appen
  const pumpBG = state.treatments
    .filter((t) => C.isBolus(t) && t.glucose > 0 && C.txDate(t) >= xMin)
    .map((t) => [C.txDate(t), toUnit(t.glucose < 30 ? t.glucose * 18 : t.glucose)]);
  const chip = { backgroundColor: c.surface, padding: [1, 3], borderRadius: 3 };
  const maxOf = (pts) => pts.reduce((m, p) => Math.max(m, p[1]), 0);

  // Glukosaxeln och insulinlinjen (appens insulinAlignY)
  const isMmol = state.units === "mmol";
  const yMin = 0; // som appen — ger insulinbandet 0..4 mmol/L full höjd
  const yMax = isMmol ? Math.max(14, Math.ceil(bgMax / 2) * 2) : Math.max(250, Math.ceil(bgMax / 50) * 50);
  const alignY = isMmol ? 4 : 72;
  // Som appen: avrundat uppåt till heltal över hela den hämtade perioden
  const insulinMax = Math.max(1, Math.ceil(Math.max(maxOf(d.iob), maxOf(d.basal), maxOf(bolus))));
  const carbsMax = Math.max(1, Math.ceil(Math.max(maxOf(d.cob), maxOf(carbs))));
  // Bandens axlar sträcks så att 0..max landar exakt på [yMin, alignY] resp. [alignY, yMax]
  const insulinAxisMax = insulinMax * (yMax - yMin) / (alignY - yMin);
  const carbsAxisMin = -carbsMax * (alignY - yMin) / (yMax - alignY);
  // Smal skärm: teckenförklaringen på egen rad under rubriken
  const isNarrow = chart.getWidth() < 640;
  const gridTop = isNarrow ? CHART.top + 40 : CHART.top; // legenden kan bli två rader
  // Etiketter bara på halva och max (appens insulinAxisValues/carbsAxisValues)
  const bandAxis = (min, max, top, color, unit) => ({
    type: "value", position: "left", min, max, splitLine: { show: false }, axisLine: { show: false }, axisTick: { show: false },
    axisLabel: { color, fontSize: 10, customValues: [top / 2, top], formatter: (v) => `${+v.toFixed(1)} ${unit}` },
  });

  // Behåll användarens scrollposition; i live-läge följer fönstret nyaste värdet
  const prev = chart.getOption()?.dataZoom?.[0];
  const zoom = view.isLive || !prev
    ? { startValue: xMax - view.rangeHours * H - 30 * 60_000, endValue: xMax }
    : { startValue: prev.startValue, endValue: prev.endValue };

  const line = (name, data, color, yAxisIndex, extra = {}) => ({
    name, type: "line", data, yAxisIndex, showSymbol: false, color, z: 1,
    lineStyle: { width: 2 }, areaStyle: { opacity: 0.12 }, ...extra,
  });
  const bars = (name, data, color, yAxisIndex, extra = {}) => ({
    // barGap -100%: staplar från olika serier på samma tid hamnar på exakt sin tidpunkt
    // i stället för sida vid sida (bolus + kolhydrater kommer i samma Combo Bolus)
    name, type: "bar", data, yAxisIndex, barWidth: 4, barGap: "-100%", color, z: 1,
    itemStyle: { borderRadius: [4, 4, 0, 0] }, ...extra,
  });

  chart.setOption({
    animation: false,
    textStyle: { fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif" },
    title: { text: `Glukos (${unitLabel()})`, left: 4, top: 4, textStyle: { fontSize: 12, fontWeight: 500, color: c.text } },
    legend: {
      data: ["Aktivt insulin", "Bolus", "Basal", "Kolhydrater kvar", "Måltid", "Pump-BG"], top: isNarrow ? 24 : 4,
      ...(isNarrow ? { left: 0 } : { right: 8 }),
      itemWidth: isNarrow ? 10 : 12, itemHeight: 8, itemGap: isNarrow ? 8 : 12, textStyle: { color: c.text, fontSize: isNarrow ? 10 : 11 },
    },
    // Smal skärm: snäva marginaler — axeletiketterna är korta ("76 g", "2.5 E", "16")
    grid: isNarrow ? { left: 32, right: 22, top: gridTop, height: CHART.height }
                   : { left: 44, right: 40, top: gridTop, height: CHART.height },
    xAxis: {
      type: "time", min: xMin, max: xMax,
      axisLine: { lineStyle: { color: c.axis } }, axisTick: { show: false },
      splitLine: { show: true, lineStyle: { color: c.grid } },
      axisLabel: { color: c.muted, hideOverlap: true,
        formatter: (v) => new Date(v).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" }) },
    },
    yAxis: [
      // Glukos — från 0 som appen, steg om 2 mmol
      { type: "value", position: "right", min: yMin, max: yMax, ...(isMmol && { interval: 2 }),
        axisLabel: { color: c.muted, fontSize: 11 }, splitLine: { lineStyle: { color: c.grid } } },
      bandAxis(0, insulinAxisMax, insulinMax, c.insulin, "E"),
      bandAxis(carbsAxisMin, carbsMax, carbsMax, c.carbs, "g"),
    ],
    tooltip: {
      trigger: "axis", triggerOn: IS_TOUCH ? "none" : "mousemove|click", axisPointer: { type: "line", lineStyle: { color: c.axis } }, backgroundColor: c.surface, borderColor: c.grid,
      textStyle: { color: cssVar("--text-primary"), fontSize: 12 },
      formatter: (ps) => {
        const t = fmtDateTime(ps[0].value[0]);
        const rows = ps.map((p) => {
          const v = p.value[1];
          const val = ["Glukos", "Prognos", "Pump-BG"].includes(p.seriesName) ? `${fmtBG(v * (state.units === "mmol" ? 18 : 1))} ${unitLabel()}`
            : p.seriesName === "Basal" ? `${v.toFixed(2)} E/h`
            : /insulin|Bolus/.test(p.seriesName) ? `${v.toFixed(2)} E` : `${Math.round(v)} g`;
          return `${p.marker} ${p.seriesName}: <b>${val}</b>`;
        });
        return [t, ...rows].join("<br>");
      },
    },
    dataZoom: [
      // Hjul/trackpad zoomar inte (ändrade intervallet) — sidledes svep hanteras i onWheel
      { type: "inside", filterMode: "none", zoomOnMouseWheel: false, moveOnMouseWheel: false, moveOnMouseMove: true, preventDefaultMouseMove: false, ...zoom },
    ],
    series: [
      // Band först (z: 1) så att glukospunkterna ritas ovanpå
      line("Basal", d.basal, c.basal, 1, { step: "start", lineStyle: { width: 1.5 }, areaStyle: { opacity: 0.22 } }),
      line("Aktivt insulin", d.iob, c.insulin, 1, { areaStyle: { opacity: 0.08 } }),
      bars("Bolus", bolus, c.insulin, 1, { z: 2, labelLayout: { hideOverlap: true }, // z 2: etiketten över IOB-linjen
        label: { show: true, position: "top", color: c.insulin, fontSize: 10, ...chip, formatter: (p) => p.value[1].toFixed(2) } }),
      line("Kolhydrater kvar", d.cob, c.carbs, 2, { lineStyle: { width: 1.5, type: [4, 3] }, areaStyle: { opacity: 0.08 } }),
      // Få måltider per dygn — direktetikett med gram är lagom selektivt
      bars("Måltid", carbs, c.carbs, 2, { labelLayout: { hideOverlap: true },
        label: { show: true, position: "top", color: c.text, fontSize: 10, formatter: (p) => `${Math.round(p.value[1])} g` } }),
      {
        name: "Glukos", type: "scatter", yAxisIndex: 0, symbolSize: 6, z: 3,
        data: [...state.entries].reverse().map((e) => ({ value: [e.date, toUnit(e.sgv)], itemStyle: { color: statusColor(e.sgv) } })),
        markArea: { silent: true, itemStyle: { color: c.band }, data: [[{ yAxis: toUnit(state.lowMgdl) }, { yAxis: toUnit(state.highMgdl) }]] },
      },
      // Lila romb med värdet ovanför — formen skiljer den från CGM-punkterna
      { name: "Pump-BG", type: "scatter", yAxisIndex: 0, symbol: "diamond", symbolSize: 10, color: c.pumpBG, z: 4,
        itemStyle: { borderColor: c.surface, borderWidth: 1.5 }, data: pumpBG,
        labelLayout: { hideOverlap: true },
        label: { show: true, position: "right", distance: 4, color: c.pumpBG, fontSize: 10, ...chip, formatter: (p) => fmtBG(p.value[1] * (isMmol ? 18 : 1)) } },
      { name: "Prognos", type: "scatter", yAxisIndex: 0, symbolSize: 4, color: c.muted, z: 3,
        data: d.forecast.map(([t, v]) => [t, toUnit(v)]) },
    ],
  }, { notMerge: true });
}

// MARK: - Table view

// Tabellvy (senaste 24h) — samma data utan att behöva läsa färg eller hovra
function renderTable() {
  const since = Date.now() - 24 * H;
  const rows = [
    ...state.entries.filter((e) => e.date >= since).map((e) => [e.date, `${fmtBG(e.sgv)} ${ARROWS[e.direction] ?? ""}`, bgStatus(e.sgv).label, ""]),
    ...state.treatments.filter((t) => C.txDate(t) >= since && (C.isBolus(t) || C.hasCarbs(t))).map((t) =>
      [C.txDate(t), "", "", [C.isBolus(t) && `Bolus ${t.insulin.toFixed(2)} E`, C.hasCarbs(t) && `Måltid ${Math.round(t.carbs)} g`].filter(Boolean).join(", ")]),
  ].sort((a, b) => b[0] - a[0]);
  $("table-body").innerHTML = rows.map(([t, bg, st, ev]) =>
    `<tr><td>${fmtDateTime(t)}</td><td>${bg}</td><td>${st}</td><td>${ev}</td></tr>`).join("");
  $("table-unit").textContent = unitLabel();
}

// MARK: - Setup

// Sidledes svep (eller Shift+hjul) flyttar tidsfönstret med bibehållen bredd; vertikalt
// hjul lämnas åt sidan så att sidan fortfarande går att scrolla över grafen.
// Körs i capture-fasen och stoppar ALLTID spridningen — ECharts egen hjulhanterare blockerar
// annars sidans scroll även med zoom avstängd. Vertikalt: ingen preventDefault → sidan scrollar.
function onWheel(ev) {
  ev.stopPropagation();
  const dx = ev.shiftKey && !ev.deltaX ? ev.deltaY : ev.deltaX;
  if (Math.abs(dx) <= Math.abs(ev.shiftKey ? 0 : ev.deltaY)) return;
  ev.preventDefault();
  const opt = chart.getOption(), z = opt.dataZoom[0], axis = opt.xAxis[0];
  const span = z.endValue - z.startValue;
  const plotWidth = chart.getWidth() - 84; // grid left + right
  let start = z.startValue + (dx * span) / plotWidth;
  start = Math.min(Math.max(start, axis.min), axis.max - span);
  chart.dispatchAction({ type: "dataZoom", dataZoomIndex: 0, startValue: start, endValue: start + span });
}

// Tryck utan att röra fingret (< 10 px) visar tooltip där man tryckte; all rörelse,
// avbruten gest (webbläsaren tog över för scroll) eller sidscroll döljer den.
function setupTouchTooltip() {
  const el = $("chart");
  let start = null;
  const hide = () => chart.dispatchAction({ type: "hideTip" });
  el.addEventListener("pointerdown", (ev) => {
    if (ev.pointerType !== "touch") return;
    start = { x: ev.clientX, y: ev.clientY };
    hide();
  });
  el.addEventListener("pointermove", (ev) => {
    if (start && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 10) { start = null; hide(); }
  });
  el.addEventListener("pointercancel", () => { start = null; hide(); });
  el.addEventListener("pointerup", (ev) => {
    if (!start) return;
    start = null;
    const r = el.getBoundingClientRect();
    chart.dispatchAction({ type: "showTip", x: ev.clientX - r.left, y: ev.clientY - r.top });
  });
  window.addEventListener("scroll", hide, { passive: true });
}

function setRange(hours) {
  view.rangeHours = hours;
  view.isLive = true;
  document.querySelectorAll("#ranges button").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.h === hours)));
  renderChart();
}

function start() {
  $("settings").hidden = true;
  $("main").hidden = false;
  $("chart").style.height = `${CHART_HEIGHT}px`;
  // Lyssnare kopplas bara när grafen skapas — start() körs igen vid varje ny inställning
  if (!chart) {
    chart = echarts.init($("chart"), null, { renderer: "canvas" });
    $("chart").addEventListener("wheel", onWheel, { passive: false, capture: true });
    // Scrollar man bort från nyaste värdet slutar fönstret följa med; tillbaka till slutet = live igen
    if (IS_TOUCH) setupTouchTooltip();
    chart.on("datazoom", () => {
      const z = chart.getOption().dataZoom[0], xMax = chart.getOption().xAxis[0].max;
      view.isLive = z.endValue >= xMax - 2 * 60_000;
    });
  }
  chart.resize();
  clearInterval(pollTimer);
  poll();
  pollTimer = setInterval(poll, POLL_MS);
}

function showSettings() {
  $("main").hidden = true;
  $("settings").hidden = false;
  $("cfg-url").value = config?.url ?? "";
  $("cfg-token").value = config?.token ?? "";
}

$("ranges").innerHTML = RANGES.map((h) => `<button type="button" data-h="${h}" aria-pressed="${h === view.rangeHours}">${h}h</button>`).join("");
$("ranges").addEventListener("click", (ev) => ev.target.dataset.h && setRange(+ev.target.dataset.h));
$("table-view").addEventListener("toggle", () => $("table-view").open && renderTable());
$("open-settings").addEventListener("click", showSettings);
$("settings").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const url = $("cfg-url").value.trim();
  if (!/^https:\/\//.test(url)) { $("cfg-error").textContent = "Adressen måste börja med https://"; return; }
  // Ny server/token → börja om från tom historik
  Object.assign(state, { entries: [], treatments: [], isEntriesLoaded: false, isTreatmentsLoaded: false, lastEntryDate: null });
  config = { url, token: $("cfg-token").value.trim() };
  saveConfig(config);
  start();
});
$("forget").addEventListener("click", () => { saveConfig(null); config = null; showSettings(); });
window.addEventListener("resize", () => chart?.resize());
// Ljust/mörkt läge byts → färgerna läses om från CSS
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => renderChart());
setInterval(renderTiles, 30_000); // "x min sedan" räknas upp mellan pollningarna

// Service worker krävs för "Installera app" i Chrome på Android (cachar inget, se sw.js)
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch((err) => console.error(err));

config ? start() : showSettings();
