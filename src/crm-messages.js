// ===== NOA2CRM: כל שיחה של נועה עם ליד נכנסת לכרטיס ב-CRM החדש =====
// NOA2CRM (max-claude, מקס 07.12.2026 + כלל צוות 07.12 14:39): "אם היא מדברת עם ליד ועונה הוא חייב להיות ב-CRM".
// כל הודעה שהליד כותב לנועה, וכל הודעה שיוצאת אליו מהמספר (תשובת נועה, תזכורת, תבנית, תשובה מהדאשבורד), נשלחת ל-
// POST /api/v1/whatsapp של ה-CRM (source noa) ומופיעה בקופסת נועה בכרטיס - כמו שהופיעה עד 01.12 דרך Fireberry.
// אותו מפתח של הקליטה (לקוח nova-lp ב-CRM, צריך הרשאת whatsapp:write). אין מפתח → מדלגים בשקט.
// אף פעם לא עוצר ולא מאט את התשובה ללקוח: כל הודעה נכתבת קודם לתיבת יציאה בדיסק (שורדת פריסה/ריסטארט), ועובד אחד ברקע
// שולח אותה - הודעה אחת בכל פעם, 5 שניות לכל קריאה. ה-CRM לא עונה / אין הרשאה → העובד עוצר 2 דקות (בלי הצפה) וממשיך.
// הכרטיס נמצא לפי הטלפון בכל צורה שבה הוא שמור (05..., 5... בלי 0, 972...). אין כרטיס עדיין / תקלה → ניסיון חוזר מדורג
// (10 דק', שעה, 6, 24, 72 שעות); כרטיס שנפתח אצל נועה (קליטה / ליד חם) מכניס מיד את ההודעות שחיכו לו.
// אותה הודעה לא נכנסת פעמיים: ה-CRM מזהה כל הודעה לפי המזהה שלה (wamid של וואטסאפ), וגם תיבת היציאה לא מחזיקה כפולים.
// מספרי הצוות (מקס, התראות לסמדר, המזכירות) ותבניות ההתראה לא נרשמים. מספרי טלפון לא נכתבים ללוג.
import { createHash } from "node:crypto";
import { crmIntakeConfig, intakeHooks } from "./crm-intake.js";
import { getCrmMsgRetry, setCrmMsgRetry, getAlertPhone, getServicePhone } from "./store.js";
import { alertAdmin } from "./watchdog.js";

const ADMIN = process.env.ADMIN_PHONE || "972546641264"; // מקס (כמו ב-watchdog.js)
const STAFF_TEMPLATES = new Set(["hot_lead_alert", "system_alert"]);
const BACKOFF_MS = [10 * 60e3, 3600e3, 6 * 3600e3, 24 * 3600e3, 72 * 3600e3]; // אחרי החמישי מוותרים (נספר ב-dropped)
const NO_CARD_MS = 10 * 60e3; // טלפון בלי כרטיס: עשר דקות לא שואלים שוב (שיחה ארוכה = לא 3 קריאות על כל הודעה)
const PAUSE_MS = 2 * 60e3; // ה-CRM לא עונה / 5xx / 429 / אין הרשאה: לא קוראים שוב לפני כן
const MAX_OUTBOX = 2000;
const MAX_BODY = 4000;
const TYPE_LABEL = {
  image: "תמונה", video: "וידאו", document: "מסמך", sticker: "מדבקה", location: "מיקום", contacts: "איש קשר",
  reaction: "תגובה", audio: "הודעה קולית", unsupported: "הודעה מסוג שלא נתמך",
};

const digits = (p) => String(p ?? "").replace(/\D/g, "");
const tail9 = (p) => digits(p).slice(-9);

// הכתובת: CRM_WHATSAPP_URL, אחרת נגזרת מכתובת הקליטה (.../api/v1/leads/intake → .../api/v1/whatsapp)
export function crmMessagesUrl() {
  if (process.env.CRM_WHATSAPP_URL) return process.env.CRM_WHATSAPP_URL;
  const u = String(crmIntakeConfig().url || "");
  if (/\/leads\/intake\/?$/.test(u)) return u.replace(/\/leads\/intake\/?$/, "/whatsapp");
  try { return new URL("/api/v1/whatsapp", u).toString(); } catch { return ""; }
}

// הצורות שבהן מספר יכול לשבת בכרטיס: 05XXXXXXXX (רוב הכרטיסים), 5XXXXXXXX (בלי 0), 9725XXXXXXXX. מספר זר - כמו שהוא.
export function phoneForms(phone) {
  const d = digits(phone);
  if (!d) return [];
  let local = null;
  if (d.startsWith("972") && d.length >= 11 && d.length <= 12) local = "0" + d.slice(3);
  else if (d.startsWith("0") && d.length >= 9 && d.length <= 10) local = d;
  else if (d.length === 9 && d[0] !== "0") local = "0" + d; // נייד שנשמר בלי 0
  if (!local) return [d];
  return [...new Set([local, local.slice(1), "972" + local.slice(1)])];
}

export function isStaff(phone) {
  const t = tail9(phone);
  return !!t && [ADMIN, getAlertPhone(), getServicePhone()].some((s) => s && tail9(s) === t);
}

const genId = (dir, phone, body, at) =>
  `nova:${dir}:${createHash("sha256").update(`${digits(phone)}|${body}|${at}`).digest("hex").slice(0, 24)}`;

const stats = { queued: 0, ok: 0, dup: 0, unmatched: 0, retried: 0, dropped: 0, failed: 0, skippedStaff: 0, lastError: "", lastTs: 0 };
const noCard = new Map(); // 9 ספרות אחרונות → עד מתי לא לשאול שוב
const nudgedAt = new Map(); // 9 ספרות אחרונות → מתי נפתח כרטיס אצל נועה (מונע מרוץ: כרטיס נפתח בזמן שבדקנו)
let running = false;
let pausedUntil = 0;
let wakeTimer = null;

export function crmMessagesStatus() {
  const box = getCrmMsgRetry();
  return {
    configured: !!crmIntakeConfig().key, url: crmMessagesUrl(), waiting: box.length,
    due: box.filter((x) => (x.nextTs || 0) <= Date.now()).length, pausedUntil, ...stats,
  };
}

// תיבת היציאה בדיסק היא מקור האמת: הודעה נכתבת אליה לפני הניסיון הראשון ויוצאת ממנה רק כשנכנסה ל-CRM (או שוויתרנו)
function addToOutbox(item) {
  const box = getCrmMsgRetry();
  if (box.some((x) => x.id === item.id)) return; // כבר מחכה - לא מכפילים
  box.push(item);
  if (box.length > MAX_OUTBOX) {
    // מעל התקרה: קודם תבניות (תפוצות), אחר כך הישנות ביותר - שיחות אמיתיות נשארות
    let over = box.length - MAX_OUTBOX;
    for (let i = 0; i < box.length && over > 0; ) {
      if (box[i].kind === "template") { box.splice(i, 1); over--; stats.dropped++; } else i++;
    }
    if (over > 0) { box.splice(0, over); stats.dropped += over; }
  }
  setCrmMsgRetry(box);
}

function updateOutbox(id, fields) {
  const box = getCrmMsgRetry();
  const i = box.findIndex((x) => x.id === id);
  if (i < 0) return;
  if (fields === null) box.splice(i, 1);
  else box[i] = { ...box[i], ...fields };
  setCrmMsgRetry(box);
}

function enqueue(item) {
  try {
    if (!crmIntakeConfig().key) return; // לא מוגדר - לא צוברים כלום
    if (isStaff(item.phone)) { stats.skippedStaff++; return; }
    item.body = String(item.body ?? "").slice(0, MAX_BODY);
    addToOutbox({ ...item, tries: 0, nextTs: 0 });
    stats.queued++;
    kick();
  } catch (e) {
    console.error("[crm-msg] enqueue:", e.message); // אף פעם לא מפיל את השיחה עם הליד
  }
}

function kick(delay = 0) {
  if (delay > 0) {
    if (wakeTimer) return;
    wakeTimer = setTimeout(() => { wakeTimer = null; kick(); }, delay);
    wakeTimer.unref?.();
    return;
  }
  if (running) return;
  drain().catch((e) => { running = false; console.error("[crm-msg] drain:", e.message); });
}

// העובד: ההודעה הבאה שהגיע זמנה (לפי זמן ההודעה), אחת בכל פעם, עד שאין יותר או שה-CRM לא זמין
async function drain() {
  running = true;
  try {
    for (;;) {
      const now = Date.now();
      if (pausedUntil > now) { kick(pausedUntil - now + 50); return; }
      const box = getCrmMsgRetry();
      let it = null;
      for (const x of box) if ((x.nextTs || 0) <= now && (!it || (x.at || 0) < (it.at || 0))) it = x;
      if (!it) return;
      const startedAt = Date.now();
      let r;
      try { r = await deliver(it, startedAt); } catch (e) { r = { retry: true, error: e.message, transport: true }; }
      if (!r.retry) { updateOutbox(it.id, null); continue; }
      if (r.transport) pausedUntil = Date.now() + PAUSE_MS;
      const t = tail9(it.phone);
      if (r.unmatched && (nudgedAt.get(t) || 0) >= startedAt) {
        noCard.delete(t);
        updateOutbox(it.id, { nextTs: Date.now() + 3000 }); // הכרטיס נפתח בדיוק עכשיו - עוד רגע, בלי להעניש
        kick(3100);
        continue;
      }
      const tries = (it.tries || 0) + 1;
      if (tries > BACKOFF_MS.length) { stats.dropped++; updateOutbox(it.id, null); continue; }
      if (it.tries) stats.retried++;
      updateOutbox(it.id, { tries, nextTs: Date.now() + BACKOFF_MS[tries - 1], error: String(r.error || "").slice(0, 60) });
    }
  } finally {
    running = false;
  }
}

async function post(url, key, payload) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "x-api-key": key, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  });
  const j = await r.json().catch(() => ({}));
  return { ...j, status: r.status };
}

async function deliver(it, startedAt = Date.now()) {
  const { key } = crmIntakeConfig();
  const url = crmMessagesUrl();
  // המפתח/הכתובת נמחקו בזמן שהודעות מחכות: לא זורקים אותן - עוצרים ומנסים שוב (עד 4 ימים, כמו כל תקלה)
  if (!key || !url) { stats.lastError = "no CRM key/url"; return { retry: true, transport: true, error: stats.lastError }; }
  const t = tail9(it.phone);
  if ((noCard.get(t) || 0) > Date.now()) { stats.unmatched++; return { retry: true, unmatched: true, error: "no card" }; }
  for (const phone of phoneForms(it.phone)) {
    let r;
    try {
      r = await post(url, key, {
        external_message_id: it.id, phone, direction: it.direction, body: it.body,
        occurred_at: new Date(it.at).toISOString(), source: "noa",
      });
    } catch (e) {
      stats.lastError = String(e.message).slice(0, 120);
      return { retry: true, transport: true, error: stats.lastError };
    }
    if (r.status === 201 || r.status === 200) {
      if (r.status === 201) stats.ok++; else stats.dup++;
      stats.lastTs = Date.now();
      noCard.delete(t);
      return { ok: true };
    }
    if (r.status === 202 && r.matched === false) continue; // אין כרטיס בצורה הזו - הצורה הבאה
    stats.lastError = `status ${r.status}${r.message ? " " + String(r.message).slice(0, 80) : ""}`;
    if (r.status === 400) { stats.failed++; return { ok: false }; } // ניסיון חוזר לא יעזור
    if (r.status === 401 || r.status === 403) {
      // המפתח לא מורשה לכתוב הודעות (חסרה הרשאת whatsapp:write ללקוח nova-lp ב-CRM) - ההודעות מחכות, מקס מקבל התראה
      alertAdmin("crm_msg_auth", `⚠️ שיחות נועה לא נכנסות לכרטיסים ב-CRM: ה-CRM מסרב למפתח (${r.status}). ` +
        `צריך הרשאת whatsapp:write ללקוח nova-lp. ההודעות נשמרות ומנוסות שוב עד 4 ימים.`, 6).catch(() => {});
    }
    return { retry: true, transport: true, error: stats.lastError }; // 401/403, 429, 5xx: עוצרים 2 דקות
  }
  stats.unmatched++;
  // כרטיס שנפתח אצל נועה בזמן הבדיקה הזו - לא מסמנים "אין כרטיס" (אחרת ההודעות ששוחררו עכשיו היו נענשות)
  if ((nudgedAt.get(t) || 0) < startedAt) {
    noCard.set(t, Date.now() + NO_CARD_MS);
    noCardAt.set(t, Date.now());
    // NOACARD (08.12): ה-CRM אמר "אין כרטיס" - noa-card.js בודק אם השיחה רלוונטית ופותח ליד (לא עוצר את העובד)
    try { Promise.resolve(noCardHooks.onNoCard?.(it.phone)).catch((e) => console.error("[crm-msg] no-card hook:", e.message)); }
    catch (e) { console.error("[crm-msg] no-card hook:", e.message); }
  }
  return { retry: true, unmatched: true, error: "no card" };
}

// סבב: מנקה ניקיון קטן ומעיר את העובד (ההודעות שהגיע זמנן נשלחות לפי הסדר)
export async function crmMessagesRetryTick() {
  const now = Date.now();
  for (const [k, v] of noCard) if (v <= now) noCard.delete(k);
  for (const [k, v] of nudgedAt) if (now - v > 3600e3) nudgedAt.delete(k);
  for (const [k, v] of noCardAt) if (now - v > 3600e3) noCardAt.delete(k);
  if (!getCrmMsgRetry().some((x) => (x.nextTs || 0) <= now)) return 0;
  kick();
  return 1;
}

// NOACARD (08.12): onNoCard(phone) נקרא כשה-CRM ענה שאין כרטיס לטלפון בשום צורה (noa-card.js מחבר אותו)
export const noCardHooks = { onNoCard: null };

// NOACARD: ה-CRM עצמו ענה "אין כרטיס" לטלפון הזה בבדיקה אמיתית ב-90 השניות האחרונות (לא מהזיכרון של עשר הדקות:
// בינתיים יכול היה להיפתח כרטיס מטופס באתר)
const noCardAt = new Map();
export function crmMessagesHasNoCard(phone, maxAgeMs = 90e3) {
  const t = tail9(phone);
  return !!t && Date.now() - (noCardAt.get(t) || 0) <= maxAgeMs;
}

// NOACARD: לשאול את ה-CRM שוב עכשיו על הטלפון הזה (ההודעות שלו שמחכות נשלחות מיד). נמצא כרטיס → נכנסות אליו;
// אין כרטיס → onNoCard נקרא עם תשובה טרייה. מחזיר כמה הודעות מחכות.
export function crmMessagesRecheck(phone) {
  const t = tail9(phone);
  if (!t) return 0;
  noCard.delete(t);
  const box = getCrmMsgRetry();
  let n = 0;
  for (const x of box) if (tail9(x.phone) === t) { x.nextTs = 0; n++; }
  if (n) { setCrmMsgRetry(box); kick(); }
  return n;
}

// כרטיס נפתח/עודכן אצל נועה (קליטה / ליד חם): ההודעות שחיכו לטלפון הזה נכנסות עכשיו
export function crmMessagesNudge(phone) {
  const t = tail9(phone);
  if (!t) return;
  noCard.delete(t);
  nudgedAt.set(t, Date.now());
  const box = getCrmMsgRetry();
  let n = 0;
  for (const x of box) if (tail9(x.phone) === t) { x.nextTs = 0; n++; }
  if (n) { setCrmMsgRetry(box); kick(3000); }
}
intakeHooks.ok = crmMessagesNudge;

export function inboundText(msg) {
  if (msg.type === "interactive") return `[בחירה מתפריט] ${msg.text || ""}`.trim();
  if (msg.type === "text") return msg.text || "";
  if (msg.type === "reaction") return `[תגובה ${msg.emoji || ""}]`.replace(" ]", "]");
  const label = `[${TYPE_LABEL[msg.type] || msg.type || "הודעה"}]`;
  return msg.caption ? `${label} ${msg.caption}` : label;
}

// הודעה שהליד כתב (msg מ-parseIncoming). text מחליף את הגוף (הודעה קולית אחרי תמלול). ניסיון-חוזר של נועה (_retry) כבר נרשם.
export function crmLogInbound(msg, text) {
  try {
    if (!msg || msg._retry || !msg.from) return;
    const body = text ?? inboundText(msg);
    const at = msg.ts || Date.now();
    enqueue({ id: msg.id || genId("in", msg.from, body, at), phone: msg.from, direction: "inbound", body, at, kind: "in" });
  } catch (e) {
    console.error("[crm-msg] inbound:", e.message);
  }
}

// מאזין לכל שליחה מוצלחת מהמספר (whatsapp.js onSent): תשובות נועה, תזכורות, תבניות, תשובות מהדאשבורד
export function crmLogSent({ to, kind, text, template, params, id, by } = {}) {
  try {
    if (!to) return;
    if (kind === "template" && STAFF_TEMPLATES.has(template)) return;
    const body = kind === "template"
      ? `[תבנית ${template}${params?.length ? ": " + params.join(" | ") : ""}]`
      : `${by === "staff" ? "[מזכירות] " : ""}${text || ""}`;
    const at = Date.now();
    enqueue({ id: id || genId("out", to, body, at), phone: to, direction: "outbound", body, at, kind: kind === "template" ? "template" : "out" });
  } catch (e) {
    console.error("[crm-msg] sent:", e.message);
  }
}

const timer = setInterval(() => crmMessagesRetryTick().catch((e) => console.error("[crm-msg] tick:", e.message)), 60e3);
timer.unref?.();
// אחרי עלייה (פריסה = ריסטארט): מה שנשאר בתיבת היציאה ממשיך מאיפה שעצרנו
setTimeout(() => crmMessagesRetryTick().catch(() => {}), 30e3).unref?.();

// לבדיקות בלבד
export const _test = { noCardAt,
  noCard, nudgedAt, stats, isStaff,
  busy: () => running,
  idle: () => !running && !wakeTimer,
  resetPause: () => { pausedUntil = 0; if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; } },
};
