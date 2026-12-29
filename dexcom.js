// dexcom.js — Dexcom Share (internationellt konto), portad från appens DexcomShareClient.swift.
// Dexcoms server tillåter anrop direkt från webbläsaren (CORS), så ingen egen server behövs.

const BASE = "https://shareous1.dexcom.com/ShareWebServices/Services";
const APP_ID = "d89443d2-327c-4a6f-89e5-496bbb0317db";
const SESSION_ERRORS = ["SessionIdNotFound", "SessionExpired", "SessionNotValid"];
let sessionId = null;

export async function login(accountName, password) {
  const res = await fetch(`${BASE}/General/LoginPublisherAccountByName`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountName, password, applicationId: APP_ID }),
  });
  const sid = res.ok ? await res.json().catch(() => null) : null;
  // Fel uppgifter kan ge HTTP 200 med ett id av bara nollor
  if (typeof sid !== "string" || !/[1-9a-f]/i.test(sid)) {
    throw new Error("Dexcom: inloggningen misslyckades — kontrollera användarnamn och lösenord");
  }
  return (sessionId = sid);
}

// Senaste dygnet som { date, sgv, direction } — samma form som Nightscouts entries
export async function fetchEntries(accountName, password, isRetry = false) {
  const sid = sessionId ?? await login(accountName, password);
  const res = await fetch(`${BASE}/Publisher/ReadPublisherLatestGlucoseValues?sessionId=${encodeURIComponent(sid)}&minutes=1440&maxCount=1500`);
  if (!res.ok) {
    const code = (await res.json().catch(() => null))?.Code;
    if (isRetry || !SESSION_ERRORS.includes(code)) throw new Error(`Dexcom: HTTP ${res.status}`);
    sessionId = null; // sessionen gick ut — logga in på nytt och försök en gång till
    return fetchEntries(accountName, password, true);
  }
  return (await res.json())
    .map((r) => ({ date: +/\((\d+)/.exec(r.WT)?.[1], sgv: r.Value, direction: r.Trend }))
    .filter((e) => e.date > 0 && e.sgv > 0);
}
