// calc.js — beräkningar portade från iOS-appens Calculations.swift / GlucoseModels.swift.
// Rena funktioner utan DOM — körbara i Node för test mot Swift-versionen.
// Alla tider är millisekunder sedan epoch.

const MIN = 60_000;
const STEP = 5 * MIN; // IOB/basal-upplösning är alltid 5 min (som i appen)

// MARK: - Treatment helpers

export const txDate = (tx) => (tx._ms ??= Date.parse(tx.created_at));
export const isBolus = (tx) => (tx.insulin ?? 0) > 0;
export const hasCarbs = (tx) => (tx.carbs ?? 0) > 0;
export const isTemp = (tx) => tx.eventType === "Temp Basal" && (tx.duration ?? 0) > 0;

// MARK: - Dedup

// Kopior från flera uppladdare inom 2,5 min grupperas; ur varje grupp behålls den som bäst
// följer 5-minutersrytmen relativt förra valda värdet. Returnerar nyast-först.
export function deduplicated(entries) {
  const sorted = [...entries].sort((a, b) => b.date - a.date);
  const clusters = [];
  for (const e of sorted) {
    const last = clusters.at(-1);
    if (last && last[0].date - e.date < 150_000) last.push(e);
    else clusters.push([e]);
  }
  // Avvikelse från närmaste multipel av 5 min
  const cadenceError = (a, b) => {
    const d = Math.abs(a - b) / 1000;
    return Math.abs(d - Math.round(d / 300) * 300);
  };
  const kept = [];
  clusters.forEach((cluster, i) => {
    const refs = kept.length ? [kept.at(-1).date] : (clusters[i + 1] ?? []).map((e) => e.date);
    if (cluster.length === 1 || !refs.length) return kept.push(cluster[0]);
    const score = (e) => Math.min(...refs.map((r) => cadenceError(e.date, r)));
    kept.push(cluster.reduce((best, e) => (score(e) < score(best) ? e : best)));
  });
  return kept;
}

// MARK: - Basal

export const timeSteps = (start, end, step = STEP) => {
  const out = [];
  for (let t = start; t <= end; t += step) out.push(t);
  return out;
};

// Schemalagd basal (E/h) för tid på dygnet — lokal tid, som appen
export function scheduledBasalRate(ms, schedule) {
  if (!schedule.length) return 0;
  const d = new Date(ms);
  const secs = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
  return (schedule.findLast((b) => b.timeAsSeconds <= secs) ?? schedule.at(-1)).value;
}

// Temp-basaler med förtolkade datum, sorterade på start (krav för svepet)
export const parseTemps = (treatments) =>
  treatments
    .filter(isTemp)
    .map((tx) => ({ start: txDate(tx), end: txDate(tx) + tx.duration * MIN, rate: tx.absolute ?? tx.rate, percent: tx.percent }))
    .sort((a, b) => a.start - b.start);

// Faktisk basal vid varje (stigande) tidpunkt — ett svep, senast startade temp gäller tills den löper ut
export function actualBasalRates(times, schedule, temps) {
  let next = 0, current = null;
  return times.map((t) => {
    while (next < temps.length && temps[next].start <= t) current = temps[next++];
    const scheduled = scheduledBasalRate(t, schedule);
    if (!current || t >= current.end) return scheduled;
    if (current.rate != null) return current.rate;
    if (current.percent != null) return (scheduled * (100 + current.percent)) / 100;
    return scheduled;
  });
}

export function basalRatePoints(schedule, treatments, start, end) {
  if (!schedule.length) return [];
  const times = timeSteps(start, end);
  const rates = actualBasalRates(times, schedule, parseTemps(treatments));
  return times.map((t, i) => [t, rates[i]]);
}

// MARK: - IOB

// Bilinjär aktivitetskurva: andel kvar `t` minuter efter dos
function iobFraction(t, tp, td) {
  if (t <= 0) return 1;
  if (t >= td) return 0;
  return t <= tp ? 1 - (t * t) / (tp * td) : ((td - t) * (td - t)) / (td * (td - tp));
}

// Bolus + faktisk basal (bara absoluta temp-rater, som appen), glidande DIA-fönster
export function calculateIOB(treatments, diaHours, start, end) {
  const diaMin = diaHours * 60, diaMs = diaMin * MIN, tp = diaMin * 0.3125;
  const bolusDoses = treatments.filter(isBolus).map((tx) => [txDate(tx), tx.insulin]);
  const deliveryTimes = timeSteps(start - diaMs, end).filter((t) => t < end);
  const rates = actualBasalRates(deliveryTimes, [], parseTemps(treatments));
  const basalDoses = deliveryTimes.flatMap((t, i) => (rates[i] > 0 ? [[t, rates[i] * (5 / 60)]] : []));
  const doses = [...bolusDoses, ...basalDoses].sort((a, b) => a[0] - b[0]);

  let lo = 0, hi = 0;
  return timeSteps(start, end).map((t) => {
    while (hi < doses.length && doses[hi][0] <= t) hi++;
    while (lo < hi && t - doses[lo][0] >= diaMs) lo++;
    let iob = 0;
    for (let i = lo; i < hi; i++) iob += doses[i][1] * iobFraction((t - doses[i][0]) / MIN, tp, diaMin);
    return [t, iob];
  });
}

// MARK: - COB

// Nightscouts modell: orörd under delay, sedan linjär nedbrytning; måltider sekventiellt
export function calculateCOB(treatments, absorptionRate, delayMinutes, start, end) {
  if (absorptionRate <= 0) return [];
  const perMs = absorptionRate / 3_600_000;
  let lastDecayedBy = -Infinity;
  const meals = treatments
    .filter(hasCarbs)
    .map((tx) => [txDate(tx), tx.carbs])
    .sort((a, b) => a[0] - b[0])
    .map(([date, carbs]) => {
      const wait = Math.max(delayMinutes * MIN, lastDecayedBy - date);
      lastDecayedBy = date + wait + carbs / perMs;
      return { date, carbs, decayedBy: lastDecayedBy };
    });
  return timeSteps(start, end).map((t) => [
    t,
    meals.reduce((sum, m) => (t < m.date ? sum : sum + Math.min(m.carbs, Math.max(0, m.decayedBy - t) * perMs)), 0),
  ]);
}

// MARK: - AR2 forecast & stats

// entries nyast-först; 6 steg à 5 min, i mg/dL
export function ar2Forecast(entries, steps = 6) {
  if (entries.length < 2) return [];
  let [p1, p2] = [entries[0].sgv, entries[1].sgv];
  const out = [];
  for (let i = 1; i <= steps; i++) {
    const next = Math.min(Math.max(1.72 * p1 - 0.72 * p2, 40), 400);
    [p2, p1] = [p1, next];
    out.push([entries[0].date + i * STEP, next]);
  }
  return out;
}

// Andel (%) av senaste 24h inom [low, high] mg/dL
export function timeInRange(entries, lowMgdl, highMgdl, now = Date.now()) {
  const recent = entries.filter((e) => e.date >= now - 24 * 3600_000);
  if (!recent.length) return null;
  return (recent.filter((e) => e.sgv >= lowMgdl && e.sgv <= highMgdl).length / recent.length) * 100;
}

// MARK: - Alarm & reminders

// Appens AlarmManager.checkRisingHigh. "off" = inte ihållande högt (larmet nollställs),
// "falling" = högt men på väg ned (inget larm, men tillfället pågår), "alarm" = larma.
export function risingHighState(entries, limitMgdl, minutes, now = Date.now()) {
  const recent = entries.filter((e) => e.date >= now - minutes * MIN);
  if (!recent.length || !recent.every((e) => e.sgv >= limitMgdl)) return "off";
  // Trendpilen missar svaga nedgångar — jämför därför alltid de två senaste värdena också
  const isFalling = ["FortyFiveDown", "SingleDown", "DoubleDown"].includes(entries[0].direction)
    || (entries.length > 1 && entries[0].sgv < entries[1].sgv);
  return isFalling ? "falling" : "alarm";
}

// Första gången varje klockslag ("HH:MM") infaller i det sista dygnet före utgång
export function reminderTimes(since, days, clocks) {
  const windowStart = since + (days - 1) * 24 * 3600_000;
  return clocks.map((clock) => {
    const [h, m] = clock.split(":").map(Number);
    const at = new Date(windowStart);
    at.setHours(h, m, 0, 0);
    if (at < windowStart) at.setDate(at.getDate() + 1);
    return at.getTime();
  });
}
