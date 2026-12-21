// שרת webhook. מסלולים:
//   GET  /health         — בדיקת חיים
//   GET  /whatsapp       — אימות webhook מול Meta
//   POST /whatsapp       — הודעות נכנסות מ-Meta (הבוט עונה ושולח דרך Meta)
//   POST /webhook        — נקודת קצה גנרית (Make/Wizup/בדיקות) — מחזירה reply ב-JSON
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "./config.js";
import { handleMessage } from "./brain.js";
import { summarizeLead, activeModel, activeAnthropicKey, activeLlmProxy, estimateCost, PRICES } from "./claude.js";
import { updateLead as fireberryUpdate, findAccountByPhone, upsertBotSummary, touchReturningLead, isOptedOutByPhone, markOptedOut, markOptedOutByPhone, createAccount, confirmTrialAttendance, markHotLead, registerCampaignLead, logConversation, fireberryErrors, waToIsraeli, studentStatus, STUDENT_STATUS_NAMES, studentSetSize, getStudentInfo } from "./fireberry.js";
import { verifyWebhook, parseIncoming, parseStatuses, sendText, sendTemplate, activeToken, sendTypingIndicator, downloadMedia, transcribeAudio, getNumberQuality, onSent } from "./whatsapp.js";
import {
  getLastAlert,
  setLastAlert,
  pushAssistantTurn,
  alreadyProcessed,
  getHistory,
  pushTurn,
  getLead,
  updateLead,
  enrollLead,
  allLeads,
  setRuntimeToken,
  setFireberryToken,
  setGroqToken,
  isPaused,
  setPaused,
  deleteLead,
  logFailure,
  getFailures,
  clearFailures,
  saveReport,
  latestReport,
  getAlertPhone,
  setAlertPhone,
  getServicePhone,
  setServicePhone,
  logSend,
  getSends,
  setAutomationOverride,
  addPending,
  getPending,
  setPending,
  exportState,
  importState,
  setRuntimeModel,
  getUsage,
  setRuntimeAnthropicKey,
  setRuntimeLlmProxy,
  setRuntimeCrmIntake,
  getCampaign,
  setCampaign,
  getSalesFreeze,
  bumpDelivery,
  getDelivery,
  setSalesFreeze,
  salesFreezeActive,
  heldByFreezeLeads,
  getCampaignFor,
  setCampaignFor,
  listCampaigns,
  getBroadcastJob,
  setBroadcastJob,
} from "./store.js";
import { startSequence, startDripScheduler } from "./drip.js";
import { matchAutomation, automationStatus, staysUnsubscribed } from "./automation-skip.js";
import { alertAdmin, runWatchdog } from "./watchdog.js";
import { handleCrmEvent } from "./crm-events.js";
import { registerLeadEverywhere, crmIntakeStatus, crmIntakeSelfTest, crmHotLead } from "./crm-intake.js";
import { crmLogInbound, crmLogSent, crmMessagesStatus } from "./crm-messages.js";
import { noaCardAfterReply, noaCardStatus } from "./noa-card.js";

// NOA2CRM (מקס 07.12.2026): כל הודעה שיוצאת מהמספר לליד נרשמת בכרטיס שלו ב-CRM (crm-messages.js מסנן מספרי צוות)
onSent(crmLogSent);

// המרת טלפון לפורמט וואטסאפ בינלאומי: 0546641264 → 972546641264
// מנהל לקוח "תרפיית מימדים" ב-Fireberry — לשם עוברים לידים שחוזרים ממבצעים (ממתינים לחלוקה)
const TM_OWNER_ID = "e275bd1b-f75b-4177-916c-cbc5299dc59f";
const lpIpHits = new Map(); // ip -> [ts] (הגבלת קצב לטופס דף הנחיתה)
const normalizePhone = (p) => {
  let d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("972")) return d;
  if (d.startsWith("0")) return "972" + d.slice(1);
  if (d.length === 9) return "972" + d; // חסר 0 מוביל
  return d;
};

function send(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(typeof obj === "string" ? obj : JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => resolve(d));
    req.on("error", reject);
  });
}
function statusFromScore(score) {
  return score >= 70 ? "hot" : "active_chat";
}

// תור עיבוד פר-ליד: הודעות מאותו מספר מטופלות ברצף (מונע כרטיסים כפולים ומרוצים)
const inflight = new Map();
function enqueueByPhone(phone, fn) {
  const prev = inflight.get(phone) || Promise.resolve();
  const next = prev.then(fn).catch((e) => console.error("[queue]", e.message));
  inflight.set(phone, next);
  next.finally(() => { if (inflight.get(phone) === next) inflight.delete(phone); });
  return next;
}

// התבנית האחרונה שנשלחה לליד בתפוצה (סימון "[נשלחה תבנית <name> — ...]") → הקמפיין שמוגדר לה
function campaignForLead(history) {
  for (let i = (history || []).length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "assistant") continue;
    const hit = /^\[נשלחה תבנית (?:שירות )?([a-z0-9_]+)/.exec(m.content || "");
    if (hit) return getCampaignFor(hit[1]);
  }
  return null;
}

// PROMOTAB (מקס 21.12.2026 "כל מי שחוזר בהודעה תכניס אותו בלוח חלוקה בנפרד לסמדר"): קמפיין עם promo =
// כל תשובה (כפתור, טקסט חופשי, תשובה שאוטומציה ענתה עליה), חוץ מבקשת הסרה, נרשמת ב-CRM פעם אחת עם קוד המבצע ומה שנכתב.
// crmOnly = בלי לגעת בכרטיס ב-Fireberry (תלמידים פעילים: הסטטוס ומנהל הלקוח נשארים).
function registerPromoReply(msg, lead, campaign) {
  if (!campaign?.promo || lead?.campaignName === campaign.name) return false;
  updateLead(msg.from, { campaignTs: Date.now(), campaignName: campaign.name || "", campaignVia: "reply" });
  console.log(`🎯 ${msg.name || msg.from} חזר/ה להודעת ${campaign.name}`);
  registerLeadEverywhere({ name: msg.name || lead?.name, phone: msg.from, sourceValue: campaign.sourceValue || campaign.name, ownerId: campaign.ownerId || "",
    via: "reply", campaign: campaign.name || "", freeText: `כתב/ה בוואטסאפ: "${(msg.text || "").slice(0, 200)}" (${campaign.name})`, promo: campaign.promo, crmOnly: !!campaign.crmOnly })
    .then((r) => { if (r?.accountId) updateLead(msg.from, { fireberryId: r.accountId }); })
    .catch((e) => console.error("[promo-reply]", e.message));
  return true;
}

// מעבד הודעת וואטסאפ אחת מ-Meta: מריץ את הבוט, שולח תשובה, מעדכן מצב
async function processWhatsApp(msg) {
  if (alreadyProcessed(msg.id)) return;
  // NOA2CRM (מקס 07.12.2026): כל הודעה שהליד כותב נכנסת לכרטיס ב-CRM - גם כשנועה מושהית/שותקת (הודעה קולית: אחרי התמלול)
  const voice = msg.type === "audio" && msg.audioId;
  if (!voice || isPaused()) crmLogInbound(msg);
  if (isPaused()) {
    console.log(`⏸️ הבוט מושהה — מתעלם מהודעה מ-${msg.name || msg.from}`);
    return;
  }
  // הודעה קולית: מורידים ומתמללים, וממשיכים כאילו נכתבה בטקסט
  if (msg.type === "audio" && msg.audioId) {
    sendTypingIndicator(msg.id);
    const media = await downloadMedia(msg.audioId);
    const transcript = media ? await transcribeAudio(media.buffer, media.mime) : null;
    crmLogInbound(msg, transcript ? `🎤 ${transcript}` : "[הודעה קולית]");
    if (transcript) {
      msg.text = transcript;
      msg.type = "text";
      console.log(`🎤 תומלל (${msg.from}): ${transcript}`);
    } else {
      await sendText(msg.from, "שמעתי שהשארת הודעה קולית 🙂 כרגע נוח לי יותר עם טקסט, אפשר לכתוב לי כאן? ואם נוח לך יותר לדבר, אשמח לתאם שיחה עם יועצת.");
      return;
    }
  }
  // בחירה מתפריט וואטסאפ של WizUp (list_reply/button_reply) — התפריט עונה, נועה שותקת
  if (msg.type === "interactive") {
    const lead0 = getLead(msg.from, msg.name);
    pushTurn(msg.from, msg.text || "[בחירה מתפריט]", "[בחירה מתפריט WizUp — נועה שתקה]");
    // lastIntent=automation: שלא תישלח "תזכורת עדינה" למי שבאמצע תפריט של WizUp (קרה 6 פעמים)
    updateLead(msg.from, { lastInboundTs: Date.now(), lastIntent: "automation", status: lead0.status === "in_sequence" ? "active_chat" : lead0.status });
    console.log(`📋 ${msg.name || msg.from}: בחירה מתפריט "${msg.text}" — אין מענה מנועה`);
    return;
  }
  if (msg.type !== "text" || !msg.text) {
    await sendText(msg.from, "היי 🙂 כרגע אני יודעת לקרוא הודעות טקסט, כתבו לי ואשמח לעזור בכל שאלה על הלימודים!");
    return;
  }
  console.log(`📩 ${msg.name || msg.from} (${msg.from}): ${msg.text}`);
  sendTypingIndicator(msg.id); // "מקליד..." בזמן שנועה חושבת
  const lead = getLead(msg.from, msg.name);
  const history = getHistory(msg.from); // ההיסטוריה לפני התור הנוכחי
  const studentCode = studentStatus(msg.from); // תלמיד/ה קיים/ת? → מצב שירות
  // המזכירות/נציג ענו מהדאשבורד לאחרונה — השיחה אצל אדם, נועה לא מתערבת (רק מתריעה)
  if (lead.humanUntil && lead.humanUntil > Date.now()) {
    registerPromoReply(msg, lead, campaignForLead(history));
    pushTurn(msg.from, msg.text, "[בטיפול אנושי — נועה לא ענתה]");
    updateLead(msg.from, { lastInboundTs: Date.now() });
    const key = `human_${msg.from}`;
    if (Date.now() - getLastAlert(key) > 3600000) {
      const to = (studentCode ? getServicePhone() : getAlertPhone()) || "972546641264";
      sendTemplate(to, "hot_lead_alert", [`💬 ${msg.name || lead.name || "ליד"} ענה/תה`, waToIsraeli(msg.from), `בשיחה שבטיפולך: "${(msg.text || "").slice(0, 80)}"`])
        .then((r) => { if (r.ok || r.dryRun) setLastAlert(key); }).catch(() => {});
    }
    console.log(`🙋 ${msg.from} בטיפול אנושי — הודעה נרשמה, אין מענה אוטומטי`);
    return;
  }
  // אוטומציה של n8n עונה על ההודעה הזו (אישור לימודים, הסרה, "מעוניין"...) — נועה שותקת
  // כדי שהלקוח לא יקבל שתי תשובות. המצב הפנימי עדיין מתעדכן (הסרה עוצרת את החימום לתמיד).
  const auto = matchAutomation(msg.text, history);
  if (auto) {
    pushTurn(msg.from, msg.text, `[ענתה אוטומציית "${auto.label}" — נועה שתקה]`);
    const isUnsub = auto.group === "unsubscribe";
    if (!isUnsub) registerPromoReply(msg, lead, campaignForLead(history));
    updateLead(msg.from, {
      lastInboundTs: Date.now(),
      lastIntent: isUnsub ? "unsubscribe" : "automation", // לא "question" → בלי תזכורת עדינה
      status: isUnsub ? "unsubscribed" : lead.status === "in_sequence" ? "active_chat" : lead.status,
    });
    console.log(`🤖 ${msg.name || msg.from}: "${msg.text}" → אוטומציית ${auto.label} (${auto.phrase}) — אין מענה מנועה`);
    if (isUnsub) {
      // גיבוי לאוטומציה: מסמנים "הוסר מרשימת דיוור" גם מכאן (כתיבה כפולה של אותו ערך לא מזיקה)
      (async () => {
        // ליד: מסמנים את כל הכרטיסים של הטלפון (כולל כפולים). תלמיד/מספר זר/לא נמצא: כרטיס אחד, כמו קודם.
        const res = studentCode ? { found: 0 } : await markOptedOutByPhone(msg.from);
        if (!res.found) {
          const accId = lead.fireberryId || (await findAccountByPhone(msg.from));
          if (accId) await markOptedOut(accId);
        }
      })().catch((e) => console.error("[fireberry] optout:", e.message));
    }
    return;
  }
  let decision;
  // הקמפיין של הליד = לפי התבנית האחרונה שנשלחה אליו בתפוצה; אם אין כזה, הקמפיין הכללי הפעיל
  const campaign = campaignForLead(history) || getCampaign();
  try {
    // למודל נשלחות רק 16 ההודעות האחרונות; ההיסטוריה המלאה נשמרת לתצוגה
    const studentInfo = studentCode ? await getStudentInfo(msg.from).catch(() => "") : "";
    decision = await handleMessage(lead, history.slice(-16), msg.text, undefined, {
      ...(studentCode ? { student: STUDENT_STATUS_NAMES[studentCode] || "תלמיד/ה", studentInfo } : {}),
      ...(campaign ? { campaign } : {}),
    });
  } catch (err) {
    // גם אחרי ניסיונות חוזרים נכשל — ההודעה נכנסת לתור ניסיון-חוזר אוטומטי (retryPending כל 10 דק')
    console.error(`❌ עיבוד נכשל ל-${msg.from}:`, err.message);
    logFailure({ phone: msg.from, name: msg.name, text: msg.text, error: err.message });
    const alreadyWaiting = getPending().some((p) => p.phone === msg.from);
    // ניסיון חוזר שנכשל נשאר בתור כמו שהוא (retryPending מעלה tries) — לא מוסיפים אותו שוב.
    // הודעה חדשה נכנסת לתור פעם אחת בלבד (אותו טלפון + אותו טקסט = משיבון אוטומטי שחוזר).
    const duplicate = getPending().some((p) => p.phone === msg.from && p.text === msg.text);
    if (!msg._retry && !duplicate) addPending({ phone: msg.from, name: msg.name, text: msg.text, error: err.message.slice(0, 120) });
    // קרדיט Anthropic נגמר — מתריעים למקס מיד (הוואטסאפ עדיין עובד בתרחיש הזה)
    if (/credit balance is too low/i.test(err.message || "")) {
      alertAdmin("anthropic_credit",
        "🔴 הקרדיט של Anthropic נגמר — נועה לא עונה ללידים!\nטעינה: console.anthropic.com → Plans & Billing (ושווה להפעיל שם Auto-reload).\nההודעות נשמרות ויענו אוטומטית כשהקרדיט יחזור.", 6).catch(() => {});
    }
    // הודעת החזקה אחת לליד (לא על כל הודעה), בלי הבטחת זמן
    if (!alreadyWaiting && !msg._retry) {
      await sendText(msg.from, "היי 🙂 קיבלתי את ההודעה שלך, רגע של עומס אצלי. אחזור אליך בהקדם.");
    }
    return false;
  }
  // הודעה חוזרת בפעם השלישית+ — רושמים ולא עונים (שובר לולאות משיבונים)
  if (decision._silent) {
    pushTurn(msg.from, msg.text, "[הודעה חוזרת — לא נשלחה תשובה]");
    console.log(`🔇 לולאת הודעות מ-${msg.name || msg.from} — אין מענה`);
    return;
  }
  // עדכון מצב: ליד שענה משהה את רצף החימום
  const updFields = {
    persona: decision.persona,
    scoreDelta: decision.score_delta,
    lastInboundTs: Date.now(),
    lastIntent: decision.intent,
    nudgedTs: 0, // ענה — אפשר יהיה לתזכר שוב אם ייעלם שוב
  };
  if (decision.lead_summary) updFields.summary = decision.lead_summary;
  const wasHot = lead.status === "hot";
  const keepUnsub = staysUnsubscribed(lead.status, decision, msg.text);
  const l = updateLead(msg.from, updFields);
  let status = "active_chat";
  if (decision.intent === "unsubscribe") status = "unsubscribed";
  else if (studentCode) status = "student"; // תלמיד קיים — לא ליד חם ולא בחימום
  else if (keepUnsub) status = "unsubscribed"; // ביקש הסרה — "תודה" אחריה לא מחזיר אותו לתפוצות
  else if (decision.handoff || l.score >= 70) status = "hot";
  updateLead(msg.from, { status });
  const becameHot = status === "hot" && !wasHot;
  // פניית שירות של תלמיד שדורשת אדם — התראה למזכירות (או למקס עד שיוגדר מספר שירות)
  if (studentCode && decision.handoff) {
    // PROMOTAB: תשובה להודעת מבצע → למנהלת המכירות, לא לשירות
    const to = (campaign?.promo && getAlertPhone()) || getServicePhone() || "972546641264";
    sendTemplate(to, "hot_lead_alert", [
      `${campaign?.promo ? `🎯 ${campaign.name}` : "🎓 שירות"}: ${msg.name || l.name || "תלמיד/ה"}`,
      waToIsraeli(msg.from),
      (decision.handoff_reason || "פניית שירות של תלמיד/ה").slice(0, 120),
    ]).catch(() => {});
  }
  // התראת וואטסאפ למנהלת המכירות ברגע שליד נהיה חם (תבנית hot_lead_alert)
  if (becameHot && getAlertPhone()) {
    sendTemplate(getAlertPhone(), "hot_lead_alert", [
      msg.name || l.name || "ללא שם",
      waToIsraeli(msg.from),
      (decision.handoff_reason || "ציון חום גבוה").slice(0, 120),
    ]).then((r) => { if (!r.ok && !r.dryRun) console.error("[alert] שליחת התראת ליד חם נכשלה"); })
      .catch((e) => console.error("[alert]", e.message));
  }
  pushTurn(msg.from, msg.text, decision.reply);
  const sent = await sendText(msg.from, decision.reply);
  console.log(`💬 → ${msg.from}: ${decision.reply}  ${sent.ok ? "[נשלח✓]" : sent.dryRun ? "[יבש]" : "[שגיאת שליחה]"}`);
  if (decision.handoff || lead.score >= 70) {
    console.log(
      `🔥 ליד חם — ${lead.name || msg.from} (${msg.from}) | ציון=${lead.score} | פרסונה=${lead.persona} | סיבה=${decision.handoff_reason || "ציון גבוה"}`
    );
  }
  // ליד שמתלונן שלא חזרו אליו — אזעקה למנהלת המכירות (גם אם כבר סומן חם בעבר)
  // כולל "היועצת עוד לא חזרה אלי", "מחכה 3 ימים", "מתי היא מתקשרת" (מקרה תניא, 10/10: 5 שאלות "מתי" בלי אזעקה)
  const COMPLAINT_RE = /לא חזרו אלי|לא חוזרים אלי|אף אחד לא (עונה|חוזר|מגיב)|למה לא (חוזרים|התקשרתם|חזרתם)|(עוד|עדיין) לא (חזרו|חזרה|חזר|התקשרו|התקשרה|התקשר|יצרו קשר)|מחכה (כבר )?(שיחזרו|כמה ימים|יומיים|שלוש|\d+ ימים)|מתי (היא |הוא |היועצת |היועץ )?(תחזור|יחזור|מתקשרת|מתקשר|תתקשר|יתקשר)|כמה זמן (זה )?(לוקח|בהקדם)/;
  if (COMPLAINT_RE.test(msg.text || "") && getAlertPhone()) {
    const key = `complaint_${msg.from}`;
    if (Date.now() - getLastAlert(key) > 12 * 3600000) {
      sendTemplate(getAlertPhone(), "hot_lead_alert", [
        `${msg.name || l.name || "ללא שם"} 🚨🚨`,
        waToIsraeli(msg.from),
        "הליד מתלונן שלא חזרו אליו! לטיפול מיידי",
      ]).then((r) => { if (r.ok || r.dryRun) { setLastAlert(key); console.log(`🚨 אזעקת תלונה נשלחה למנהלת (${msg.from})`); } })
        .catch(() => {});
    }
  }
  // R122 BOTHOT (מקס 06.12.2026 "כן התראות וואטספ"): הליד החם נכנס ישר ל-CRM החדש - "🔥 ליד חם מהבוט" בתור של סמדר + הסיבה
  // ביומן הכרטיס. קריאה אחת להודעה: תלונה (פעם ב-12 שעות לליד) קודמת לליד שנהיה חם עכשיו. כפתור "רוצה להירשם" בקמפיין
  // מסומן חם בקליטה של הקמפיין עצמה (למטה). תלמיד/ה - אף פעם.
  let hotIntakeNow = decision._guardrail === "campaign_register"; // NOACARD: הקליטה של ההודעה הזו פותחת כרטיס בעצמה
  if (!studentCode) {
    const ck = `crmhot_complaint_${msg.from}`;
    const complaint = COMPLAINT_RE.test(msg.text || "") && Date.now() - getLastAlert(ck) > 12 * 3600000;
    const hotNow = becameHot && decision._guardrail !== "campaign_register";
    if (complaint || hotNow) {
      const reason = complaint ? "מתלונן/ת שלא חזרו אליו/ה"
        : decision.handoff ? (decision.handoff_reason || "ביקש/ה לדבר עם נציג/ה") : `ציון חום גבוה (${l.score})`;
      const freeText = [
        msg.text ? `כתב/ה לנועה: "${String(msg.text).slice(0, 300)}"` : null,
        decision.lead_summary ? `סיכום נועה: ${String(decision.lead_summary).slice(0, 600)}` : null,
      ].filter(Boolean).join("\n");
      hotIntakeNow = true;
      crmHotLead({ name: msg.name || l.name, phone: msg.from, reason, freeText })
        .then((r) => { if (complaint && r?.ok) setLastAlert(ck); })
        .catch((e) => console.error("[crm-hot]", e.message));
    }
  }
  // NOACARD (מקס 08.12.2026 "ולהכניס מי שרלוונטי למערכת"): מספר בלי כרטיס ששאל/התעניין/ביקש נציג - נפתח ליד ב-CRM
  // (רק אם ה-CRM עצמו ענה שאין לו כרטיס). ליד חם / כפתור קמפיין נפתחים בקליטה שלהם - כאן רק מסמנים.
  noaCardAfterReply(msg.from, decision, { student: !!studentCode, unsubscribed: status === "unsubscribed" }, msg.text,
    { skipOpen: hotIntakeNow });

  // קמפיין: "אני רוצה להרשם" → כרטיס ב-CRM עם "הגיע ממבצע", פנייה חוזרת, ליד חם, התראה לסמדר
  if (decision._guardrail === "campaign_register") {
    const camp = campaign || {};
    updateLead(msg.from, { campaignTs: Date.now(), campaignName: camp.name || "", campaignVia: "button", status: "hot" });
    console.log(`🎯 ${msg.name || msg.from} רוצה להירשם (${camp.name})`);
    registerLeadEverywhere({ name: msg.name || l.name, phone: msg.from, sourceValue: camp.sourceValue || camp.name || "מבצע", ownerId: camp.ownerId || "",
      via: "button", campaign: camp.name || "", freeText: `לחץ/ה בוואטסאפ: "${(msg.text || "").slice(0, 60)}" (${camp.name || "מבצע"})`,
      hot: true, hotReason: `${camp.name || "מבצע"}: רוצה להירשם`, promo: camp.promo, crmOnly: !!camp.crmOnly })   // R122 BOTHOT
      .then((r) => { if (r?.accountId) updateLead(msg.from, { fireberryId: r.accountId }); })
      .catch((e) => console.error("[campaign]", e.message));
    if (getAlertPhone()) {
      sendTemplate(getAlertPhone(), "hot_lead_alert", [
        `🎯 ${msg.name || l.name || "ללא שם"}`,
        waToIsraeli(msg.from),
        `${camp.name || "מבצע"}: לחץ/ה "${(msg.text || "").slice(0, 30)}"`.slice(0, 120),
      ]).catch(() => {});
    }
    return;
  }
  // ביטול הגעה — נרשם על הליד לרשימת ההגעה + "לא מגיע בסוף" ברשומת ההרשמה ב-CRM (אם יש רשומה עדכנית)
  if (decision._guardrail === "event_decline") {
    updateLead(msg.from, { declinedTs: Date.now(), confirmedTs: 0, attendanceText: (msg.text || "").slice(0, 60) });
    console.log(`🚫 ביטול הגעה: ${msg.name || msg.from}`);
    confirmTrialAttendance(msg.from, "5")
      .then((r) => { if (!r.ok) console.log(`ℹ️ ביטול הגעה לא עודכן ב-CRM (${msg.from}): ${r.reason}`); })
      .catch((e) => console.error("[decline]", e.message));
    return;
  }
  // אישור הגעה לאירוע — נרשם על הליד (רשימה ב-/admin/attendance) + רשומת "הרשמה לשיעור התנסות" ב-CRM
  if (decision._guardrail === "event_confirm") {
    updateLead(msg.from, { confirmedTs: Date.now(), declinedTs: 0, attendanceText: (msg.text || "").slice(0, 60) });
    console.log(`✅ אישור הגעה: ${msg.name || msg.from}`);
    confirmTrialAttendance(msg.from)
      .then((r) => { if (!r.ok) console.log(`⚠️ אישור הגעה לא עודכן ב-CRM (${msg.from}): ${r.reason}`); })
      .catch((e) => console.error("[confirm]", e.message));
    return;
  }
  // שמירת השיחה ב-Fireberry (אחרי שהתשובה כבר נשלחה ללקוח)
  await (async () => {
    // תלמיד קיים: לא יוצרים כרטיס, לא "פנייה חוזרת", לא דירוג ליד חם
    const wantsContact = !studentCode &&
      (decision.handoff || ["buying_signal", "request_human"].includes(decision.intent));
    let accId = l.fireberryId;
    let created = false;
    if (!accId) {
      accId = await findAccountByPhone(msg.from);
      // ליד וואטסאפ ישיר בלי כרטיס שנהיה רלוונטי — פותחים לו כרטיס (נכנס לתור הנציגים)
      if (!accId && !studentCode && (wantsContact || l.status === "hot")) {
        accId = await createAccount(msg.name, msg.from);
        created = true;
      }
      if (accId) updateLead(msg.from, { fireberryId: accId });
    }
    // תיעוד ב-CRM: רשומת סיכום אחת שמתעדכנת (לא רשומה לכל הודעה)
    if (decision.lead_summary && accId) {
      const rid = await upsertBotSummary(accId, decision.lead_summary, l.fireberrySummaryId);
      if (rid && rid !== l.fireberrySummaryId) updateLead(msg.from, { fireberrySummaryId: rid });
    }
    // ליד שנהיה חם — מסמנים דירוג "ליד חם" בכרטיס (לתצוגת מנהלת המכירות)
    if (accId && l.status === "hot" && !studentCode) await markHotLead(accId);
    // "פנייה חוזרת" לנציגים — רק כשהליד באמת רוצה שידברו איתו (כרטיס חדש כבר נולד בסטטוס הזה)
    if (accId && wantsContact && !created) await touchReturningLead(accId);
    // ביקש הסרה → מסמנים גם ב-CRM "הוסר מרשימת דיוור"
    if (accId && decision.intent === "unsubscribe") await markOptedOut(accId);
  })().catch((e) => console.error("[fireberry] log:", e.message));

  // חזר מתפוצה בתשובה כתובה (לא בלחיצה על הכפתור): אותו סימון ב-CRM כמו לחיצה —
  // "הגיע ממבצע" + מנהל לקוח לפי הקמפיין + פנייה חוזרת — פעם אחת לכל ליד וקמפיין.
  const NOT_ENGAGED = ["event_confirm", "event_decline", "unsubscribe", "job_seeker", "repeat_loop", "ack_closing"];
  const engaged = campaign && l.campaignName !== campaign.name && decision.intent !== "unsubscribe" &&
    !NOT_ENGAGED.includes(decision._guardrail) &&
    (decision.handoff || ["question", "buying_signal", "request_human"].includes(decision.intent));
  if (campaign?.promo) {
    if (decision.intent !== "unsubscribe" && decision._guardrail !== "unsubscribe") registerPromoReply(msg, l, campaign);
  } else if (engaged) {
    updateLead(msg.from, { campaignTs: Date.now(), campaignName: campaign.name || "", campaignVia: "reply" });
    console.log(`🎯 ${msg.name || msg.from} חזר/ה מתפוצה בתשובה כתובה (${campaign.name})`);
    await registerLeadEverywhere({ name: msg.name || l.name, phone: msg.from, sourceValue: campaign.sourceValue || campaign.name || "מבצע", ownerId: campaign.ownerId || "",
      via: "reply", campaign: campaign.name || "", freeText: `ענה/תה בוואטסאפ לתפוצה (${campaign.name || "מבצע"})` })
      .then((r) => { if (r?.accountId) updateLead(msg.from, { fireberryId: r.accountId }); })
      .catch((e) => console.error("[campaign-reply]", e.message));
  }
}

// ניסיון חוזר אוטומטי להודעות שנכשלו (קרדיט/תקלת API): כל 10 דקות, לפי סדר הגעה,
// רק בתוך חלון 24 השעות של וואטסאפ. כישלון ראשון עוצר את הסבב (השירות עדיין למטה).
let retrying = false;
export async function retryPending() {
  if (retrying) return 0;
  const list = getPending();
  if (!list.length) return 0;
  retrying = true;
  let done = 0;
  try {
    // איחוד כפילויות (אותו טלפון + אותו טקסט): נשארת הראשונה
    const seenKey = new Set();
    const unique = list.filter((p) => { const k = p.phone + "\n" + p.text; if (seenKey.has(k)) return false; seenKey.add(k); return true; });
    const fresh = unique.filter((p) => Date.now() - p.ts < 23 * 3600000);
    const expired = unique.filter((p) => Date.now() - p.ts >= 23 * 3600000);
    if (fresh.length !== list.length) setPending(fresh); // ישנות מדי — אי אפשר לענות בטקסט חופשי
    if (expired.length) {
      const names = [...new Set(expired.map((p) => p.name || waToIsraeli(p.phone)))].slice(0, 15).join(", ");
      console.log(`⌛ ${expired.length} הודעות שנכשלו עברו 23 שעות ונזרקו מהתור: ${names}`);
      alertAdmin("retry_expired", `⌛ ${expired.length} הודעות מ-${new Set(expired.map((p) => p.phone)).size} אנשים נכשלו ועברו 24 שעות — אי אפשר לענות להם בטקסט חופשי. לטיפול ידני:\n${names}`, 1).catch(() => {});
    }
    for (const p of fresh) {
      const ok = await enqueueByPhone(p.phone, () => processWhatsApp({
        from: p.phone, name: p.name || "", id: `retry.${p.phone}.${p.ts}.${p.tries}`, type: "text", text: p.text, _retry: true,
      }));
      if (ok === false) {
        p.tries = (p.tries || 0) + 1;
        setPending(getPending()); // שומר את מונה הניסיונות
        console.log(`⏳ ניסיון חוזר נכשל (${p.phone}) — השירות עדיין לא זמין, ממתינים לסבב הבא`);
        break;
      }
      setPending(getPending().filter((x) => !(x.phone === p.phone && x.ts === p.ts)));
      done++;
      console.log(`♻️ הודעה שנכשלה נענתה בניסיון חוזר → ${p.name || p.phone}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  } finally {
    retrying = false;
  }
  if (done) alertAdmin("retry_done", `♻️ נועה חזרה לענות: ${done} הודעות שנכשלו נענו אוטומטית.`, 1).catch(() => {});
  return done;
}
setInterval(() => retryPending().catch((e) => console.error("[retry]", e.message)), 10 * 60 * 1000);
setTimeout(() => retryPending().catch((e) => console.error("[retry]", e.message)), 45 * 1000); // גם אחרי כל עלייה (פריסה = ריסטארט)

// ===== תפוצה המונית (רצה ברקע, ניתנת לעצירה, שורדת ריסטארט, ניתנת לתזמון) =====
// המשימה (רשימה + אינדקס) נשמרת ב-store; אחרי פריסה/ריסטארט ממשיכים מהמקום שעצרנו.
let bc = { running: false, label: "", template: "", total: 0, sent: 0, failed: 0, startedTs: 0, finishedTs: 0, stop: false, lastError: "", startAt: 0 };
function broadcastState() {
  const job = getBroadcastJob();
  return { ...bc, stop: undefined, scheduled: job && !job.done && job.startAt > Date.now() ? { label: job.label, startAt: new Date(job.startAt).toISOString(), total: job.list.length } : null };
}
function stopBroadcast() { if (bc.running) bc.stop = true; const j = getBroadcastJob(); if (j && !bc.running) setBroadcastJob(null); }
function startBroadcast({ template, params, list, spacingMs, label, quality, nameFallback = "יקר/ה", startAt = 0 }) {
  setBroadcastJob({ template, params, list, spacingMs, label, nameFallback, idx: 0, sent: 0, failed: 0, startedTs: Date.now(), startAt: startAt || 0, done: false });
  if (startAt && startAt > Date.now()) { console.log(`📣 תפוצה "${label}" תוזמנה ל-${new Date(startAt).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" })} (${list.length})`); return; }
  runBroadcastJob();
}
function runBroadcastJob() {
  const job = getBroadcastJob();
  if (!job || job.done || bc.running) return;
  const { template, params, list, spacingMs, label, nameFallback } = job;
  bc = { running: true, label, template, total: list.length, sent: job.sent || 0, failed: job.failed || 0, startedTs: job.startedTs, finishedTs: 0, stop: false, lastError: "", startAt: job.startAt || 0 };
  (async () => {
    for (let i = job.idx || 0; i < list.length; i++) {
      if (bc.stop) break;
      const t = list[i];
      try {
        const p = (params || []).map((x) => (x === "{{name}}" ? ((t.name || "").split(/\s+/)[0] || nameFallback) : x));
        const r = await sendTemplate(t.phone, template, p);
        if (r.ok || r.dryRun) {
          bc.sent++;
          pushAssistantTurn(t.phone, `[נשלחה תבנית ${template}${label !== template ? " — " + label : ""}]`);
          logSend({ kind: "template", template, phone: t.phone, name: t.name, ok: true, status: 200, source: "broadcast" });
        } else {
          bc.failed++; bc.lastError = `status ${r.status}`;
          logSend({ kind: "template", template, phone: t.phone, name: t.name, ok: false, status: r.status || 0, source: "broadcast" });
        }
      } catch (e) { bc.failed++; bc.lastError = e.message; }
      if (i % 10 === 0) { const j = getBroadcastJob(); if (j) setBroadcastJob({ ...j, idx: i + 1, sent: bc.sent, failed: bc.failed }); }
      await new Promise((r) => setTimeout(r, spacingMs));
    }
    bc.running = false; bc.finishedTs = Date.now();
    setBroadcastJob(bc.stop ? null : { ...getBroadcastJob(), idx: list.length, sent: bc.sent, failed: bc.failed, done: true, list: [] });
    console.log(`📣 תפוצה "${label}" הסתיימה: ${bc.sent} נשלחו, ${bc.failed} נכשלו${bc.stop ? " (נעצרה)" : ""}`);
    alertAdmin("broadcast_done", `📣 תפוצה "${label}": ${bc.sent} נשלחו, ${bc.failed} נכשלו${bc.stop ? " (נעצרה ידנית)" : ""}.`, 0).catch(() => {});
  })();
}
// אחרי עלייה: ממשיכים תפוצה שנקטעה, או מחכים לתפוצה מתוזמנת (בדיקה כל דקה)
setTimeout(() => {
  const j = getBroadcastJob();
  if (j && !j.done && (!j.startAt || j.startAt <= Date.now())) { console.log(`📣 ממשיך תפוצה "${j.label}" מאינדקס ${j.idx}/${j.list.length}`); runBroadcastJob(); }
}, 30 * 1000);
setInterval(() => {
  const j = getBroadcastJob();
  if (j && !j.done && !bc.running && j.startAt && j.startAt <= Date.now()) runBroadcastJob();
}, 60 * 1000);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${config.port}`);
  const path = url.pathname;
  if (path !== "/health") console.log(`→ ${req.method} ${path}${url.search}`);

  // בריאות
  if (req.method === "GET" && path === "/health") {
    return send(res, 200, {
      ok: true,
      commit: (process.env.RENDER_GIT_COMMIT || "").slice(0, 7),
      model: activeModel(),
      mode: activeAnthropicKey() ? "live" : "mock",
      whatsapp: config.whatsapp.phoneNumberId ? "connected" : "not-configured",
      noaCard: (({ mode, opened, wouldOpen, failed }) => ({ mode, opened, wouldOpen, failed }))(noaCardStatus()), // מונים בלבד
    });
  }

  // דאשבורד — דף מעקב לידים (HTML)
  if (req.method === "GET" && path === "/dashboard") {
    try {
      const html = readFileSync(join(ROOT, "dashboard.html"), "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(html);
    } catch {
      return send(res, 500, { error: "dashboard.html חסר" });
    }
  }

  // נתוני דאשבורד (JSON) — מוגן בסוד
  if (req.method === "GET" && path === "/admin/data") {
    if (url.searchParams.get("secret") !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    const leads = allLeads().map((l) => ({
      phone: l.id,
      name: l.name || "",
      persona: l.persona || "unknown",
      score: l.score || 0,
      status: l.status,
      seqStep: l.seqStep,
      source: l.source || "inbound",
      summary: (l.summary || "").slice(0, 300),
      msgCount: Math.floor((l.history?.length || 0) / 2),
      createdTs: l.createdTs || 0,
      lastInboundTs: l.lastInboundTs || 0,
      lastDripTs: l.lastDripTs || 0,
    }));
    return send(res, 200, {
      sends: getSends().slice(-200),
      pending: getPending().length,
      now: Date.now(),
      dripEnabled: config.drip.enabled,
      salesFreeze: salesFreezeActive() ? { until: new Date(getSalesFreeze().until).toISOString(), by: getSalesFreeze().by, reason: getSalesFreeze().reason } : null,
      heldByFreeze: heldByFreezeLeads().length,
      paused: isPaused(),
      failures: getFailures().slice(-20),
      report: latestReport(),
      leads,
    });
  }

  // אבחון (מוגן בסוד): ?secret=...
  if (req.method === "GET" && path === "/admin") {
    if (url.searchParams.get("secret") !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    let tokenValid = false, tokenErr = "", quality = "UNKNOWN";
    try {
      const r = await fetch(
        `https://graph.facebook.com/v21.0/${config.whatsapp.phoneNumberId}?fields=display_phone_number,quality_rating`,
        { headers: { authorization: `Bearer ${activeToken()}` } }
      );
      tokenValid = r.ok;
      if (r.ok) quality = (await r.json())?.quality_rating || "UNKNOWN";
      else tokenErr = (await r.text()).slice(0, 200);
    } catch (e) {
      tokenErr = e.message;
    }
    const leads = allLeads().map((l) => ({
      phone: l.id, name: l.name, status: l.status, step: l.seqStep, lastInboundTs: l.lastInboundTs,
    }));
    return send(res, 200, {
      tokenValid,
      tokenErr,
      numberQuality: quality,
      drip: { dailyCap: config.drip.dailyCap, runCap: config.drip.runCap, maxSilentStep: config.drip.maxSilentStep, stepDays: config.drip.stepDays },
      pending: getPending().length,
      model: activeModel(),
      // מאיפה יוצאים הטוקנים: "subscription" = מנוי Claude של המכללה דרך
      // הפרוקסי; "api-key" = מפתח API בתשלום. fallback מציין שיש רשת ביטחון.
      llm: {
        route: activeLlmProxy() ? "subscription" : "api-key",
        proxyUrl: activeLlmProxy()?.url || "",
        fallback: Boolean(activeLlmProxy() && activeAnthropicKey()),
      },
      fireberryErrors: fireberryErrors(),
      // הקליטה הישירה ל-CRM החדש (בלי המפתח עצמו)
      crmIntake: crmIntakeStatus(),
      // NOA2CRM: שיחות נועה → כרטיס ב-CRM (נכנסו / כבר היו / מחכות לכרטיס / ויתרנו)
      crmMessages: crmMessagesStatus(),
      noaCard: noaCardStatus(),
      // צריכה היום לפי מודל + הערכת עלות בדולרים (מחירון ב-claude.js)
      usageToday: getUsage(1).map((u) => ({ ...u, usd: +estimateCost(u).toFixed(3) })),
      studentSet: studentSetSize(),
      phoneNumberId: config.whatsapp.phoneNumberId,
      dripEnabled: config.drip.enabled,
      salesFreeze: salesFreezeActive() ? { until: new Date(getSalesFreeze().until).toISOString(), by: getSalesFreeze().by, reason: getSalesFreeze().reason } : null,
      heldByFreeze: heldByFreezeLeads().length,
      paused: isPaused(),
      leadCount: leads.length,
      leads,
    });
  }

  // תיק ליד מלא (כולל כל השיחה) — לדאשבורד
  // אירוע מה-CRM (אוטומציית Fireberry → Make → כאן): {secret, event, accountId|phone, link?, doc?, ...}
  // events: registered | registered_year2 | paid | invoice | document | certificate | books | course_update | class_reminder | service_open | followup
  if (req.method === "POST" && path === "/crm-event") {
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "invalid json" }); }
    if (body.secret !== config.webhookSecret && url.searchParams.get("secret") !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    try {
      const r = await handleCrmEvent(body);
      logSend({ kind: "crm-event", event: body.event, template: r.template || "", phone: r.phone || body.phone || "", ok: !!r.ok, error: r.error || "" });
      if (r.ok) {
        const lead = getLead(r.phone, r.ctx?.firstName || "");
        if (lead.status !== "student") updateLead(r.phone, { status: "student" });
        pushAssistantTurn(r.phone, `[נשלחה תבנית שירות ${r.template}: ${r.params.join(" | ")}]`);
        console.log(`📨 אירוע CRM ${body.event} → ${r.template} → ${r.phone}`);
      } else console.log(`⚠️ אירוע CRM ${body.event} לא נשלח: ${r.error}`);
      return send(res, r.ok ? 200 : 422, r);
    } catch (e) { return send(res, 500, { error: e.message }); }
  }

  // הודעת טקסט חופשית מאוטומציה (תחליף למודול "message" של Funner; עובד רק בחלון 24ש של וואטסאפ)
  if (req.method === "POST" && path === "/admin/send-text") {
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "invalid json" }); }
    if (body.secret !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    const phone = normalizePhone(body.phone);
    const text = String(body.text || "").trim();
    if (!phone || phone.length < 11 || phone.length > 13) return send(res, 400, { error: "phone לא תקין" });
    if (!text) return send(res, 400, { error: "text חסר" });
    const r = await sendText(phone, text, { by: "staff" });
    logSend({ kind: "text", phone, name: body.name || "", ok: !!(r.ok || r.dryRun), status: r.status || 200, preview: text.slice(0, 60) });
    if (!r.ok && !r.dryRun) return send(res, 502, { error: "השליחה נכשלה — יתכן שעברו 24 שעות מההודעה האחרונה של הלקוח" });
    getLead(phone, body.name || "");
    pushAssistantTurn(phone, `[מזכירות] ${text}`);
    return send(res, 200, { sent: true });
  }

  // רשימת תבניות שירות מאושרות (לדאשבורד) — UTILITY בלבד
  // תפוצה המונית מנועה: POST /admin/broadcast {secret, template, phones:[...] | audience:{days,statuses}, params:[], name, spacingMs, dryRun}
  // מסנן מוסרים/תלמידים/כפולים, שולח ברקע בקצב מבוקר, רושם בהיסטוריה ובסקר השליחות. GET = התקדמות. POST {stop:true} = עצירה.
  if (path === "/admin/broadcast" && (req.method === "GET" || req.method === "POST")) {
    let body = {};
    if (req.method === "POST") { try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "bad json" }); } }
    const secret = req.method === "GET" ? url.searchParams.get("secret") : body.secret;
    if (secret !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    if (req.method === "GET") return send(res, 200, broadcastState());
    if (body.stop) { stopBroadcast(); return send(res, 200, { stopped: true, ...broadcastState() }); }
    if (!body.template) return send(res, 400, { error: "template" });
    if (broadcastState().running || broadcastState().scheduled) return send(res, 409, { error: "תפוצה כבר רצה או מתוזמנת", ...broadcastState() });
    const quality = await getNumberQuality();
    if (quality === "RED") return send(res, 423, { error: "דירוג המספר RED — לא שולחים תפוצה" });
    // קהל: רשימת טלפונים מפורשת, או מהמאגר של נועה לפי ימים אחרונים וסטטוסים
    let targets = [];
    if (Array.isArray(body.phones) && body.phones.length) {
      targets = body.phones.map((x) => (typeof x === "string" ? { phone: normalizePhone(x), name: "" } : { phone: normalizePhone(x.phone || ""), name: x.name || "" }));
    } else if (body.audience) {
      const days = Number(body.audience.days || 90), statuses = body.audience.statuses || ["active_chat", "hot", "in_sequence", "cold"];
      const since = Date.now() - days * 86400000;
      targets = allLeads().filter((lx) => statuses.includes(lx.status) && Math.max(lx.lastInboundTs || 0, lx.lastDripTs || 0, lx.createdTs || 0) >= since).map((lx) => ({ phone: lx.id, name: lx.name || "" }));
    } else return send(res, 400, { error: "phones או audience" });
    const seen = new Set(); const skipped = { invalid: 0, duplicate: 0, unsubscribed: 0, student: 0 };
    const list = [];
    const byId = new Map(allLeads().map((y) => [y.id, y])); // חיפוש O(1) — 5,800 נמענים × 7,000 לידים
    for (const t of targets) {
      if (!t.phone || t.phone.length < 11 || t.phone.length > 13) { skipped.invalid++; continue; }
      if (seen.has(t.phone)) { skipped.duplicate++; continue; }
      seen.add(t.phone);
      const lx = byId.get(t.phone);
      if (lx?.status === "unsubscribed") { skipped.unsubscribed++; continue; }
      if (!body.includeStudents && (lx?.status === "student" || studentStatus(t.phone))) { skipped.student++; continue; } // תפוצה לתלמידים (שלב ב') עוברת עם includeStudents:true
      list.push({ phone: t.phone, name: t.name || lx?.name || "" });
    }
    if (body.dryRun) return send(res, 200, { dryRun: true, template: body.template, quality, wouldSend: list.length, skipped, sample: list.slice(0, 5) });
    const startAt = body.startAt ? Date.parse(body.startAt) : 0;
    startBroadcast({ template: body.template, params: body.params || [], list, spacingMs: Number(body.spacingMs || 1500), label: body.name || body.template, quality, nameFallback: body.nameFallback || "יקר/ה", startAt });
    return send(res, 202, { started: !startAt, scheduled: startAt ? new Date(startAt).toISOString() : null, template: body.template, quality, total: list.length, skipped });
  }

  // מצב קמפיין: GET = מצב + רשימת הנרשמים (&format=csv); POST {active,name,sourceValue,reply,hours}
  if (path === "/admin/campaign" && (req.method === "GET" || req.method === "POST")) {
    let body = {};
    if (req.method === "POST") { try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "bad json" }); } }
    const secret = req.method === "GET" ? url.searchParams.get("secret") : body.secret;
    if (secret !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    if (req.method === "POST" && body.template) {
      // קמפיין לפי תבנית: {template, name, sourceValue, reply, ownerId, buttons:[...], hours} ; {template, active:false} מוחק
      if (body.active === false) setCampaignFor(body.template, null);
      else setCampaignFor(body.template, { template: body.template, name: body.name || body.template, sourceValue: body.sourceValue || body.name || body.template, reply: body.reply || "", ownerId: body.ownerId || "", buttons: Array.isArray(body.buttons) ? body.buttons : [], promo: /^[a-z0-9_]{2,40}$/.test(body.promo || "") ? body.promo : "", crmOnly: body.crmOnly === true, startedTs: Date.now(), until: body.hours ? Date.now() + Number(body.hours) * 3600000 : 0 });
      console.log(`🎯 קמפיין לתבנית ${body.template}: ${JSON.stringify(getCampaignFor(body.template))}`);
    } else if (req.method === "POST") {
      if (body.active === false) setCampaign(null);
      else setCampaign({ active: true, name: body.name || "מבצע", sourceValue: body.sourceValue || body.name || "מבצע", reply: body.reply || "", ownerId: body.ownerId || "", startedTs: Date.now(), until: body.hours ? Date.now() + Number(body.hours) * 3600000 : 0 });
      console.log(`🎯 קמפיין: ${JSON.stringify(getCampaign())}`);
    }
    const starts = [getCampaign()?.startedTs, ...listCampaigns().map((c) => c.startedTs)].filter(Boolean);
    const since = Number(url.searchParams.get("since") || 0) || (starts.length ? Math.min(...starts) : Date.now() - 48 * 3600000);
    const rows = allLeads().filter((lx) => lx.campaignTs && lx.campaignTs >= since)
      .map((lx) => ({ name: lx.name || "", phone: waToIsraeli(lx.id), time: new Date(lx.campaignTs).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" }), campaign: lx.campaignName, via: lx.campaignVia === "reply" ? "תשובה כתובה" : lx.campaignVia === "landing" ? "דף נחיתה" : "כפתור", fireberryId: lx.fireberryId || "", status: lx.status }))
      .sort((a, b) => a.time.localeCompare(b.time));
    if (url.searchParams.get("format") === "csv") {
      const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=campaign.csv" });
      return res.end(["\uFEFFשם,טלפון,זמן,קמפיין,איך חזר,כרטיס CRM", ...rows.map((r) => [r.name, r.phone, r.time, r.campaign, r.via, r.fireberryId].map(esc).join(","))].join("\n"));
    }
    return send(res, 200, { campaign: getCampaign(), campaigns: listCampaigns(), total: rows.length, rows });
  }

  // סימון ידני ברשימת ההגעה: {phone, kind: "confirmed"|"declined"|"clear", text?}
  if (req.method === "POST" && path === "/admin/attendance") {
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "bad json" }); }
    if (body.secret !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    const phone = normalizePhone(body.phone || "");
    if (!phone) return send(res, 400, { error: "phone" });
    const now = Date.now();
    const f = body.kind === "confirmed" ? { confirmedTs: now, declinedTs: 0 }
      : body.kind === "declined" ? { declinedTs: now, confirmedTs: 0 }
      : body.kind === "clear" ? { confirmedTs: 0, declinedTs: 0 } : null;
    if (!f) return send(res, 400, { error: "kind" });
    if (body.text) f.attendanceText = String(body.text).slice(0, 60);
    updateLead(phone, f);
    return send(res, 200, { phone, ...f });
  }

  // צריכת טוקנים ועלות לפי יום ומודל: ?days=7
  if (req.method === "GET" && path === "/admin/usage") {
    if (url.searchParams.get("secret") !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    const days = Math.min(60, Number(url.searchParams.get("days") || 7));
    const rows = getUsage(days).map((u) => ({ ...u, usd: +estimateCost(u).toFixed(3) }));
    const total = +rows.reduce((s, r) => s + r.usd, 0).toFixed(2);
    return send(res, 200, { model: activeModel(), days, totalUsd: total, rows, prices: PRICES });
  }

  // רשימת אישורי/ביטולי הגעה (יום פתוח): ?since=<ms|ISO|hours> (ברירת מחדל 72 שעות), &format=csv לקובץ
  if (req.method === "GET" && path === "/admin/attendance") {
    if (url.searchParams.get("secret") !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    const s = url.searchParams.get("since") || "72";
    const since = /^\d{1,4}$/.test(s) ? Date.now() - Number(s) * 3600000 : /^\d+$/.test(s) ? Number(s) : Date.parse(s);
    const row = (l, kind, ts) => ({ kind, name: l.name || "", phone: waToIsraeli(l.id), ts, time: new Date(ts).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" }), text: l.attendanceText || "", status: l.status, fireberryId: l.fireberryId || "" });
    const confirmed = allLeads().filter((l) => l.confirmedTs && l.confirmedTs >= since).map((l) => row(l, "confirmed", l.confirmedTs)).sort((a, b) => a.ts - b.ts);
    const declined = allLeads().filter((l) => l.declinedTs && l.declinedTs >= since).map((l) => row(l, "declined", l.declinedTs)).sort((a, b) => a.ts - b.ts);
    if (url.searchParams.get("format") === "csv") {
      const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const lines = ["﻿סטטוס,שם,טלפון,זמן,מה כתב/ה", ...[...confirmed, ...declined].map((r) => [r.kind === "confirmed" ? "אישר/ה" : "לא מגיע/ה", r.name, r.phone, r.time, r.text].map(esc).join(","))];
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=attendance.csv" });
      return res.end(lines.join("\n"));
    }
    return send(res, 200, { since: new Date(since).toISOString(), confirmed, declined, totals: { confirmed: confirmed.length, declined: declined.length } });
  }

  // העברת שרת: ייצוא כל המצב (leads.json) / ייבוא לשרת החדש. הייבוא דורס את המצב הקיים.
  if (req.method === "GET" && path === "/admin/export") {
    if (url.searchParams.get("secret") !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify(exportState()));
  }
  if (req.method === "POST" && path === "/admin/import") {
    let raw = "";
    try { raw = await readBody(req); } catch { return send(res, 400, { error: "read failed" }); }
    let body;
    try { body = JSON.parse(raw); } catch { return send(res, 400, { error: "bad json" }); }
    if (body.secret !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    try {
      const r = importState(body.state);
      console.log(`📦 מצב יובא: ${r.leads} לידים, ${r.pending} בתור`);
      return send(res, 200, { imported: true, ...r });
    } catch (e) { return send(res, 400, { error: e.message }); }
  }

  // מצב אוטומציות n8n שנועה מדלגת עליהן: GET = רשימה, POST {group, active} = הדלקה/כיבוי בזמן ריצה
  if (path === "/admin/automation" && (req.method === "GET" || req.method === "POST")) {
    let body = {};
    if (req.method === "POST") { try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "bad json" }); } }
    const secret = req.method === "GET" ? url.searchParams.get("secret") : body.secret;
    if (secret !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    if (req.method === "POST") {
      if (!body.group || !automationStatus().some((g) => g.key === body.group)) return send(res, 400, { error: "unknown group" });
      setAutomationOverride(body.group, body.active === null || body.active === undefined ? null : !!body.active);
      console.log(`⚙️ אוטומציה ${body.group} → ${body.active}`);
    }
    return send(res, 200, { groups: automationStatus() });
  }

  if (req.method === "GET" && path === "/admin/templates") {
    if (url.searchParams.get("secret") !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    try {
      const r = await fetch(`https://graph.facebook.com/v21.0/${config.whatsapp.wabaId || "1237839791707675"}/message_templates?fields=name,status,category,components&limit=200`,
        { headers: { authorization: `Bearer ${activeToken()}` } });
      const data = (await r.json())?.data || [];
      const out = data.filter((t) => t.status === "APPROVED" && t.category === "UTILITY" && !["hot_lead_alert", "system_alert"].includes(t.name))
        .map((t) => { const body = (t.components || []).find((c) => c.type === "BODY")?.text || ""; return { name: t.name, body, vars: (body.match(/\{\{\d+\}\}/g) || []).length }; });
      return send(res, 200, { templates: out });
    } catch (e) { return send(res, 502, { error: e.message }); }
  }

  // שליחת תבנית שירות ללקוח/תלמיד — מהדאשבורד או מאוטומציה (Fireberry → Make → כאן)
  // body: { secret, phone, template, params: ["רותי", "..."], name? }
  if (req.method === "POST" && path === "/admin/send-template") {
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "invalid json" }); }
    if (body.secret !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    const phone = normalizePhone(body.phone);
    const template = String(body.template || "").trim();
    if (!phone || phone.length < 11 || phone.length > 13) return send(res, 400, { error: "phone לא תקין" });
    if (!template) return send(res, 400, { error: "template חסר" });
    const params = Array.isArray(body.params) ? body.params.map(String) : [];
    const r = await sendTemplate(phone, template, params);
    logSend({ kind: "template", template, phone, name: body.name || "", ok: !!(r.ok || r.dryRun), status: r.status || 200, source: body.source || "automation" });
    if (!r.ok && !r.dryRun) return send(res, 502, { error: `השליחה נכשלה (${r.status || "?"}) — בדוק שהתבנית מאושרת ומספר המשתנים נכון` });
    const lead = getLead(phone, body.name || "");
    if (studentStatus(phone) && lead.status !== "student") updateLead(phone, { status: "student" });
    pushAssistantTurn(phone, `[נשלחה תבנית שירות ${template}${params.length ? ": " + params.join(" | ") : ""}]`);
    console.log(`📨 תבנית שירות ${template} → ${phone}`);
    return send(res, 200, { sent: true });
  }

  // תשובה ידנית מהדאשבורד (אינבוקס המזכירות/נציגים). release=true מחזיר את השיחה לנועה.
  if (req.method === "POST" && path === "/admin/reply") {
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "invalid json" }); }
    if (body.secret !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    const phone = normalizePhone(body.phone);
    if (!phone) return send(res, 400, { error: "phone חסר" });
    if (body.release) {
      updateLead(phone, { humanUntil: 0 });
      pushAssistantTurn(phone, "[השיחה הוחזרה לנועה]");
      return send(res, 200, { released: true });
    }
    const text = String(body.text || "").trim();
    if (!text) return send(res, 400, { error: "text חסר" });
    const r = await sendText(phone, text, { by: "staff" });
    if (!r.ok && !r.dryRun) return send(res, 502, { error: "השליחה נכשלה — יתכן שעברו 24 שעות מההודעה האחרונה של הלקוח (מגבלת וואטסאפ)" });
    pushAssistantTurn(phone, `[מזכירות] ${text}`);
    updateLead(phone, { humanUntil: Date.now() + 8 * 3600000, nudgedTs: Date.now() });
    return send(res, 200, { sent: true, humanUntil: Date.now() + 8 * 3600000 });
  }

  if (req.method === "GET" && path === "/admin/lead") {
    if (url.searchParams.get("secret") !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    const phone = normalizePhone(url.searchParams.get("phone"));
    const l = allLeads().find((x) => x.id === phone);
    if (!l) return send(res, 404, { error: "ליד לא נמצא" });
    return send(res, 200, {
      phone: l.id,
      name: l.name || "",
      persona: l.persona || "unknown",
      score: l.score || 0,
      status: l.status,
      seqStep: l.seqStep,
      source: l.source || "inbound",
      summary: l.summary || "",
      lastIntent: l.lastIntent || "",
      fireberryId: l.fireberryId || "",
      createdTs: l.createdTs || 0,
      lastInboundTs: l.lastInboundTs || 0,
      lastDripTs: l.lastDripTs || 0,
      humanUntil: l.humanUntil || 0,
      isStudent: !!studentStatus(l.id),
      history: l.history || [],
    });
  }

  // יצירת/רענון סיכום לליד (ללידים ישנים בלי סיכום)
  if (req.method === "POST" && path === "/admin/summarize") {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return send(res, 400, { error: "invalid json" });
    }
    if (body.secret !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    const phone = normalizePhone(body.phone);
    const l = allLeads().find((x) => x.id === phone);
    if (!l) return send(res, 404, { error: "ליד לא נמצא" });
    if (!l.history?.length) return send(res, 400, { error: "אין שיחה לסכם" });
    try {
      const summary = await summarizeLead(l.history, l);
      updateLead(phone, { summary });
      return send(res, 200, { summary });
    } catch (e) {
      return send(res, 500, { error: e.message });
    }
  }

  // עדכון סטטוס ליד ידני (תחזוקה)
  if (req.method === "POST" && path === "/admin/set-status") {
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "invalid json" }); }
    if (body.secret !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    const phone = normalizePhone(body.phone);
    const ok = ["in_sequence","active_chat","hot","cold","unsubscribed","student"].includes(body.status);
    if (!ok) return send(res, 400, { error: "סטטוס לא חוקי" });
    const l = allLeads().find((x) => x.id === phone);
    if (!l) return send(res, 404, { error: "ליד לא נמצא" });
    updateLead(phone, { status: body.status });
    return send(res, 200, { phone, status: body.status });
  }

  // ניקוי יומן הכשלים (אחרי טיפול)
  if (req.method === "POST" && path === "/admin/failures/clear") {
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "invalid json" }); }
    if (body.secret !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    clearFailures();
    return send(res, 200, { cleared: true });
  }

  // שמירת דוח סקירה שבועית (נכתב ע"י הסוכן המתוזמן)
  if (req.method === "POST" && path === "/admin/report") {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return send(res, 400, { error: "invalid json" });
    }
    if (body.secret !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    if (!body.text || body.text.length < 20) return send(res, 400, { error: "text חסר" });
    saveReport(String(body.text).slice(0, 8000));
    return send(res, 200, { saved: true });
  }

  // איפוס ליד (לבדיקות) — מוחק כדי שאפשר להתחיל רצף מחדש
  if (req.method === "POST" && path === "/admin/reset") {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return send(res, 400, { error: "invalid json" });
    }
    if (body.secret !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    const phone = normalizePhone(body.phone);
    const deleted = deleteLead(phone);
    return send(res, 200, { deleted, phone });
  }

  // השהיה/הפעלה של הבוט מרחוק (מוגן בסוד)
  if (req.method === "POST" && path === "/admin/pause") {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return send(res, 400, { error: "invalid json" });
    }
    if (body.secret !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    setPaused(!!body.paused);
    return send(res, 200, { paused: isPaused() });
  }

  // מעקב מסירה: כמה הודעות יוצאות מטא באמת מסרה בכל יום, ולמה נכשלו האחרות
  if (req.method === "GET" && path === "/admin/delivery") {
    if (url.searchParams.get("secret") !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    return send(res, 200, { delivery: getDelivery() });
  }

  // הקפאת מכירה יזומה (מקס, 16.11.2026). נועה ממשיכה לענות לכל מי שכותב
  // אליה; מה שנעצר הוא רק מה שהיא יוזמת: הודעת פתיחה, שלב חימום, תזכורת.
  // POST {days:14,reason:".."} להפעלה · POST {off:true} לשחרור מוקדם.
  // חובה תאריך סיום: הקפאה פתוחה הופכת להקפאה שנשכחה.
  if (path === "/admin/sales-freeze" && (req.method === "GET" || req.method === "POST")) {
    const secret = req.method === "GET" ? url.searchParams.get("secret") : null;
    let body = {};
    if (req.method === "POST") {
      try { body = JSON.parse((await readBody(req)) || "{}"); }
      catch { return send(res, 400, { error: "invalid json" }); }
    }
    if ((req.method === "GET" ? secret : body.secret) !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    if (req.method === "POST") {
      if (body.off) {
        setSalesFreeze(null);
        console.log("🔥 הקפאת המכירה שוחררה ידנית");
      } else {
        const days = Number(body.days || 0);
        if (!days || days < 1 || days > 90) return send(res, 400, { error: "days חייב להיות 1-90" });
        setSalesFreeze({
          until: Date.now() + days * 24 * 3600 * 1000,
          by: String(body.by || "").slice(0, 40),
          reason: String(body.reason || "").slice(0, 300),
          startedTs: Date.now(),
        });
        console.log(`🧊 הקפאת מכירה יזומה ל-${days} ימים`);
      }
    }
    const f = getSalesFreeze();
    const held = heldByFreezeLeads();
    return send(res, 200, {
      active: salesFreezeActive(),
      freeze: f,
      untilIso: f?.until ? new Date(f.until).toISOString() : null,
      heldLeads: held.length,
      leads: held.map((l) => ({
        phone: l.id, name: l.name || "", heldAt: new Date(l.heldByFreeze).toISOString(),
        fireberryId: l.fireberryId || "", status: l.status,
      })),
    });
  }

  // עדכון טוקן וואטסאפ מרחוק (מוגן בסוד) — מעדכן בלי לגעת ב-Render
  if (req.method === "POST" && path === "/admin/token") {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return send(res, 400, { error: "invalid json" });
    }
    if (body.secret !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    const updated = [];
    if (body.token && body.token.length >= 30) {
      setRuntimeToken(body.token);
      updated.push("whatsapp");
    }
    if (body.fireberryToken && body.fireberryToken.length >= 10) {
      setFireberryToken(body.fireberryToken);
      updated.push("fireberry");
    }
    if (body.alertPhone) {
      setAlertPhone(normalizePhone(body.alertPhone));
      updated.push("alertPhone");
    }
    // רוטציית מפתח Anthropic בלי Render: {anthropicKey:"sk-ant-..."}; {anthropicKey:""} חוזר למשתנה הסביבה
    if ("anthropicKey" in body) {
      if (body.anthropicKey && !/^sk-ant-/.test(body.anthropicKey)) return send(res, 400, { error: "מפתח לא תקין" });
      setRuntimeAnthropicKey(body.anthropicKey || "");
      updated.push("anthropicKey");
      console.log("🔑 מפתח Anthropic עודכן בזמן ריצה");
    }
    // פרוקסי המנוי של Jarvis: {llmProxy:{url,secret}} → הטוקנים יוצאים מהמנוי
    // של המכללה ולא ממפתח API בתשלום. {llmProxy:null} חוזר ל-API בתשלום.
    // ה-API בתשלום נשאר מוגדר ומשמש רשת ביטחון אוטומטית אם הפרוקסי נופל.
    if ("llmProxy" in body) {
      const p = body.llmProxy;
      if (p && !(p.url && p.secret)) return send(res, 400, { error: "llmProxy דורש url וגם secret" });
      if (p && !/^https:\/\//.test(p.url)) return send(res, 400, { error: "llmProxy.url חייב להיות https" });
      setRuntimeLlmProxy(p || null);
      updated.push(`llmProxy=${p ? "on" : "off"}`);
      console.log(p ? `🔗 פרוקסי מנוי הופעל → ${p.url}` : "🔗 פרוקסי מנוי כובה — חזרה ל-API בתשלום");
    }
    // החלפת מודל בזמן ריצה: {model:"claude-haiku-5-5"}; {model:""} חוזר ל-BOT_MODEL
    if ("model" in body) {
      if (body.model && !PRICES[body.model]) return send(res, 400, { error: "מודל לא מוכר", known: Object.keys(PRICES) });
      setRuntimeModel(body.model || "");
      updated.push(`model=${activeModel()}`);
      console.log(`🧠 מודל הוחלף → ${activeModel()}`);
    }
    // הקליטה הישירה ל-CRM החדש: {crmIntake:{key, url?}}; {crmIntake:null} מכבה (חזרה ל-CRM_INTAKE_KEY אם יש)
    if ("crmIntake" in body) {
      const c = body.crmIntake;
      if (c && !(typeof c.key === "string" && c.key.length >= 20)) return send(res, 400, { error: "crmIntake.key חסר או קצר" });
      if (c && c.url && !/^https:\/\//.test(c.url)) return send(res, 400, { error: "crmIntake.url חייב להיות https" });
      setRuntimeCrmIntake(c || null);
      updated.push(`crmIntake=${c ? "on" : "off"}`);
      console.log(c ? "🧾 מפתח הקליטה ל-CRM עודכן" : "🧾 הקליטה ל-CRM כובתה");
    }
    if (body.servicePhone) {
      setServicePhone(normalizePhone(body.servicePhone));
      updated.push("servicePhone");
    }
    if (body.groqToken && body.groqToken.length >= 10) {
      setGroqToken(body.groqToken);
      updated.push("groq");
    }
    if (!updated.length) return send(res, 400, { error: "לא סופק טוקן תקין" });
    return send(res, 200, { updated });
  }

  // בדיקת החיבור ל-CRM בלי ליד (קישור למפתח שלא קיים → 404 found:false = המפתח וההרשאה תקינים)
  if (req.method === "GET" && path === "/admin/crm-intake-test") {
    if (url.searchParams.get("secret") !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    return send(res, 200, await crmIntakeSelfTest());
  }

  // אימות webhook של Meta
  if (req.method === "GET" && path === "/whatsapp") {
    const v = verifyWebhook(url.searchParams);
    if (v.ok) {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(v.challenge);
    }
    return send(res, 403, { error: "verify token mismatch" });
  }

  // הודעות נכנסות מ-Meta
  if (req.method === "POST" && path === "/whatsapp") {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return send(res, 400, { error: "invalid json" });
    }
    // עונים ל-Meta מיד (200) ומעבדים ברקע — מונע retries כפולים
    send(res, 200, { received: true });
    // סטטוסי מסירה (נמסר / נקרא / נכשל + קוד השגיאה) — נספרים ליום
    for (const st of parseStatuses(body)) bumpDelivery(st.status, st.code, st.title);
    const messages = parseIncoming(body);
    for (const m of messages) {
      enqueueByPhone(m.from, () => processWhatsApp(m));
    }
    return;
  }

  // ליד מדף נחיתה של מבצע (בלאק פריידי 11.26 ואילך). נקרא מ-Pages Function עם הסוד, לא מהדפדפן.
  // אותו מסלול כמו לחיצה על כפתור קמפיין: כרטיס ב-CRM עם "הגיע ממבצע" (כולל ההעדפות), פנייה חוזרת,
  // דירוג חם, מנהל לקוח = תרפיית מימדים, והתראה לסמדר. הליד נשמר אצלנו בלי רצף חימום (seqStep 0).
  if (req.method === "POST" && path === "/lp/lead") {
    if (req.headers["x-bot-secret"] !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "invalid json" }); }
    const phone = normalizePhone(body.phone);
    if (!/^9725\d{8}$/.test(phone)) return send(res, 400, { error: "טלפון לא תקין" });
    const name = String(body.name || "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (name.length < 2) return send(res, 400, { error: "שם חסר" });
    // הגבלת קצב לפי IP (נגד ספאם שיציף את ה-CRM ואת סמדר)
    const ip = String(body.ip || "").slice(0, 64);
    const now = Date.now();
    if (ip) {
      const hits = (lpIpHits.get(ip) || []).filter((t) => now - t < 3600000);
      if (hits.length >= 6) return send(res, 429, { error: "יותר מדי ניסיונות" });
      hits.push(now); lpIpHits.set(ip, hits);
    }
    const tag = String(body.campaign || "בלאק פריידי 7900").slice(0, 40);
    // ערך קבוע ל"הגיע ממבצע" כדי שאפשר יהיה לסנן לפיו ב-CRM (מקס 23.11: "blackfriday"); ההעדפות נרשמות בהיסטוריה של הכרטיס
    const source = String(body.source || "").replace(/[^\w-]/g, "").slice(0, 40);
    const prefs = [body.time, body.format, body.payments ? `${body.payments} תש'` : "", body.intent]
      .map((x) => String(x || "").trim().slice(0, 30)).filter(Boolean).join(" | ");
    // בדיקת שרשרת מהדף (מפתח בדיקה ב-Cloudflare): לא נוגעים בלידים, ב-CRM או בהתראות
    if (body.dryRun === true) return send(res, 200, { ok: true, dryRun: true, phone, tag, prefs });
    const existed = allLeads().some((x) => x.id === phone);
    const before = getLead(phone, name); // ליד חדש נוצר עם seqStep 0 → לא נכנס לרצף החימום
    const dup = before.campaignVia === "landing" && before.campaignName === tag && now - (before.campaignTs || 0) < 6 * 3600000;
    updateLead(phone, {
      ...(name && !before.name ? { name } : {}),
      ...(existed ? {} : { source: "landing" }),
      status: before.status === "student" ? "student" : "hot",
      campaignTs: now, campaignName: tag, campaignVia: "landing", lpPrefs: prefs,
    });
    send(res, 200, { ok: true, duplicate: dup });
    if (dup) { console.log(`🖤 דף נחיתה (כפול, בלי התראה): ${name} ${phone}`); return; }
    pushAssistantTurn(phone, `[השאיר/ה פרטים בדף ${tag}: ${prefs || "בלי העדפות"}. יועץ לימודים אמור לחזור אליו/ה]`);
    const student = studentStatus(phone);
    console.log(`🖤 ליד מדף נחיתה "${tag}": ${name} ${phone} | ${prefs}${student ? " | תלמיד/ה קיים/ת" : ""}`);
    const notes = [prefs, String(body.notes || "").slice(0, 1800), body.callback ? `לחזור: ${String(body.callback).slice(0, 30)}` : ""].filter(Boolean).join(" || ");
    registerLeadEverywhere({ name, phone, sourceValue: source || `${tag} | ${prefs}`.slice(0, 120), ownerId: body.ownerId || TM_OWNER_ID,
      via: "landing", campaign: tag, form: tag, freeText: `השאיר/ה פרטים בדף ${tag}${notes ? ": " + notes : ""}`, utm: body.utm,
      landingPage: String(body.page || body.landing || "").slice(0, 200) || (source === "blackfriday" ? "https://cmtm.co.il/blackfriday/" : source || null) })
      .then((r) => {
        if (r?.accountId) {
          updateLead(phone, { fireberryId: r.accountId });
          if (source) logConversation(r.accountId, `השאיר/ה פרטים בדף ${tag}: ${prefs || "בלי העדפות"}`, "יועץ לימודים יחזור בהקדם", `דף נחיתה: ${tag}`).catch(() => {});
        }
        if (r && !r.ok && !r.skipped) logFailure({ phone, name, error: `lp/lead: CRM ${r.reason || "נכשל"}`, ts: Date.now() }); })
      .catch((e) => { console.error("[lp/lead]", e.message); logFailure({ phone, name, error: `lp/lead: ${e.message}`, ts: Date.now() }); });
    if (getAlertPhone()) {
      sendTemplate(getAlertPhone(), "hot_lead_alert", [
        `🖤 ${name}${student ? " (תלמיד/ה קיים/ת)" : ""}`,
        waToIsraeli(phone),
        `${tag} מדף הנחיתה: ${prefs}`.slice(0, 120),
      ]).catch(() => {});
    }
    return;
  }

  // רשימת הלידים מדפי נחיתה (לסמדר / לדוח) — ?secret=&format=csv&campaign=
  if (req.method === "GET" && path === "/admin/lp-leads") {
    if (url.searchParams.get("secret") !== config.webhookSecret) return send(res, 401, { error: "unauthorized" });
    const camp = url.searchParams.get("campaign") || "";
    const rows = allLeads().filter((x) => x.campaignVia === "landing" && (!camp || x.campaignName === camp))
      .sort((a, b) => (b.campaignTs || 0) - (a.campaignTs || 0))
      .map((x) => ({ name: x.name || "", phone: waToIsraeli(x.id), time: new Date(x.campaignTs).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" }), campaign: x.campaignName, prefs: x.lpPrefs || "", fireberryId: x.fireberryId || "", status: x.status }));
    if (url.searchParams.get("format") === "csv") {
      const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const csv = "﻿" + ["שם,טלפון,זמן,מבצע,העדפות,כרטיס,סטטוס", ...rows.map((r) => [r.name, r.phone, r.time, r.campaign, r.prefs, r.fireberryId, r.status].map(esc).join(","))].join("\n");
      res.writeHead(200, { "content-type": "text/csv; charset=utf-8" });
      return res.end(csv);
    }
    return send(res, 200, { count: rows.length, rows });
  }

  // כניסת ליד חדש לרצף החימום (טופס אתר / Fireberry / Make)
  if (req.method === "POST" && path === "/lead") {
    if (config.webhookSecret && req.headers["x-bot-secret"] !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    let body;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return send(res, 400, { error: "invalid json" });
    }
    // קולט גם מ-body (JSON) וגם מ-query string (telephone/firstname/accountid)
    const q = url.searchParams;
    const phone = normalizePhone(body.phone || q.get("phone") || q.get("telephone") || "");
    if (phone.length < 9 || phone.length > 13) return send(res, 400, { error: "טלפון לא תקין" });
    const name = body.name || q.get("name") || q.get("firstname") || "";
    const accId = body.accountId || body.fireberryId || q.get("accountId") || q.get("accountid") || "";
    const lead = enrollLead(phone, name, accId);
    if (lead.status === "unsubscribed") {
      return send(res, 200, { enrolled: false, phone, reason: "הליד ביקש הסרה בעבר" });
    }
    // ציות דיוור: אם ב-CRM מסומן "הוסר מרשימת דיוור" — לא משווקים אליו
    const opt = await isOptedOutByPhone(phone);
    if (opt.optedOut) {
      updateLead(phone, { status: "unsubscribed", fireberryId: opt.accountId || lead.fireberryId });
      console.log(`🚫 ${name || phone} מסומן "הוסר מרשימת דיוור" ב-CRM — לא נכנס לרצף`);
      return send(res, 200, { enrolled: false, phone, reason: "הוסר מרשימת דיוור ב-CRM" });
    }
    startSequence(lead).catch((e) => console.error("[lead] startSequence:", e.message));
    return send(res, 200, { enrolled: true, phone, name: lead.name });
  }

  // נקודת קצה גנרית (Make/Wizup/בדיקות)
  if (req.method === "POST" && path === "/webhook") {
    if (config.webhookSecret && req.headers["x-bot-secret"] !== config.webhookSecret) {
      return send(res, 401, { error: "unauthorized" });
    }
    let payload;
    try {
      payload = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return send(res, 400, { error: "invalid json" });
    }
    const lead = payload.lead || {};
    const incoming = payload.message || "";
    const history = Array.isArray(payload.history) ? payload.history : [];
    if (!incoming) return send(res, 400, { error: "message חסר" });
    try {
      const decision = await handleMessage(lead, history, incoming);
      const newScore = (lead.score ?? 0) + (decision.score_delta || 0);
      if (lead.id) {
        const fields = {
          wa_score: newScore,
          wa_persona: decision.persona,
          wa_last_reply: new Date().toISOString(),
        };
        if (decision.intent === "unsubscribe") fields.wa_status = "unsubscribed";
        else if (decision.handoff || newScore >= 70) fields.wa_status = "hot";
        else fields.wa_status = statusFromScore(newScore);
        if (decision.handoff) fields.wa_summary = decision.handoff_reason || "ליד חם";
        await fireberryUpdate(lead.id, fields);
      }
      return send(res, 200, {
        reply: decision.reply,
        persona: decision.persona,
        intent: decision.intent,
        new_score: newScore,
        handoff: decision.handoff,
        handoff_reason: decision.handoff_reason || "",
        status: lead.id
          ? decision.intent === "unsubscribe"
            ? "unsubscribed"
            : decision.handoff || newScore >= 70
            ? "hot"
            : statusFromScore(newScore)
          : undefined,
      });
    } catch (err) {
      console.error("[webhook] error:", err.message);
      return send(res, 500, { error: "bot failed", detail: err.message });
    }
  }

  return send(res, 404, { error: "not found" });
});

server.listen(config.port, () => {
  console.log(
    `🤖 בוט נועה רץ על http://localhost:${config.port}  (מודל: ${
      activeAnthropicKey() ? "LIVE" : "MOCK"
    } · WhatsApp: ${config.whatsapp.phoneNumberId ? "מחובר" : "לא מוגדר"})`
  );
  console.log("   GET /health · GET|POST /whatsapp · POST /webhook · POST /lead");
  startDripScheduler();
});
