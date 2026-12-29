// alarms.js — appens AlarmManager + SensorReminderManager för webben.
// Skillnad mot appen: en webbsida kan inte schemalägga notiser i förväg, så allt här
// fungerar bara medan sidan är öppen.
import { get } from "./settings.js";
import { risingHighState, reminderTimes } from "./calc.js";

const FIRED_KEY = "insugraph-fired-reminders";
const DAY = 24 * 3_600_000;
const $ = (id) => document.getElementById(id);
let isRisingHighActive = false; // larma en gång per högt tillfälle, inte vid varje hämtning
let audio = null;

// MARK: - Notify

// Webbläsare tillåter ljud först efter ett tryck på sidan
function unlockAudio() {
  audio ??= new (window.AudioContext ?? window.webkitAudioContext)();
  if (audio.state === "suspended") audio.resume().catch(() => {});
}

// Tre korta toner
function beep() {
  if (audio?.state !== "running") return;
  [0, 0.25, 0.5].forEach((delay) => {
    const tone = audio.createOscillator(), gain = audio.createGain(), at = audio.currentTime + delay;
    tone.frequency.value = 880;
    gain.gain.setValueAtTime(0.25, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.2);
    tone.connect(gain).connect(audio.destination);
    tone.start(at);
    tone.stop(at + 0.2);
  });
}

// Ruta på sidan + ljud alltid; systemnotis om det är tillåtet
async function notify(title, body, tag) {
  // En ruta per sort (tag) — en påminnelse får aldrig ersätta ett larm
  document.querySelector(`.notice[data-tag="${tag}"]`)?.remove();
  const box = document.createElement("section");
  box.className = "card notice";
  box.dataset.tag = tag;
  box.innerHTML = `<div><b></b><p></p></div><button class="btn" type="button">OK</button>`;
  box.querySelector("b").textContent = title;
  box.querySelector("p").textContent = body;
  box.querySelector("button").addEventListener("click", () => box.remove());
  $("notices").append(box);
  beep();
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    // Android kräver att notisen går via service workern
    const reg = await navigator.serviceWorker?.getRegistration();
    const options = { body, tag, renotify: true, icon: "icons/icon-192.png" };
    reg?.active ? await reg.showNotification(title, options) : new Notification(title, options);
  } catch (err) { console.error(err); }
}

export async function requestPermission() {
  if ("Notification" in window && Notification.permission === "default") await Notification.requestPermission();
  renderPermission();
}

function renderPermission() {
  $("notify-status").textContent = !("Notification" in window)
    ? "Webbläsaren stöder inte notiser här. På iPhone: lägg till sidan på hemskärmen först."
    : { granted: "Notiser är tillåtna.", denied: "Notiser är blockerade i webbläsarens inställningar. Larm visas ändå på sidan." }[Notification.permission]
      ?? "Notiser är inte tillåtna än. Larm visas ändå på sidan.";
}

// MARK: - Checks

export function checkAlarm(entries) {
  const state = get("alarmOn") ? risingHighState(entries, get("alarmLimit") * 18, get("alarmMinutes")) : "off";
  if (state === "off") isRisingHighActive = false;
  if (state !== "alarm" || isRisingHighActive) return;
  isRisingHighActive = true;
  notify("Stigande högt larm", `Blodsockret har legat högt i minst ${get("alarmMinutes")} min och trendar inte nedåt.`, "rising-high");
}

// Varje påminnelse visas en gång. Var sidan stängd vid klockslaget visas den när sidan
// öppnas, så länge nålen/sensorn inte har gått ut.
export function checkReminders({ siteChange, sensorStart }) {
  let fired;
  try { fired = JSON.parse(localStorage.getItem(FIRED_KEY)) ?? []; } catch { fired = []; }
  const now = Date.now();
  const due = [];
  for (const [title, name, since, days] of [["Nålbyte", "Nålen", siteChange, get("siteDays")], ["Sensorbyte", "Sensorn", sensorStart, get("sensorDays")]]) {
    if (since == null || now >= since + days * DAY) continue;
    const ids = reminderTimes(since, days, [get("reminder1"), get("reminder2")])
      .filter((at) => at <= now).map((at) => `${title}-${at}`).filter((id) => !fired.includes(id));
    if (!ids.length) continue;
    fired.push(...ids);
    due.push([title, `${name} har snart suttit i ${days} dygn — dags att byta?`]);
  }
  if (!due.length) return;
  try { localStorage.setItem(FIRED_KEY, JSON.stringify(fired.slice(-20))); } catch {}
  notify(due.map(([title]) => title).join(" och "), due.map(([, body]) => body).join(" "), "reminder");
}

// MARK: - Setup

export function setupAlarms() {
  document.addEventListener("pointerdown", unlockAudio);
  document.addEventListener("keydown", unlockAudio);
  $("notify-test").addEventListener("click", async () => {
    unlockAudio();
    await requestPermission();
    notify("Testnotis", "Så här ser larm och påminnelser ut.", "test");
  });
  renderPermission();
}
