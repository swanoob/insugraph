// app.js — hämtning från Nightscout + rendering. Samma dataflöde som iOS-appen:
// 3 dygn första gången, sedan inkrementellt; behandlingar senaste 3h hämtas om varje gång.
import * as C from "./calc.js";
import * as S from "./settings.js";
import * as Dexcom from "./dexcom.js";
import { setupAlarms, checkAlarm, checkReminders, requestPermission } from "./alarms.js";

const H = 3_600_000;
const HISTORY = 3 * 24 * H;          // grafen kan scrollas 3 dygn bakåt
const TX_WINDOW = HISTORY + 8 * H;   // + max DIA så de äldsta IOB-punkterna blir rätt
const TX_REFETCH = 3 * H;            // Tandem/Control-IQ synkar sent
const POLL_MS = 60_000;
const RANGES = [1, 3, 6, 12, 24];

// MARK: - Local State

const state = {
  entries: [], treatments: [],
  profile: { basal: [], dia: 4, carbsHr: 20 },
  sensorStart: null, siteChange: null,
  isEntriesLoaded: false, isTreatmentsLoaded: false, lastEntryDate: null,
  derived: { basal: [], iob: [], cob: [], forecast: [], pumpSync: null },
};
// En post per graf — skapas först när vyn visas (ECharts behöver en synlig yta)
const charts = {
  now: { id: "now-chart", chart: null, isLive: true, rangeHours: 1.5, option: () => nowOption() },
  analysis: { id: "chart", chart: null, isLive: true, rangeHours: 3, option: () => analysisOption() },
};
const VIEWS = { "#nu": "now", "#analys": "analysis", "#installningar": "settings" };
let currentView = null;
let pollTimer;
let generation = 0; // ökas när uppgifterna byts — svar från pågående hämtningar kastas då

const $ = (id) => document.getElementById(id);

// MARK: - Fetch Helpers

async function api(path, params = {}, config = S.config) {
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
  S.setProfileCarbsHr(state.profile.carbsHr);
}

async function fetchStatus() {
  const s = (await api("/api/v1/status.json")).settings ?? {};
  const { bgTargetBottom: low, bgTargetTop: high } = s.thresholds ?? {};
  // Gäller tills användaren ändrar själv i Inställningar
  S.setDefaults({ useMMOL: /mmol/i.test(s.units ?? ""), ...(low && { low: low / 18 }), ...(high && { high: high / 18 }) });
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
  const run = generation, isStale = () => run !== generation;
  const now = Date.now(), errors = [];
  if (!S.isConfigured()) return;

  // Dexcom ger snabba aktuella värden, Nightscout hela historiken. Felar den ena används den andra.
  const [dex, ns] = await Promise.allSettled([
    S.hasDexcom() ? Dexcom.fetchEntries(S.config.dexUser, S.config.dexPass) : [],
    S.hasNightscout() ? fetchNightscoutEntries(now) : [],
  ]);
  if (isStale()) return;
  for (const result of [dex, ns]) if (result.status === "rejected") errors.push(result.reason);
  if (S.hasNightscout() && ns.status === "fulfilled") state.isEntriesLoaded = true;
  state.entries = C.deduplicated([...(dex.value ?? []), ...(ns.value ?? []), ...state.entries]).filter((e) => e.date >= now - HISTORY);
  state.derived.forecast = C.ar2Forecast(state.entries);
  render(); // glukosvärdena direkt — insulin och kolhydrater fylls på nedan
  checkAlarm(state.entries);

  // Behandlingar/profil bara när ett nytt CGM-värde kommit (som appen)
  const newest = state.entries[0]?.date ?? null;
  if (S.hasNightscout() && newest !== state.lastEntryDate) {
    try {
      const txSince = now - (state.isTreatmentsLoaded ? TX_REFETCH : TX_WINDOW);
      const [freshTx] = await Promise.all([fetchTreatments(txSince), fetchProfile(), fetchSensorAndSite()]);
      if (isStale()) return;
      // Nyhämtat är facit för [txSince, nu]; släng gammalt i spannet och allt äldre än fönstret
      state.treatments = state.treatments
        .filter((t) => { const d = C.txDate(t); return d >= now - TX_WINDOW && d < txSince; })
        .concat(freshTx.filter((t) => isFinite(C.txDate(t))));
      state.isTreatmentsLoaded = true;
      state.lastEntryDate = newest; // först när allt lyckats, annars försöker nästa hämtning igen
      computeDerived(now);
      render();
    } catch (err) { errors.push(err); }
  }
  if (isStale()) return;
  checkReminders(state);
  errors.forEach((err) => console.error(err));
  showError(errors.length ? `Kunde inte hämta: ${errors.map((err) => err.message).join(" · ")}` : "");
  setLive(errors.length ? "error" : "ok", errors.length ? "Fel vid hämtning" : `Uppdaterad ${fmtTime(Date.now())}`);
}

// Entries: hela fönstret första gången, sedan från senaste värdet (1h överlapp — dedup städar)
async function fetchNightscoutEntries(now) {
  if (!state.isEntriesLoaded) await fetchStatus();
  return fetchEntries(state.isEntriesLoaded ? (state.entries[0]?.date ?? now) - H : now - HISTORY);
}

function showError(text) {
  $("error").textContent = text;
  $("error").hidden = !text;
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
    cob: S.get("showCOB") ? C.calculateCOB(tx, S.cobRate(), S.cobDelay(), start, end) : [],
    forecast: C.ar2Forecast(state.entries),
  };
}

// MARK: - Function Section

const isMmol = () => S.get("useMMOL");
const toUnit = (mgdl) => (isMmol() ? mgdl / 18 : mgdl);
const fmtBG = (mgdl) => (isMmol() ? (mgdl / 18).toFixed(1) : Math.round(mgdl).toString());
const unitLabel = () => (isMmol() ? "mmol/L" : "mg/dL");
const fmtTime = (ms) => new Date(ms).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" });
const fmtDateTime = (ms) => new Date(ms).toLocaleString("sv-SE", { weekday: "short", hour: "2-digit", minute: "2-digit" });
const ARROWS = { DoubleUp: "↑↑", SingleUp: "↑", FortyFiveUp: "↗", Flat: "→", FortyFiveDown: "↘", SingleDown: "↓", DoubleDown: "↓↓" };

// Status jämförs mot det avrundade visade värdet (som appen) — "3,9" ska aldrig bli röd
function bgStatus(mgdl) {
  const mmol = isMmol(), shown = mmol ? Math.round((mgdl / 18) * 10) / 10 : mgdl;
  if (shown < (mmol ? S.get("low") : S.lowMgdl())) return { key: "critical", label: "Lågt", icon: "▼" };
  if (shown > (mmol ? S.get("high") : S.highMgdl())) return { key: "warning", label: "Högt", icon: "▲" };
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
  if (currentView === "analysis" && $("table-view").open) renderTable();
}

function setLive(stateKey, text) {
  $("live").dataset.state = stateKey;
  $("live-text").textContent = text;
}

// Aktuellt värde — samma avläsning överst i både Nu och Analys
function renderReading() {
  const [e, prev] = state.entries;
  const st = e ? bgStatus(e.sgv) : null;
  const delta = prev ? toUnit(e.sgv - prev.sgv) : null;
  const deltaText = delta == null ? "" : (delta >= 0 ? "+" : "") + (isMmol() ? delta.toFixed(1) : Math.round(delta));
  document.querySelectorAll(".hero").forEach((hero) => {
    const el = (cls) => hero.querySelector(`.${cls}`);
    el("hero-value").textContent = e ? fmtBG(e.sgv) : "–";
    el("hero-value").dataset.status = st?.key ?? "";
    el("hero-arrow").textContent = e ? ARROWS[e.direction] ?? "–" : "";
    el("hero-unit").textContent = e ? unitLabel() : "";
    el("pill").hidden = !e;
    el("pill").dataset.status = st?.key ?? "";
    el("pill").textContent = e ? `${st.icon} ${st.label}` : "";
    el("meta").innerHTML = e ? `${deltaText ? `<b>${deltaText}</b> · ` : ""}${ago(e.date)} (${fmtTime(e.date)})` : "Ingen data";
    el("meta").classList.toggle("is-stale", Boolean(e) && Date.now() - e.date > 8 * 60_000);
  });
}

function renderTiles() {
  renderReading();
  const d = state.derived;
  const sync = d.pumpSync ? `pumpsynk ${ago(d.pumpSync)}` : "";
  // Gäller samma tidpunkt (senaste pumpsynk) — en gemensam rad under de tre värdena
  setValue("iob", lastValue(d.iob)?.toFixed(2), "E");
  $("cob-metric").hidden = !S.get("showCOB");
  setValue("cob", lastValue(d.cob)?.toFixed(0), "g");
  setValue("basal", lastValue(d.basal)?.toFixed(2), "E/h");
  $("pump-sync").textContent = sync;

  const tir = C.timeInRange(state.entries, S.lowMgdl(), S.highMgdl());
  setTile("tir", tir?.toFixed(0), "%", `${fmtBG(S.lowMgdl())}–${fmtBG(S.highMgdl())} ${unitLabel()}`);
  setBar("tir", tir == null ? 0 : tir / 100, tir == null ? null : tir >= 70 ? "good" : tir >= 50 ? "warning" : "critical");

  setLifetimeTile("site", state.siteChange, S.get("siteDays"));
  setLifetimeTile("sensor", state.sensorStart, S.get("sensorDays"));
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
  if (since == null) { setTile(id, null, "", ""); return setBar(id, 0, null); }
  const total = days * 24 * H, elapsed = Date.now() - since, remaining = total - elapsed;
  const isUrgent = remaining < 24 * H;
  const value = isUrgent ? `${Math.max(0, Math.floor(remaining / H))}h` : ageText(since, { long: true });
  setTile(id, value, isUrgent ? "kvar" : "", `bytt ${fmtDateTime(since)} · ${days} dygn`);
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

// Färgerna läses från CSS vid varje rendering så att ljust/mörkt läge följer med
const palette = () => ({
    text: cssVar("--text-secondary"), muted: cssVar("--text-muted"), grid: cssVar("--grid"), axis: cssVar("--axis"),
    surface: cssVar("--surface-1"), insulin: cssVar("--series-insulin"), carbs: cssVar("--series-carbs"), pumpBG: cssVar("--series-pumpbg"),
    basal: cssVar("--series-basal"), good: cssVar("--status-good"), warning: cssVar("--status-warning"),
    critical: cssVar("--status-critical"), band: cssVar("--target-band"), primary: cssVar("--text-primary"),
});

// Ritar grafen i den vy som visas
function renderChart() {
  const v = charts[currentView];
  if (!v) return;
  if (!v.chart) createChart(v);
  v.chart.resize();
  if (!state.entries.length) return v.chart.clear();
  // Behåll användarens scrollposition; i live-läge följer fönstret nyaste värdet
  const prev = v.chart.getOption()?.dataZoom?.[0];
  const option = v.option();
  const xMax = option.xAxis.max;
  const zoom = v.isLive || !prev
    ? { startValue: xMax - v.rangeHours * H, endValue: xMax }
    : { startValue: prev.startValue, endValue: prev.endValue };
  v.chart.setOption({
    animation: false,
    textStyle: { fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif" },
    // Hjul/trackpad zoomar inte (ändrade intervallet) — sidledes svep hanteras i onWheel
    dataZoom: [{ type: "inside", filterMode: "none", zoomOnMouseWheel: false, moveOnMouseWheel: false, moveOnMouseMove: true, preventDefaultMouseMove: false, ...zoom }],
    ...option,
  }, { notMerge: true });
}

const timeAxis = (c, min, max) => ({
  type: "time", min, max,
  axisLine: { lineStyle: { color: c.axis } }, axisTick: { show: false },
  splitLine: { show: true, lineStyle: { color: c.grid } },
  axisLabel: { color: c.muted, hideOverlap: true, formatter: fmtTime },
});

const tooltip = (c, formatRow) => ({
  trigger: "axis", triggerOn: IS_TOUCH ? "none" : "mousemove|click", axisPointer: { type: "line", lineStyle: { color: c.axis } },
  backgroundColor: c.surface, borderColor: c.grid, textStyle: { color: c.primary, fontSize: 12 },
  formatter: (ps) => [fmtDateTime(ps[0].value[0]), ...ps.map((p) => `${p.marker} ${p.seriesName}: <b>${formatRow(p)}</b>`)].join("<br>"),
});
const fmtShownBG = (v) => `${fmtBG(v * (isMmol() ? 18 : 1))} ${unitLabel()}`;

// MARK: - Chart: Nu

// Appens MiniChartSection: 1h bakåt + 30 min AR2-prognos synligt, 6h att scrolla i
function nowOption() {
  const c = palette();
  const newest = state.entries[0].date;
  const xMin = Math.min(Date.now(), newest) - 6 * H, xMax = newest + 30 * 60_000;
  const recent = state.entries.filter((e) => e.date >= xMin).reverse();
  const forecast = state.derived.forecast.map(([t, v]) => [t, toUnit(v)]);
  const top = Math.max(...recent.map((e) => toUnit(e.sgv)), ...forecast.map((p) => p[1]));
  const yMax = isMmol() ? Math.max(10, Math.ceil(top / 2) * 2) : Math.max(200, Math.ceil(top / 50) * 50);
  const [low, high] = [toUnit(S.lowMgdl()), toUnit(S.highMgdl())];
  return {
    grid: { left: 36, right: 14, top: 14, bottom: 28 },
    // Smal skärm: etikett varje kvart eller glesare
    xAxis: { ...timeAxis(c, xMin, xMax), ...(charts.now.chart.getWidth() < 640 && { minInterval: 15 * 60_000, splitNumber: 4 }) },
    // Bara målvärdena på axeln, som appen
    yAxis: { type: "value", min: 0, max: yMax, splitLine: { show: false },
      axisLabel: { color: c.muted, fontSize: 11, customValues: [low, high], formatter: (v) => (isMmol() ? v.toFixed(1) : Math.round(v)) } },
    tooltip: tooltip(c, (p) => fmtShownBG(p.value[1])),
    series: [
      { name: "Glukos", type: "line", smooth: true, symbol: "circle", symbolSize: (_, p) => (p.dataIndex === recent.length - 1 ? 13 : 8),
        showAllSymbol: true, lineStyle: { width: 1.5, color: c.axis }, z: 3,
        data: recent.map((e) => ({ value: [e.date, toUnit(e.sgv)], itemStyle: { color: c[bgStatus(e.sgv).key] } })),
        markArea: { silent: true, itemStyle: { color: c.band }, data: [[{ yAxis: low }, { yAxis: high }]] },
        markLine: { silent: true, symbol: "none", label: { show: false }, data: [
          { yAxis: low, lineStyle: { color: c.critical, opacity: 0.5, type: "dashed" } },
          { yAxis: high, lineStyle: { color: c.warning, opacity: 0.7, type: "dashed" } }] } },
      { name: "Prognos", type: "scatter", symbolSize: 6, color: c.muted, z: 2, data: forecast },
    ],
  };
}

// MARK: - Chart: Analys

const IOB_NAME = "Aktivt insulin (inkl. basal)";
const LINE_ICON = "path://M0 0h14v2h-14z", DASH_ICON = "path://M0 0h6v2h-6zM8 0h6v2h-6z";

function analysisOption() {
  const c = palette();
  const { derived: d } = state;
  const xMax = state.entries[0].date + 10 * 60_000; // lite luft efter sista värdet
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
  const isMmol = S.get("useMMOL");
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
  const isNarrow = charts.analysis.chart.getWidth() < 640;
  const gridTop = isNarrow ? CHART.top + 40 : CHART.top; // legenden kan bli två rader
  // Etiketter bara på halva och max (appens insulinAxisValues/carbsAxisValues)
  const bandAxis = (min, max, top, color, unit) => ({
    type: "value", position: "left", min, max, splitLine: { show: false }, axisLine: { show: false }, axisTick: { show: false },
    axisLabel: { color, fontSize: 10, customValues: [top / 2, top], formatter: (v) => `${+v.toFixed(1)} ${unit}` },
  });

  const line = (name, data, color, yAxisIndex, extra = {}) => ({
    name, type: "line", data, yAxisIndex, showSymbol: false, color, z: 1,
    lineStyle: { width: 2 }, ...extra,
  });
  const bars = (name, data, color, yAxisIndex, extra = {}) => ({
    // barGap -100%: staplar från olika serier på samma tid hamnar på exakt sin tidpunkt
    // i stället för sida vid sida (bolus + kolhydrater kommer i samma Combo Bolus)
    name, type: "bar", data, yAxisIndex, barWidth: 4, barGap: "-100%", color, z: 1,
    itemStyle: { borderRadius: [4, 4, 0, 0] }, ...extra,
  });

  const isCOBShown = S.get("showCOB");
  return {
    title: { text: `Glukos (${unitLabel()})`, left: 4, top: 4, textStyle: { fontSize: 12, fontWeight: 500, color: c.text } },
    legend: {
      // Symbolen ser ut som det som ritas: streck för linjer, ruta för staplar, romb för pump-BG
      data: [{ name: IOB_NAME, icon: LINE_ICON }, "Bolus", { name: "Basal", icon: LINE_ICON },
        ...(isCOBShown ? [{ name: "Kolhydrater kvar", icon: DASH_ICON }] : []), "Måltid", "Pump-BG"],
      top: isNarrow ? 24 : 4,
      ...(isNarrow ? { left: 0 } : { right: 8 }),
      itemWidth: isNarrow ? 10 : 12, itemHeight: 8, itemGap: isNarrow ? 8 : 12, textStyle: { color: c.text, fontSize: isNarrow ? 10 : 11 },
    },
    // Smal skärm: snäva marginaler — axeletiketterna är korta ("76 g", "2.5 E", "16")
    grid: isNarrow ? { left: 32, right: 22, top: gridTop, height: CHART.height }
                   : { left: 44, right: 40, top: gridTop, height: CHART.height },
    xAxis: timeAxis(c, xMin, xMax),
    yAxis: [
      // Glukos — från 0 som appen, steg om 2 mmol
      { type: "value", position: "right", min: yMin, max: yMax, ...(isMmol && { interval: 2 }),
        axisLabel: { color: c.muted, fontSize: 11 }, splitLine: { lineStyle: { color: c.grid } } },
      bandAxis(0, insulinAxisMax, insulinMax, c.insulin, "E"),
      bandAxis(carbsAxisMin, carbsMax, carbsMax, c.carbs, "g"),
    ],
    tooltip: tooltip(c, ({ seriesName: name, value: [, v] }) =>
      ["Glukos", "Pump-BG"].includes(name) ? fmtShownBG(v)
        : name === "Basal" ? `${v.toFixed(2)} E/h`
        : /insulin|Bolus/.test(name) ? `${v.toFixed(2)} E` : `${Math.round(v)} g`),
    series: [
      // Band först (z: 1) så att glukospunkterna ritas ovanpå
      line("Basal", d.basal, c.basal, 1, { step: "start", lineStyle: { width: 1.5 } }),
      line(IOB_NAME, d.iob, c.insulin, 1),
      bars("Bolus", bolus, c.insulin, 1, { z: 2, labelLayout: { hideOverlap: true }, // z 2: etiketten över IOB-linjen
        label: { show: true, position: "top", color: c.insulin, fontSize: 10, ...chip, formatter: (p) => p.value[1].toFixed(2) } }),
      ...(isCOBShown ? [line("Kolhydrater kvar", d.cob, c.carbs, 2, { lineStyle: { width: 1.5, type: [4, 3] } })] : []),
      // Få måltider per dygn — direktetikett med gram är lagom selektivt
      bars("Måltid", carbs, c.carbs, 2, { labelLayout: { hideOverlap: true },
        label: { show: true, position: "top", color: c.text, fontSize: 10, formatter: (p) => `${Math.round(p.value[1])} g` } }),
      {
        // Grå linje genom de statusfärgade punkterna, som appen
        name: "Glukos", type: "line", smooth: true, yAxisIndex: 0, z: 3,
        symbol: "circle", symbolSize: 6, showAllSymbol: true, lineStyle: { width: 1.5, color: c.muted, opacity: 0.7 },
        data: [...state.entries].reverse().map((e) => ({ value: [e.date, toUnit(e.sgv)], itemStyle: { color: statusColor(e.sgv) } })),
        markArea: { silent: true, itemStyle: { color: c.band }, data: [[{ yAxis: toUnit(S.lowMgdl()) }, { yAxis: toUnit(S.highMgdl()) }]] },
      },
      // Lila romb med värdet ovanför — formen skiljer den från CGM-punkterna
      { name: "Pump-BG", type: "scatter", yAxisIndex: 0, symbol: "diamond", symbolSize: 10, color: c.pumpBG, z: 4,
        itemStyle: { borderColor: c.surface, borderWidth: 1.5 }, data: pumpBG,
        labelLayout: { hideOverlap: true },
        label: { show: true, position: "right", distance: 4, color: c.pumpBG, fontSize: 10, ...chip, formatter: (p) => fmtBG(p.value[1] * (isMmol ? 18 : 1)) } },
    ],
  };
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
function onWheel(ev, chart) {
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
function setupTouchTooltip(el, chart) {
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

function createChart(v) {
  const el = $(v.id);
  if (v === charts.analysis) el.style.height = `${CHART_HEIGHT}px`;
  const chart = (v.chart = echarts.init(el, null, { renderer: "canvas" }));
  el.addEventListener("wheel", (ev) => onWheel(ev, chart), { passive: false, capture: true });
  if (IS_TOUCH) setupTouchTooltip(el, chart);
  // Scrollar man bort från nyaste värdet slutar fönstret följa med; tillbaka till slutet = live igen
  chart.on("datazoom", () => {
    const { dataZoom: [z], xAxis: [axis] } = chart.getOption();
    v.isLive = z.endValue >= axis.max - 2 * 60_000;
  });
}

function setRange(hours) {
  Object.assign(charts.analysis, { rangeHours: hours, isLive: true });
  document.querySelectorAll("#ranges button").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.h === hours)));
  renderChart();
}

// Vyn ligger i adressen (#nu/#analys/#installningar) — bakåtknapp och omladdning fungerar
function showView() {
  const name = S.isConfigured() ? VIEWS[location.hash] ?? "now" : "settings";
  const isSwitch = name !== currentView;
  currentView = name;
  for (const [hash, view] of Object.entries(VIEWS)) {
    $(`view-${view}`).hidden = view !== name;
    const link = document.querySelector(`nav a[href="${hash}"]`);
    view === name ? link.setAttribute("aria-current", "page") : link.removeAttribute("aria-current");
  }
  if (isSwitch) window.scrollTo(0, 0);
  render();
}

// Ny källa eller nya uppgifter → börja om från tom historik
function restart() {
  generation++;
  Object.assign(state, {
    entries: [], treatments: [], sensorStart: null, siteChange: null,
    isEntriesLoaded: false, isTreatmentsLoaded: false, lastEntryDate: null,
    derived: { basal: [], iob: [], cob: [], forecast: [], pumpSync: null },
  });
  showError("");
  start();
}

function start() {
  clearInterval(pollTimer);
  showView();
  if (!S.isConfigured()) return setLive("idle", "");
  poll();
  pollTimer = setInterval(poll, POLL_MS);
}

// En inställning ändrades — räkna om det som påverkas och rita om
function onSettingChange(key) {
  if (/cob/i.test(key) && state.isTreatmentsLoaded) computeDerived(Date.now());
  if (key.startsWith("alarm")) {
    if (key === "alarmOn" && S.get("alarmOn")) requestPermission();
    checkAlarm(state.entries);
  }
  render();
}

async function testNightscout(config) {
  if (!/^https:\/\//.test(config.url)) throw new Error("Adressen måste börja med https://");
  await api("/api/v1/entries.json", { count: 1 }, config).catch((err) => {
    throw new Error(/40[13]/.test(err.message) ? "Nightscout nekade åtkomst — kontrollera token" : `Kunde inte ansluta (${err.message})`);
  });
}

$("ranges").innerHTML = RANGES.map((h) => `<button type="button" data-h="${h}" aria-pressed="${h === charts.analysis.rangeHours}">${h}h</button>`).join("");
$("ranges").addEventListener("click", (ev) => ev.target.dataset.h && setRange(+ev.target.dataset.h));
$("table-view").addEventListener("toggle", () => $("table-view").open && renderTable());
window.addEventListener("hashchange", showView);
window.addEventListener("resize", renderChart);
// Ljust/mörkt läge byts → färgerna läses om från CSS
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderChart);
// "x min sedan" räknas upp och påminnelser kontrolleras mellan hämtningarna
setInterval(() => { renderTiles(); checkReminders(state); }, 30_000);

// Service worker krävs för "Installera app" och notiser i Chrome på Android (cachar inget, se sw.js)
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch((err) => console.error(err));

setupAlarms();
S.setupSettings({ onChange: onSettingChange, onConnect: restart, testNightscout, testDexcom: (c) => Dexcom.login(c.dexUser, c.dexPass) });
start();
