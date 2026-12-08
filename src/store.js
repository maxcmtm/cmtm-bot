// אחסון לידים מתמשך (קובץ JSON על דיסק, שורד ריסטארט).
// כל ליד: phone, name, persona, score, status, seqStep, היסטוריה, חותמות זמן.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.js";

const FILE = join(DATA_DIR, "leads.json");
const MAX_TURNS = 60; // היסטוריה מלאה לתצוגה בדאשבורד (למודל נשלחות רק האחרונות)

if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

let state = { leads: {}, seen: [] }; // seen = message ids שטופלו
try {
  if (existsSync(FILE)) state = JSON.parse(readFileSync(FILE, "utf8"));
} catch (e) {
  console.error("[store] קריאת leads.json נכשלה, מתחיל ריק:", e.message);
}
if (!state.leads) state.leads = {};
if (!state.seen) state.seen = [];
if (!state.runtime) state.runtime = {}; // הגדרות שניתן לעדכן בזמן ריצה (למשל טוקן)

// מיגרציה חד-פעמית: תיוג מקור ללידים ישנים (לפני הוספת השדה)
// ליד שנשלחה לו הודעת חימום (lastDripTs) או שממתין ברצף — נכנס דרך הפלואו; אחרת פנייה נכנסת
for (const l of Object.values(state.leads)) {
  if (!l.source) {
    l.source = l.lastDripTs > 0 || l.status === "in_sequence" ? "drip" : "inbound";
  }
}

// טוקן וואטסאפ שעודכן בזמן ריצה (גובר על משתנה הסביבה). שורד ריסטארט (על הדיסק).
export function getRuntimeToken() {
  return state.runtime?.whatsappToken || "";
}
export function setRuntimeToken(t) {
  state.runtime.whatsappToken = t || "";
  save();
}
export function getFireberryToken() {
  return state.runtime?.fireberryToken || "";
}
export function setFireberryToken(t) {
  state.runtime.fireberryToken = t || "";
  save();
}
export function getGroqToken() {
  return state.runtime?.groqToken || "";
}
export function setGroqToken(t) {
  state.runtime.groqToken = t || "";
  save();
}
// זיכרון התראות מערכת (מניעת הצפה: התראה פעם ב-X שעות לכל תקלה)
export function getLastAlert(key) {
  return (state.runtime?.lastAlerts || {})[key] || 0;
}
export function setLastAlert(key) {
  if (!state.runtime.lastAlerts) state.runtime.lastAlerts = {};
  state.runtime.lastAlerts[key] = Date.now();
  save();
}

// מעקב מסירה: מונים יומיים של סטטוסי מטא (sent/delivered/read/failed) וקודי השגיאה של failed.
// 16.11.2026: תפוצה של 1,678 הזמנות חזרה 200 על כל שליחה ואף אחד לא ענה, ולא הייתה לנו
// דרך לדעת אם ההודעות הגיעו לטלפונים. נשמרים 21 ימים אחרונים.
export function bumpDelivery(status, code, title) {
  if (!status) return;
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
  if (!state.runtime.delivery) state.runtime.delivery = {};
  const d = state.runtime.delivery;
  if (!d[day]) d[day] = { sent: 0, delivered: 0, read: 0, failed: 0, errors: {} };
  if (status in d[day] && status !== "errors") d[day][status]++;
  if (status === "failed") {
    const k = String(code || "unknown");
    if (!d[day].errors[k]) d[day].errors[k] = { n: 0, title: String(title || "").slice(0, 160) };
    d[day].errors[k].n++;
  }
  const days = Object.keys(d).sort();
  while (days.length > 21) delete d[days.shift()];
  save();
}
export function getDelivery() { return state.runtime?.delivery || {}; }

// תפוצה המונית: המשימה נשמרת על הדיסק כדי לשרוד ריסטארט/פריסה (ממשיכים מהאינדקס) ולתמוך בתזמון (startAt)
export function getBroadcastJob() { return state.runtime?.broadcastJob || null; }
export function setBroadcastJob(j) { state.runtime.broadcastJob = j || null; save(); }

// הקפאת מכירה יזומה (מקס, 16.11.2026): נועה ממשיכה לענות לכל מי שכותב אליה,
// אבל לא יוזמת — לא הודעת פתיחה, לא שלב חימום, לא תזכורת. הבדיקה: האם רצף
// החימום "מחמם יתר על המידה" ומשאיר לנציג ליד שאין איתו על מה לדבר.
// {until, by, reason, startedTs}. חייב `until`: הקפאה בלי תאריך תפוגה הופכת
// בתוך חודש להקפאה קבועה שאיש לא זוכר להסיר, אז כזו לא נחשבת פעילה בכלל.
export function getSalesFreeze() {
  return state.runtime?.salesFreeze || null;
}
export function salesFreezeActive() {
  const f = state.runtime?.salesFreeze;
  if (!f || !f.until) return false;
  return Date.now() < f.until;
}
export function setSalesFreeze(f) {
  state.runtime.salesFreeze = f || null;
  save();
}
// לידים שנכנסו בזמן ההקפאה ולא קיבלו הודעת פתיחה. מקס, 16.11: "לא צריך לשלוח
// לו אחרי זה רטרו" — הם נשארים מסומנים גם אחרי שההקפאה פגה, עד שמשחררים
// אותם במפורש. בלי הסימון הזה, יום הסיום מתחיל במפץ של פתיחות בנות שבועיים.
export function heldByFreezeLeads() {
  return Object.values(state.leads).filter((l) => l.heldByFreeze);
}

// מצב קמפיין: תפוצת מבצע שבה "אני רוצה להרשם" = רישום ל-CRM עם מקור + ליד חם + התראה
// {active, name, sourceValue, reply, until}
export function getCampaign() {
  const c = state.runtime?.campaign || null;
  if (!c || !c.active) return null;
  if (c.until && Date.now() > c.until) return null;
  return c;
}
export function setCampaign(c) {
  state.runtime.campaign = c || null;
  save();
}

// קמפיינים לפי תבנית: כמה תפוצות במקביל, כל אחת עם מקור/תשובה/כפתורים משלה.
// ההתאמה לליד נעשית לפי התבנית האחרונה שנשלחה אליו (הסימון בהיסטוריה), לא לפי "הקמפיין הפעיל".
export function getCampaignFor(template) {
  const c = (state.runtime?.campaigns || {})[template] || null;
  if (!c) return null;
  if (c.until && Date.now() > c.until) return null;
  return c;
}
export function setCampaignFor(template, c) {
  if (!state.runtime.campaigns) state.runtime.campaigns = {};
  if (c) state.runtime.campaigns[template] = c; else delete state.runtime.campaigns[template];
  save();
}
export function listCampaigns() {
  return Object.values(state.runtime?.campaigns || {}).filter((c) => !c.until || Date.now() <= c.until);
}

// מפתח Anthropic בזמן ריצה (גובר על ANTHROPIC_API_KEY) — לרוטציית מפתח בלי לגעת ב-Render: POST /admin/token {anthropicKey}
export function getRuntimeAnthropicKey() {
  return state.runtime?.anthropicKey || "";
}
export function setRuntimeAnthropicKey(k) {
  state.runtime.anthropicKey = k || "";
  save();
}

// מפתח הקליטה הישירה ל-CRM החדש (גובר על CRM_INTAKE_KEY) — POST /admin/token {crmIntake:{key, url?}}; {crmIntake:null} מכבה
export function getRuntimeCrmIntake() {
  const c = state.runtime?.crmIntake;
  return c && c.key ? c : null;
}
export function setRuntimeCrmIntake(c) {
  state.runtime.crmIntake = c && c.key ? { key: c.key, ...(c.url ? { url: c.url } : {}) } : null;
  save();
}

// פרוקסי המנוי בזמן ריצה (גובר על LLM_PROXY_*) — POST /admin/token {llmProxy:{url,secret}}
// {llmProxy:null} מחזיר את נועה ל-API בתשלום.
export function getRuntimeLlmProxy() {
  const p = state.runtime?.llmProxy;
  return p && p.url && p.secret ? p : null;
}
export function setRuntimeLlmProxy(p) {
  state.runtime.llmProxy = p && p.url && p.secret ? { url: p.url, secret: p.secret } : null;
  save();
}

// מודל בזמן ריצה (גובר על BOT_MODEL) — להחלפת מודל בלי פריסה: POST /admin/token {model}
export function getRuntimeModel() {
  return state.runtime?.model || "";
}
export function setRuntimeModel(m) {
  state.runtime.model = m || "";
  save();
}

// מעקב צריכת טוקנים לפי יום ומודל — כדי לדעת מה נועה באמת עולה (ולא לנחש מי שרף את הקרדיט)
export function logUsage(model, usage = {}) {
  if (!state.usage) state.usage = {};
  const day = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Jerusalem" })).toISOString().slice(0, 10);
  const key = `${day}|${model}`;
  const u = state.usage[key] || { day, model, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  u.calls++;
  u.input += usage.input_tokens || 0;
  u.output += usage.output_tokens || 0;
  u.cacheRead += usage.cache_read_input_tokens || 0;
  const cc = usage.cache_creation || {};
  u.cacheWrite5m += cc.ephemeral_5m_input_tokens || 0;
  u.cacheWrite1h += cc.ephemeral_1h_input_tokens ?? ((usage.cache_creation_input_tokens || 0) - (cc.ephemeral_5m_input_tokens || 0));
  state.usage[key] = u;
  // שומרים 60 יום
  const keys = Object.keys(state.usage).sort();
  while (keys.length > 60 * 4) delete state.usage[keys.shift()];
  save();
}
export function getUsage(days = 7) {
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  return Object.values(state.usage || {}).filter((u) => u.day >= since).sort((a, b) => a.day.localeCompare(b.day));
}

// ייצוא/ייבוא של כל המצב (להעברת שרת): leads, seen, runtime, sends, failures, reports, pending
export function exportState() {
  return state;
}
export function importState(obj) {
  if (!obj || typeof obj !== "object" || !obj.leads) throw new Error("state חסר leads");
  state = obj;
  if (!state.seen) state.seen = [];
  if (!state.runtime) state.runtime = {};
  save();
  return { leads: Object.keys(state.leads).length, seen: state.seen.length, pending: (state.pending || []).length };
}

// תור הודעות שנכשלו (קרדיט Anthropic נגמר וכו') — מנוסות שוב אוטומטית כשהשירות חוזר.
// 13 תקריות קרדיט עד 12/10: בכל פעם לידים נשארו בלי מענה עד ששוחזרו ידנית.
export function addPending(entry) {
  if (!state.pending) state.pending = [];
  state.pending.push({ ts: Date.now(), tries: 0, ...entry });
  if (state.pending.length > 300) state.pending = state.pending.slice(-300);
  save();
}
export function getPending() { return state.pending || []; }
export function setPending(list) { state.pending = list; save(); }

// יומן שליחות שירות (תבניות/טקסט מאוטומציות ומהדאשבורד) — 500 אחרונות
export function logSend(entry) {
  if (!state.sends) state.sends = [];
  state.sends.push({ ts: Date.now(), ...entry });
  if (state.sends.length > 500) state.sends = state.sends.slice(-500);
  save();
}
export function getSends() { return state.sends || []; }

// NOA2CRM (07.12.2026): הודעות שעוד לא נכנסו לכרטיס ב-CRM (אין כרטיס עדיין / ה-CRM לא ענה) - ניסיון חוזר מדורג, שורד ריסטארט
export function getCrmMsgRetry() { return state.crmMsgRetry || []; }
export function setCrmMsgRetry(list) { state.crmMsgRetry = list; save(); }

// טלפון המזכירות/שירות להסלמות של תלמידים קיימים
export function getServicePhone() {
  return state.runtime?.servicePhone || "";
}
export function setServicePhone(p) {
  state.runtime.servicePhone = p || "";
  save();
}

// דריסות בזמן ריצה למצב האוטומציות של n8n (key → true/false). ריק = ברירת המחדל מהקוד.
export function getAutomationOverrides() {
  return state.runtime?.automationOverrides || {};
}
export function setAutomationOverride(key, active) {
  if (!state.runtime.automationOverrides) state.runtime.automationOverrides = {};
  if (active === null) delete state.runtime.automationOverrides[key];
  else state.runtime.automationOverrides[key] = !!active;
  save();
}

// טלפון מנהלת המכירות להתראות ליד חם (וואטסאפ)
export function getAlertPhone() {
  return state.runtime?.alertPhone || "";
}
export function setAlertPhone(p) {
  state.runtime.alertPhone = p || "";
  save();
}
// דוחות סקירה שבועית (נכתבים ע"י סוכן מתוזמן, מוצגים בדאשבורד)
export function saveReport(text) {
  if (!state.reports) state.reports = [];
  state.reports.push({ ts: Date.now(), text });
  if (state.reports.length > 8) state.reports = state.reports.slice(-8);
  save();
}
export function latestReport() {
  return (state.reports || [])[state.reports?.length - 1] || null;
}

// יומן כשלים — הודעות שלא קיבלו מענה מלא (נשמר לתחקור והצגה בדאשבורד)
export function logFailure(entry) {
  if (!state.failures) state.failures = [];
  state.failures.push({ ...entry, ts: Date.now() });
  if (state.failures.length > 100) state.failures = state.failures.slice(-50);
  save();
}
export function getFailures() {
  return state.failures || [];
}
export function clearFailures() {
  state.failures = [];
  save();
}

// מתג השהיה זמני — כשפעיל, הבוט לא עונה ולא שולח חימום
export function isPaused() {
  return !!state.runtime?.paused;
}
export function setPaused(b) {
  state.runtime.paused = !!b;
  save();
}

let saveTimer = null;
function save() {
  // דחיית כתיבה קצרה כדי לא לכתוב על כל שינוי
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      writeFileSync(FILE, JSON.stringify(state, null, 2));
    } catch (e) {
      console.error("[store] שמירה נכשלה:", e.message);
    }
  }, 300);
}

export function alreadyProcessed(id) {
  if (!id) return false;
  if (state.seen.includes(id)) return true;
  state.seen.push(id);
  if (state.seen.length > 3000) state.seen = state.seen.slice(-1500);
  save();
  return false;
}

export function getLead(phone, name) {
  let l = state.leads[phone];
  if (!l) {
    l = {
      id: phone,
      name: name || "",
      persona: "unknown",
      score: 0,
      status: "active_chat", // ליד שכתב מיוזמתו
      seqStep: 0,
      history: [],
      fireberryId: "",
      source: "inbound", // פנה מיוזמתו בוואטסאפ (לא דרך פלואו החימום)
      lastInboundTs: Date.now(),
      lastDripTs: 0,
      createdTs: Date.now(),
    };
    state.leads[phone] = l;
    save();
  }
  if (name && !l.name) {
    l.name = name;
    save();
  }
  return l;
}

export function getHistory(phone) {
  return state.leads[phone]?.history || [];
}

export function pushTurn(phone, userText, botText) {
  const l = getLead(phone);
  l.history.push({ role: "user", content: userText });
  l.history.push({ role: "assistant", content: botText });
  while (l.history.length > MAX_TURNS) l.history.shift();
  save();
}

// הוספת תור "נציג" בודד להיסטוריה (למשל תוכן תבנית שנשלחה) כדי לשמור רצף שיחה
export function pushAssistantTurn(phone, text) {
  const l = getLead(phone);
  l.history.push({ role: "assistant", content: text });
  while (l.history.length > MAX_TURNS) l.history.shift();
  save();
}

export function updateLead(phone, fields = {}) {
  const l = getLead(phone);
  if (fields.persona && fields.persona !== "unknown") l.persona = fields.persona;
  if (fields.scoreDelta) l.score += fields.scoreDelta;
  // רשימת היתר: שדה שלא רשום כאן נזרק בשקט. (16.11: heldByFreeze נפל בדיוק
  // כך — הסימון נכתב, לא נשמר, והליד היה מקבל הודעת פתיחה בדיעבד בסוף ההקפאה.)
  for (const k of ["status", "seqStep", "lastInboundTs", "lastDripTs", "name", "fireberryId", "nudgedTs", "lastIntent", "summary", "fireberrySummaryId", "humanUntil", "confirmedTs", "declinedTs", "attendanceText", "campaignTs", "campaignName", "campaignVia", "heldByFreeze", "source", "lpPrefs", "noaRelevant", "crmCardTs", "crmCardAction", "crmCardDryTs"]) {
    if (k in fields) l[k] = fields[k];
  }
  save();
  return l;
}

// NOACARD (08.12.2026): קריאה בלי ליצור ליד חדש (getLead יוצר)
export function peekLead(phone) {
  return state.leads[phone] || null;
}

// כל הלידים (למנוע החימום)
export function allLeads() {
  return Object.values(state.leads);
}

// מחיקת ליד (לבדיקות / איפוס)
export function deleteLead(phone) {
  if (state.leads[phone]) {
    delete state.leads[phone];
    save();
    return true;
  }
  return false;
}

// יצירת ליד חדש לרצף החימום (מטופס/CRM) אם לא קיים
export function enrollLead(phone, name, fireberryId = "") {
  let l = state.leads[phone];
  if (!l) {
    l = {
      id: phone,
      name: name || "",
      persona: "unknown",
      score: 0,
      status: "in_sequence",
      seqStep: -1, // -1 = עוד לא נשלחה הודעת פתיחה
      history: [],
      fireberryId: fireberryId || "",
      source: "drip", // נכנס דרך פלואו החימום (Fireberry)
      enrolledTs: Date.now(),
      lastInboundTs: 0,
      lastDripTs: 0,
      createdTs: Date.now(),
    };
    state.leads[phone] = l;
    save();
  } else {
    // ליד קיים — רק משלימים מזהה Fireberry. לא מתייגים מחדש ולא מאתחלים רצף
    // (מונע כפילות כשהאוטומציה נורית שוב על "פנייה חוזרת" שהבוט עצמו עדכן)
    if (fireberryId && !l.fireberryId) l.fireberryId = fireberryId;
    save();
  }
  return l;
}
