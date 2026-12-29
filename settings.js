// settings.js — samma inställningar som appens SettingsView. Allt sparas bara i den här
// webbläsaren (localStorage) och slår igenom direkt, utan spara-knapp.

const SETTINGS_KEY = "insugraph-settings";
const CONFIG_KEY = "t1d-web-config"; // inloggningsuppgifter: { url, token, dexUser, dexPass }

const $ = (id) => document.getElementById(id);
const load = (key) => { try { return JSON.parse(localStorage.getItem(key)) ?? {}; } catch { return {}; } };
const store = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };

// MARK: - Values

// Appens standardvärden. Enhet, målvärden och absorption skrivs över av det Nightscout anger,
// men bara tills man själv har ändrat dem här.
const defaults = {
  useMMOL: true, low: 3.9, high: 7.8,
  siteDays: 3, sensorDays: 10,
  reminder1: "09:00", reminder2: "16:00",
  alarmOn: false, alarmLimit: 10, alarmMinutes: 15,
  showCOB: true, cobAsNightscout: true, cobDelay: 20, cobRate: 20,
};
const saved = load(SETTINGS_KEY);
let profileCarbsHr = 20;

export const get = (key) => saved[key] ?? defaults[key];
export const setDefaults = (values) => { Object.assign(defaults, values); refresh(); };
export const setProfileCarbsHr = (rate) => { profileCarbsHr = rate; refresh(); };

// Avrundas så att t.ex. 70/18*18 blir exakt 70 och inte 70,00000001
const toMgdl = (mmol) => Math.round(mmol * 18 * 1000) / 1000;
export const lowMgdl = () => toMgdl(get("low"));
export const highMgdl = () => toMgdl(get("high"));
export const cobDelay = () => (get("cobAsNightscout") ? 20 : get("cobDelay"));
export const cobRate = () => (get("cobAsNightscout") ? profileCarbsHr : get("cobRate"));

// MARK: - Config

export const config = load(CONFIG_KEY);
export const hasNightscout = () => Boolean(config.url);
export const hasDexcom = () => Boolean(config.dexUser && config.dexPass);
export const isConfigured = () => hasNightscout() || hasDexcom();
export function updateConfig(values) {
  Object.assign(config, values);
  store(CONFIG_KEY, config);
}

// MARK: - Rows

const mmol = (v) => v.toFixed(1);
const isAlarmOn = () => get("alarmOn");
const isCOBShown = () => get("showCOB");
const isCustomCOB = () => get("showCOB") && !get("cobAsNightscout");
const isNightscoutCOB = () => get("showCOB") && get("cobAsNightscout");

// Samma avsnitt och gränser som appen (larmgränsen har finare steg: 0,1 i stället för 0,5). `show` = raden syns bara när villkoret gäller.
const SECTIONS = {
  "set-unit": [{ type: "toggle", key: "useMMOL", label: "Visa i mmol/L" }],
  "set-targets": [
    { type: "step", key: "low", label: "Lågt mål", min: 2, max: 6, step: 0.1, text: mmol },
    { type: "step", key: "high", label: "Högt mål", min: 6, max: 15, step: 0.1, text: mmol },
  ],
  "set-lifetime": [
    { type: "step", key: "siteDays", label: "Nål", min: 1, max: 14, step: 1, text: (v) => `${v} dygn` },
    { type: "step", key: "sensorDays", label: "Sensor", min: 1, max: 21, step: 1, text: (v) => `${v} dygn` },
  ],
  "set-reminders": [
    { type: "time", key: "reminder1", label: "Påminnelse 1" },
    { type: "time", key: "reminder2", label: "Påminnelse 2" },
  ],
  "set-alarm": [
    { type: "toggle", key: "alarmOn", label: "Stigande högt larm" },
    { type: "step", key: "alarmLimit", label: "Gräns", min: 6, max: 20, step: 0.1, text: (v) => `${mmol(v)} mmol/L`, show: isAlarmOn },
    { type: "step", key: "alarmMinutes", label: "Tid över gränsen", min: 5, max: 60, step: 5, text: (v) => `${v} min`, show: isAlarmOn },
  ],
  "set-carbs": [
    { type: "toggle", key: "showCOB", label: "Visa kolhydrater (COB)" },
    { type: "toggle", key: "cobAsNightscout", label: "Samma som Nightscout", show: isCOBShown },
    { type: "info", label: "Fördröjning", text: () => "20 min", show: isNightscoutCOB },
    { type: "info", label: "Absorption", text: () => `${Math.round(profileCarbsHr)} g/h (profil)`, show: isNightscoutCOB },
    { type: "step", key: "cobDelay", label: "Fördröjning", min: 0, max: 60, step: 5, text: (v) => `${v} min`, show: isCustomCOB },
    { type: "step", key: "cobRate", label: "Absorption", min: 5, max: 60, step: 5, text: (v) => `${v} g/h`, show: isCustomCOB },
  ],
};

const refreshers = [];
const refresh = () => refreshers.forEach((update) => update());

// Ett tryck = ett steg; håll in för att stega snabbt (som iOS Stepper)
function setupHold(button, action) {
  let timer, isHeld = false;
  const stop = () => clearInterval(timer); // rensar även setTimeout (samma id-serie)
  button.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    stop();
    isHeld = false;
    timer = setTimeout(() => {
      isHeld = true;
      timer = setInterval(() => (button.disabled ? stop() : action()), 80);
    }, 400);
  });
  ["pointerup", "pointerleave", "pointercancel"].forEach((type) => button.addEventListener(type, stop));
  window.addEventListener("blur", stop);
  button.addEventListener("contextmenu", (ev) => ev.preventDefault()); // långtryck på telefon
  button.addEventListener("click", () => { if (!isHeld) action(); isHeld = false; });
}

// Raderna byggs en gång och uppdateras sedan på plats, så att fokus på knapparna behålls
function buildRow(spec, onChange) {
  const isToggle = spec.type === "toggle";
  const row = document.createElement(isToggle || spec.type === "time" ? "label" : "div");
  row.className = "set-row";
  const set = (value) => { saved[spec.key] = value; store(SETTINGS_KEY, saved); refresh(); onChange(spec.key); };
  let update;

  if (isToggle) {
    row.innerHTML = `<span>${spec.label}</span><input type="checkbox" role="switch" class="switch">`;
    const input = row.querySelector("input");
    input.addEventListener("change", () => set(input.checked));
    update = () => { input.checked = get(spec.key); };
  } else if (spec.type === "time") {
    row.innerHTML = `<span>${spec.label}</span><input type="time" required>`;
    const input = row.querySelector("input");
    input.addEventListener("change", () => (input.value ? set(input.value) : refresh())); // tomt fält → återställ
    update = () => { input.value = get(spec.key); };
  } else if (spec.type === "step") {
    row.innerHTML = `<span>${spec.label}</span><output></output><span class="stepper">
      <button type="button" aria-label="Minska ${spec.label}">−</button><button type="button" aria-label="Öka ${spec.label}">+</button></span>`;
    const [minus, plus] = row.querySelectorAll("button");
    const bump = (dir) => {
      const next = +(Math.round(get(spec.key) / spec.step + dir) * spec.step).toFixed(1);
      set(Math.min(Math.max(next, spec.min), spec.max));
    };
    setupHold(minus, () => bump(-1));
    setupHold(plus, () => bump(1));
    update = () => {
      const value = get(spec.key);
      row.querySelector("output").textContent = spec.text(value);
      minus.disabled = value <= spec.min;
      plus.disabled = value >= spec.max;
    };
  } else {
    row.innerHTML = `<span>${spec.label}</span><output></output>`;
    update = () => { row.querySelector("output").textContent = spec.text(); };
  }
  refreshers.push(() => { row.hidden = spec.show ? !spec.show() : false; update(); });
  return row;
}

// MARK: - Connection Forms

// Spara och testa. `test(values)` kastar vid fel; uppgifterna sparas bara när testet lyckas.
function setupForm(formId, fields, test, onConnect) {
  const form = $(formId), status = form.querySelector(".form-status"), button = form.querySelector("[type=submit]");
  const show = (state, text) => { status.dataset.state = state; status.textContent = text; };
  const fill = () => Object.entries(fields).forEach(([key, id]) => { $(id).value = config[key] ?? ""; });
  fill();
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const values = Object.fromEntries(Object.entries(fields).map(([key, id]) =>
      [key, key === "dexPass" ? $(id).value : $(id).value.trim()])); // lösenord kan ha mellanslag
    button.disabled = true;
    show("testing", "Testar…");
    try {
      await test(values);
      updateConfig(values);
      show("ok", "✓ Ansluten");
      onConnect();
    } catch (err) {
      show("error", err.message);
    } finally {
      button.disabled = false;
    }
  });
  form.querySelector(".forget").addEventListener("click", () => {
    updateConfig(Object.fromEntries(Object.keys(fields).map((key) => [key, ""])));
    fill();
    show("idle", "Uppgifterna är borttagna");
    onConnect();
  });
  form.querySelectorAll(".reveal").forEach((b) => b.addEventListener("click", () => {
    const input = b.previousElementSibling, isHidden = input.type === "password";
    input.type = isHidden ? "text" : "password";
    b.textContent = isHidden ? "Dölj" : "Visa";
  }));
}

// MARK: - Setup

export function setupSettings({ onChange, onConnect, testNightscout, testDexcom }) {
  for (const [id, specs] of Object.entries(SECTIONS)) $(id).append(...specs.map((s) => buildRow(s, onChange)));
  setupForm("form-nightscout", { url: "cfg-url", token: "cfg-token" }, testNightscout, onConnect);
  setupForm("form-dexcom", { dexUser: "cfg-dex-user", dexPass: "cfg-dex-pass" }, testDexcom, onConnect);
  refresh();
}
