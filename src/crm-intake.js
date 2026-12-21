// ===== הקליטה הישירה ל-CRM החדש (פורטל) =====
// NOVAINTAKE (max-claude, מקס 05.12.2026: "אבל כן תחבר"): כל ליד שנועה רושמת (טופס בדף נחיתה /lp/lead, לחיצה על כפתור
// קמפיין, תשובה כתובה לתפוצה) נכנס קודם ל-CRM החדש (POST /api/v1/leads/intake), אחר כך ל-Fireberry כמו קודם (במקביל,
// Fireberry נשאר), ואז ה-CRM מקבל את מזהה הכרטיס ב-Fireberry (/intake/link).
// תקלה ב-CRM אף פעם לא עוצרת את המסלול ל-Fireberry. אין מפתח → מדלגים בשקט (הגשר בפורטל ממשיך לתפוס).
// המפתח: POST /admin/token {crmIntake:{key, url?}} (נשמר בדיסק, כמו שאר הטוקנים) או CRM_INTAKE_KEY בסביבה. לא מודפס אף פעם.
import { createHash } from "node:crypto";
import { getRuntimeCrmIntake } from "./store.js";
import { registerCampaignLead, waToIsraeli } from "./fireberry.js";

const DEFAULT_URL = "https://portal.cmtm.co.il/api/v1/leads/intake";
// קודי מקור כמו ב-CRM (SOURCE_LABELS): 1 פייסבוק, 8 גוגל, 10 וואטסאפ, 16 אינסטגרם
const UTM_SOURCE_CODE = [[/^(fb|facebook|meta)/i, 1], [/^(ig|instagram)/i, 16], [/^google/i, 8], [/^(wa|whatsapp)/i, 10]];

export function crmIntakeConfig() {
  const r = getRuntimeCrmIntake();
  return { url: r?.url || process.env.CRM_INTAKE_URL || DEFAULT_URL, key: r?.key || process.env.CRM_INTAKE_KEY || "" };
}

const stats = { sent: 0, ok: 0, failed: 0, linked: 0, lastAction: "", lastError: "", lastTs: 0 };
// NOA2CRM (07.12.2026): אחרי קליטה מוצלחת (נפתח/עודכן כרטיס) crm-messages.js מכניס מיד את השיחה שחיכתה לכרטיס
export const intakeHooks = { ok: null };
const intakeOk = (phone) => { try { intakeHooks.ok?.(phone); } catch (e) { console.error("[crm-intake] hook:", e.message); } };
export function crmIntakeStatus() {
  const c = crmIntakeConfig();
  return { configured: !!c.key, url: c.url, keyPrefix: c.key ? c.key.slice(0, 8) : "", ...stats };
}

async function post(path, body, tries = 2) {
  const { url, key } = crmIntakeConfig();
  if (!key) return { skipped: true };
  let last = null;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url + path, {
        method: "POST",
        headers: { "x-api-key": key, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      const j = await r.json().catch(() => ({}));
      last = { status: r.status, ...j };
      if (r.status < 500 && r.status !== 429) return last; // 2xx או שגיאה קבועה (401/400/404) - ניסיון חוזר לא יעזור
    } catch (e) {
      last = { error: e.message };
    }
    if (i + 1 < tries) await new Promise((s) => setTimeout(s, 1000));
  }
  return last;
}

// utm מהדף: "utm_source=fb&utm_campaign=x" (או ?...) → אובייקט
function parseUtm(s) {
  const out = {};
  try {
    const q = String(s || "").replace(/^[^?]*\?/, "");
    if (!q.includes("=")) return out;
    for (const [k, v] of new URLSearchParams(q)) if (/^utm_/.test(k) && v) out[k] = v.slice(0, 160);
  } catch { /* לא קריטי */ }
  return out;
}

/**
 * ליד אחד: CRM קודם, אחר כך Fireberry (registerCampaignLead, בדיוק כמו קודם), ואז קישור. מחזיר את התוצאה של Fireberry.
 * via: "landing" | "button" | "reply"
 */
// RF0512 (05.12): המפתח נשמר ביומן של ה-CRM - בלי מספר הטלפון עצמו, רק טביעה שלו
const intakeKey = (via, phone, ts) => `nova:${via}:${createHash("sha256").update(String(phone)).digest("hex").slice(0, 16)}:${ts}`;

export async function registerLeadEverywhere({ name, phone, sourceValue, ownerId, via, campaign, form, freeText, utm, landingPage, hot, hotReason, promo, crmOnly }) {
  const ts = Date.now();
  const intake_key = intakeKey(via, phone, ts);
  const u = parseUtm(utm);
  // מקור: לפי utm_source של הדף; בלי utm - לחיצה/תשובה בוואטסאפ ודף מבצע שנשלח בתפוצת וואטסאפ (בלאק פריידי) = וואטסאפ
  const fromUtm = (UTM_SOURCE_CODE.find(([re]) => re.test(u.utm_source || "")) || [])[1];
  const code = fromUtm ?? (via !== "landing" || /blackfriday|בלאק/i.test(`${sourceValue} ${campaign}`) ? 10 : null);
  let crm = null;
  if (crmIntakeConfig().key) {
    stats.sent++;
    crm = await post("", {
      intake_key,
      phone: waToIsraeli(phone),
      full_name: name || null,
      source_code: code,
      utm_campaign: u.utm_campaign || sourceValue || campaign || null,
      utm_medium: u.utm_medium || null,
      utm_content: u.utm_content || null,
      landing_page: landingPage || null,
      free_text: freeText || null,
      inquired_at: new Date(ts).toISOString(),
      flow_id: "nova",
      flow_name: via === "landing" ? "נובה - טופס דף נחיתה" : via === "button" ? "נובה - כפתור קמפיין בוואטסאפ" : "נובה - תשובה לתפוצה בוואטסאפ",
      form_name: form || campaign || null,
      // R122 BOTHOT: "רוצה להירשם" בכפתור קמפיין = ליד חם, מסומן בתור של סמדר
      ...(hot ? { hot: true, hot_reason: (hotReason || "ליד חם").slice(0, 300) } : {}),
      ...(promo ? { promo } : {}),   // PROMOTAB: הלשונית של המבצע בחלוקה של סמדר
    }).catch((e) => ({ error: e.message }));
    // RF0512 (05.12): רק ליד שה-CRM באמת רשם נחשב הצלחה. "accepted:false" (הקליטה כבויה ב-CRM) = הליד לא נכנס = כישלון
    const good = crm && crm.status < 300 && crm.accepted !== false && !!crm.action;
    if (good) { stats.ok++; stats.lastAction = crm.action; intakeOk(phone); }
    else {
      stats.failed++;
      stats.lastError = String(crm?.accepted === false ? `accepted:false ${crm.reason || ""}`.trim() : crm?.error || crm?.message || `status ${crm?.status}`).slice(0, 120);
    }
    stats.lastTs = ts;
    console.log(`🧾 CRM קליטה (${via}): ${good ? crm.action : "נכשל - " + stats.lastError}`);
  }
  if (crmOnly) return { ok: !!crm && !crm.error, crmOnly: true };   // PROMOTAB: תלמידים פעילים - בלי שינוי ב-Fireberry
  const r = await registerCampaignLead({ name, phone, sourceValue, ownerId });
  if (r?.accountId && crm && !crm.skipped && crm.accepted !== false) {
    const link = () => post("/link", { intake_key, fireberry_account_id: r.accountId })
      .then((l) => { if (l?.account) stats.linked++; else console.log(`🧾 CRM קישור: ${l?.status || l?.error || "?"}`); })
      .catch(() => {});
    if (crm.id) link();
    // RF0512 (05.12): אין תשובה (פג זמן / 5xx) - ייתכן שה-CRM בכל זאת רשם. מנסים לקשר אחרי 20 שניות; אם לא נרשם, ה-CRM עונה 404 ולא נוצר כלום
    else if (crm.error || crm.status >= 500 || crm.status === 429) setTimeout(link, 20_000);
  }
  return r;
}

/**
 * R122 BOTHOT (מקס 06.12.2026 "כן התראות וואטספ"): ליד שנהיה חם אצל נועה (ביקש/ה אדם, ציון חום גבוה, מתלונן/ת שלא חזרו)
 * נכנס ישר ל-CRM החדש עם hot:true. ב-CRM: הכרטיס מסומן "🔥 ליד חם מהבוט" בתור של סמדר (72 שעות) והסיבה נרשמת ביומן הכרטיס.
 * מספר חדש = ליד חדש בתור; ליד שיושב אצל נציג/ה = חוזר לתור (כמו פנייה חוזרת, כלל D1); תלמיד/ה = לא מסומן/ת.
 * Fireberry נשאר כמו שהוא (markHotLead / touchReturningLead במסלול הרגיל). אין מפתח → מדלגים בשקט.
 */
export async function crmHotLead({ name, phone, reason, freeText }) {
  if (!crmIntakeConfig().key) return { skipped: true };
  const ts = Date.now();
  stats.sent++;
  const r = await post("", {
    intake_key: intakeKey("hot", phone, ts),
    phone: waToIsraeli(phone),
    full_name: name || null,
    source_code: 10,
    hot: true,
    hot_reason: String(reason || "ליד חם").slice(0, 300),
    free_text: freeText ? String(freeText).slice(0, 2000) : null,
    inquired_at: new Date(ts).toISOString(),
    flow_id: "nova",
    flow_name: "נובה - ליד חם בוואטסאפ",
    form_name: "ליד חם מהבוט",
  }).catch((e) => ({ error: e.message }));
  const ok = !!(r && r.status < 300 && r.accepted !== false && r.action);
  if (ok) { stats.ok++; stats.lastAction = `hot:${r.action}`; intakeOk(phone); }
  else {
    stats.failed++;
    stats.lastError = String(r?.accepted === false ? `accepted:false ${r.reason || ""}`.trim() : r?.error || r?.message || `status ${r?.status}`).slice(0, 120);
  }
  stats.lastTs = ts;
  console.log(`🔥 CRM ליד חם: ${ok ? r.action : "נכשל - " + stats.lastError}`);
  return { ok, action: r?.action || null };
}

/**
 * NOACARD (מקס 08.12.2026 "ולהכניס מי שרלוונטי למערכת"): מספר בלי כרטיס שכתב לנועה ושהשיחה שלו רלוונטית (noa-card.js)
 * נכנס כליד רגיל דרך אותה קליטה (בלי hot). נקרא רק אחרי שה-CRM עצמו ענה "אין כרטיס" לטלפון הזה בכל צורה שלו.
 */
export async function crmNoaLead({ name, phone, reason, freeText }) {
  if (!crmIntakeConfig().key) return { skipped: true };
  const ts = Date.now();
  stats.sent++;
  const r = await post("", {
    intake_key: intakeKey("chat", phone, ts),
    phone: waToIsraeli(phone),
    full_name: name || null,
    source_code: 10,
    free_text: freeText ? String(freeText).slice(0, 2000) : null,
    inquired_at: new Date(ts).toISOString(),
    flow_id: "nova",
    flow_name: "נובה - פנייה בוואטסאפ",
    form_name: `שיחה עם נועה: ${String(reason || "פנייה רלוונטית").slice(0, 80)}`,
  }).catch((e) => ({ error: e.message }));
  const ok = !!(r && r.status < 300 && r.accepted !== false && r.action);
  if (ok) { stats.ok++; stats.lastAction = `chat:${r.action}`; intakeOk(phone); }
  else {
    stats.failed++;
    stats.lastError = String(r?.accepted === false ? `accepted:false ${r.reason || ""}`.trim() : r?.error || r?.message || `status ${r?.status}`).slice(0, 120);
  }
  stats.lastTs = ts;
  return { ok, action: r?.action || null, error: ok ? null : stats.lastError };
}

// בדיקת חיבור בלי ליד: קישור למפתח שלא קיים → 404 {found:false} מוכיח שהמפתח וההרשאה עובדים, בלי ליצור כלום
export async function crmIntakeSelfTest() {
  if (!crmIntakeConfig().key) return { configured: false };
  const r = await post("/link", { intake_key: `nova:selftest:${Date.now()}`, fireberry_account_id: "00000000-0000-4000-8000-000000000000" }, 1);
  return { configured: true, status: r?.status, found: r?.found, error: r?.error || (r?.status >= 400 && r?.status !== 404 ? r?.message : undefined) };
}
