// ===== NOACARD: מי שכותב לנועה ורלוונטי - נכנס ל-CRM =====
// NOACARD (max-claude, מקס 08.12.2026: "ולהכניס מי שרלוונטי למערכת"; נועה עונה בלבד - כלל צוות 08.12).
// מספר שכתב לנועה ואין לו כרטיס ב-CRM: אם לפי הקריאה של נועה עצמה השיחה היא פנייה אמיתית (שאלה על הלימודים, עניין
// בהרשמה/מחיר/מועד, בקשה לדבר עם נציג/ה) - נפתח ליד רגיל דרך POST /api/v1/leads/intake (crmNoaLead) והשיחה נכנסת אליו.
// לא רלוונטי (שיחת חולין/"תודה"/מספר שגוי, בקשת הסרה, תלמיד/ה קיים/ת, איש צוות) - לא נפתח כרטיס.
// כרטיס קיים לא נוגעים בו: נפתח ליד רק אחרי שה-CRM עצמו ענה "אין כרטיס" לטלפון בכל צורה שלו (05 / 5 / 972).
// פעם אחת לכל מספר. הסיבה נכתבת בכרטיס (שם הטופס + הטקסט החופשי) ובלוג. מספרי טלפון לא נכתבים ללוג.
// NOA_CARD_MODE: on (ברירת מחדל) | dry (רק סופר מה היה נפתח) | off.
import { crmNoaLead } from "./crm-intake.js";
import { noCardHooks, crmMessagesHasNoCard, crmMessagesRecheck, isStaff } from "./crm-messages.js";
import { peekLead, updateLead } from "./store.js";

const MODES = new Set(["on", "dry", "off"]);
const mode = () => (MODES.has(process.env.NOA_CARD_MODE) ? process.env.NOA_CARD_MODE : "on");

// הכוונה (intent) שנועה מחזירה על כל הודעה (claude.js RESPOND_TOOL) → סיבה בעברית. smalltalk / unsubscribe = לא רלוונטי.
const REASONS = {
  question: "שאל/ה על הלימודים",
  buying_signal: "מתעניין/ת בהרשמה, מחיר או מועד",
  request_human: "ביקש/ה לדבר עם נציג/ה",
};

const stats = { relevant: 0, notRelevant: 0, opened: 0, wouldOpen: 0, failed: 0, lastAction: "", lastReason: "", lastError: "", lastTs: 0 };
const inflight = new Set();
const tail9 = (p) => String(p ?? "").replace(/\D/g, "").slice(-9);

/** הסיבה שהשיחה רלוונטית, או "" אם לא. ctx: { student, unsubscribed, staff } */
export function relevantReason(decision, ctx = {}) {
  if (!decision || decision._silent || ctx.student || ctx.unsubscribed || ctx.staff) return "";
  return REASONS[decision.intent] || "";
}

/**
 * אחרי שנועה ענתה (server.js processWhatsApp): מסמן את הליד כרלוונטי (פעם ראשונה נשמרת) ומנסה לפתוח כרטיס.
 * skipOpen: הקליטה של ההודעה הזו כבר פותחת כרטיס בעצמה (ליד חם / כפתור קמפיין) - רק מסמנים.
 */
export function noaCardAfterReply(phone, decision, ctx = {}, text = "", { skipOpen = false } = {}) {
  try {
    const reason = relevantReason(decision, { ...ctx, staff: ctx.staff ?? isStaff(phone) });
    if (!reason) { stats.notRelevant++; return ""; }
    stats.relevant++;
    const l = peekLead(phone);
    if (l && !l.noaRelevant) updateLead(phone, { noaRelevant: { ts: Date.now(), reason, text: String(text || "").slice(0, 300) } });
    if (!skipOpen) noaCardMaybeOpen(phone).catch((e) => console.error("[noa-card]", e.message));
    return reason;
  } catch (e) {
    console.error("[noa-card] mark:", e.message);
    return "";
  }
}

/** פותח ליד ב-CRM אם: מסומן רלוונטי, עוד לא נפתח, לא תלמיד/ה / הסרה / צוות, וה-CRM עצמו ענה שאין לו כרטיס. */
export async function noaCardMaybeOpen(phone) {
  const m = mode();
  if (m === "off") return { skipped: "off" };
  const l = peekLead(phone);
  if (!l?.noaRelevant || l.crmCardTs) return { skipped: "not relevant / done" };
  if (l.status === "student" || l.status === "unsubscribed" || isStaff(phone)) return { skipped: "student / unsubscribed / staff" };
  // רק על תשובה טרייה של ה-CRM "אין כרטיס" (90 שניות). אין כזו → שואלים אותו שוב עכשיו; התשובה מחזירה לכאן (onNoCard)
  if (!crmMessagesHasNoCard(phone)) {
    const waiting = crmMessagesRecheck(phone);
    return { skipped: waiting ? "asking the CRM again" : "no waiting message to ask with" };
  }
  const t = tail9(phone);
  if (inflight.has(t)) return { skipped: "in flight" };
  inflight.add(t);
  try {
    const reason = l.noaRelevant.reason || "פנייה רלוונטית";
    if (m === "dry") {
      if (!l.crmCardDryTs) { stats.wouldOpen++; updateLead(phone, { crmCardDryTs: Date.now() }); }
      console.log(`🗂️ NOACARD (dry): היה נפתח ליד - ${reason}`);
      return { dry: true, reason };
    }
    const freeText = [
      `פנה/תה לנועה בוואטסאפ - ${reason}.`,
      l.noaRelevant.text ? `כתב/ה: "${l.noaRelevant.text}"` : null,
      l.summary ? `סיכום נועה: ${String(l.summary).slice(0, 600)}` : null,
    ].filter(Boolean).join("\n");
    const r = await crmNoaLead({ name: l.name, phone, reason, freeText });
    stats.lastTs = Date.now(); stats.lastReason = reason;
    if (r?.ok) {
      stats.opened++; stats.lastAction = r.action || "";
      updateLead(phone, { crmCardTs: Date.now(), crmCardAction: r.action || "" });
      console.log(`🗂️ NOACARD: נפתח ליד ב-CRM (${r.action}) - ${reason}`);
    } else if (!r?.skipped) {
      stats.failed++; stats.lastError = String(r?.error || "?").slice(0, 120);
      console.log(`🗂️ NOACARD: פתיחת ליד נכשלה - ${stats.lastError} (ננסה שוב בתשובה הבאה של ה-CRM)`);
    }
    return r;
  } finally {
    inflight.delete(t);
  }
}

export function noaCardStatus() {
  return { mode: mode(), ...stats };
}

// ה-CRM ענה "אין כרטיס" על הודעה של הטלפון הזה → אם השיחה כבר סומנה רלוונטית, פותחים עכשיו
noCardHooks.onNoCard = (phone) => noaCardMaybeOpen(phone);

export const _test = { inflight, stats };
