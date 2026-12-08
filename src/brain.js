// המוח: לוקח הקשר ליד + הודעה נכנסת → מחזיר החלטה מלאה
// כולל גרדריילים דטרמיניסטיים שלא תלויים במודל (הסרה, רשת ביטחון למחיר)
import { askClaude } from "./claude.js";
import { isUnsubscribeText } from "./automation-skip.js";

const HUMAN_WORDS = ["נציג", "יועצת", "לדבר עם בנאדם", "אדם אמיתי", "טלפון איתי"];

// זיהוי בקשת הסרה — חייב לעבוד גם אם המודל מפספס.
// מילה/ביטוי שלם בלבד: "הסר בבקשה" כן, "הסרטון לא נפתח" לא (זה היה באג אמיתי).
function isUnsubscribe(text) {
  return isUnsubscribeText(text);
}

// מחירי מבצע שפורסמו בתפוצה (מותר לנקוב בהם עד תאריך התפוגה, ורק בהם)
// בלאק פריידי 11.26: שנה א' 7,900 במקום 10,400 (חיסכון 2,500), עד 27.11 14:00 → פג ב-28.11
const PROMO_AMOUNTS = [
  { amounts: [1800], until: Date.parse("2026-12-11T15:00:00+02:00") }, // מענק 1800: תפוצה 9.12 9:00, בתוקף 48 שעות (עד 11.12 9:00) + 6 שעות מרווח
  { amounts: [7900, 10400, 2500], until: Date.parse("2026-11-27T20:00:00+02:00") }, // בלאק פריידי: סבב 1 נגמר 25.11 10:00; נפתח מחדש 26.11 ("שעות אחרונות"), נגמר שישי 27.11 14:00 + 6 שעות מרווח
];
function isActivePromoAmount(num, now = Date.now()) {
  return PROMO_AMOUNTS.some((p) => now < p.until && p.amounts.includes(num));
}

// רשת ביטחון: לתפוס אם המודל בטעות נקב במחיר שנה א' (₪ ליד מספר 3-5 ספרות)
// חריג: סכומי סבסוד/מימון/מלגה (למשל "סבסוד עד 5,500 ₪ למילואים") מותרים — הם לא מחיר הקורס
export function mentionsYearOnePrice(text, now = Date.now()) {
  if (!text) return false;
  const re = /(\d[\d,]{2,})\s*(₪|שקל|ש"ח|שח)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const num = Number(m[1].replace(/[^\d]/g, ""));
    if (num < 1000) continue; // 200-400 (מחיר טיפול) ו-400 (דמי הרשמה) מותרים
    if (isActivePromoAmount(num, now)) continue; // מחיר מבצע שפורסם בתפוצה ועדיין בתוקף
    const ctx = text.slice(Math.max(0, m.index - 50), m.index + m[0].length + 30);
    if (/סבסוד|מימון|מלגה|קרן|החזר/.test(ctx)) continue; // סכום הטבה, לא מחיר קורס
    return true;
  }
  return false;
}

const PRICE_FALLBACK =
  "מבין/ה אותך לגמרי שחשוב לדעת 🙂 הצעת המחיר נבנית אישית בשיחת התאמה קצרה עם יועצת לימודים — בלי לחץ ובלי התחייבות, בודקים יחד מה מתאים לך. רוצה שאתאם לך שיחה?";

const UNSUB_REPLY =
  "הסרנו אותך מרשימת התפוצה ולא יישלחו אליך עוד הודעות 🙂 אפשר תמיד לחזור ולכתוב לנו כאן.";

// הודעת סיום קצרה ("תודה", "🙏", "סבבה") אחרי שנועה כבר נפרדה — לא עונים שוב.
// חוסך קריאת מודל מלאה על כל "תודה", ומונע "בשמחה 🙂" שחוזר 3 פעמים.
const ACK_RE = /^(תודה( רבה)?( רבה)?|תודה לך|תודה גדולה|סבבה|מעולה|מהמם|אחלה|יופי|ביי( ביי)?|לילה טוב|יום טוב|שבת שלום|בסדר|אוקיי?|אוקי|👍|🙏|❤️|💕|🙂|😊|❤)[\s!.🙏❤️💕👍🙂😊🌸🌺❣️]*$/;
function isAckAfterClosing(text, history) {
  const t = (text || "").trim();
  if (!ACK_RE.test(t)) return false;
  const lastBot = [...(history || [])].reverse().find((m) => m.role === "assistant");
  if (!lastBot) return false;
  const c = (lastBot.content || "").trim();
  // התשובה הקודמת של נועה הייתה סיום בלי שאלה פתוחה
  return c.length <= 140 && !c.includes("?") && !c.startsWith("[");
}

// לולאת הודעות חוזרות (משיבונים אוטומטיים של עסקים): אותה הודעה שוב ושוב.
// פעם שנייה — תשובה קצרה קבועה. פעם שלישית ומעלה — שתיקה (לא עונים בכלל).
function repeatCount(text, history) {
  const t = (text || "").trim();
  if (t.length < 8) return 0; // "תודה"/"טוב" קצרים לא נחשבים לולאה
  return (history || []).filter((m) => m.role === "user" && (m.content || "").trim() === t).length;
}

// זיהוי מחפשי עבודה (מודעת דרושים מפנה למספר הזה) — תשובה קבועה, בלי מודל.
// רק בתחילת שיחה ורק על ביטויים חד-משמעיים, כדי לא לפגוע בליד אמיתי ששואל על תעסוקה אחרי הלימודים.
const JOB_WORDS = [
  "קורות חיים", 'קו"ח', "קוח שלי", "מחפש עבודה", "מחפשת עבודה",
  "לגבי המשרה", "בנוגע למשרה", "על המשרה", "הגשתי מועמדות",
  "מודעת הדרושים", "מודעת דרושים", "ראיון עבודה", "התפנתה משרה", "יש משרה",
];
const JOB_REPLY =
  "היי 🙂 המספר הזה נותן מידע על לימודים במכללת תרפיית מימדים. אם פנית בנוגע למשרה, אפשר לשלוח קורות חיים למייל office@cmtm.co.il והצוות המתאים יחזור אליך. בהצלחה!";
function isJobSeeker(text, history) {
  if (history && history.length > 2) return false; // שיחה מתקדמת — לא מסננים
  const t = text || "";
  return JOB_WORDS.some((w) => t.includes(w));
}

// זיהוי אישור/ביטול הגעה (תזכורות יום פתוח, כולל כפתורי התבניות: "אישור הגעה", "כן, מגיע/ה", "מאשר/ת הגעה",
// "מגיע", "לא מגיע/ה", "אגיע בפעם אחרת"). תשובה קבועה, בלי AI. הרשימה נשמרת על הליד (confirmedTs/declinedTs).
const ATT_TRIM = /^[\s!.,🙂😊👍❤️💜🙏✨]+|[\s!.,🙂😊👍❤️💜🙏✨]+$/g;
const CONFIRM_RE = /^(כן[,!\s]*)?(אני\s+|אנחנו\s+|בעז"ה\s+|בע"ה\s+|בשמחה\s+)*(מאשר(ת|ים)?(\/ת)?(\s+הגעה)?|אישור\s+הגעה|אגיע|מגיע(ה|ים)?(\/ה)?|נגיע|באה?|אהיה(\s+שם)?|נתראה(\s+שם)?|אני\s+רוצה\s+להגיע|שומרים\s+מקום|בשמחה|בטח|כן)(\s+(בעז"ה|בע"ה|בשמחה|מחר|היום|בערב|שם))*$/;
const DECLINE_RE = /^(לצערי[,\s]*)?(לא\s*(מגיע(ה|ים)?(\/ה)?|אגיע|נגיע|(אוכל|יכול(ה)?|אצליח)(\s+להגיע)?|מתאים(\s+לי)?|הפעם)|אגיע\s+(בפעם\s+אחרת|ביום\s+אחר)|בפעם\s+אחרת|יום\s+אחר|מועד\s+אחר|לא\s+הפעם|לא)(\s+(הפעם|מחר|היום|לצערי|תודה))*$/;
// "כן"/"לא"/"בטח"/"בשמחה" לבד הם אישור הגעה רק כשההודעה הקודמת של נועה הייתה תבנית/תזכורת של אירוע
// (או שאין היסטוריה בכלל — תפוצה שנשלחה מ-WizUp). אחרת "כן" הוא תשובה לשאלה של נועה ("שאתאם לך שיחה?").
const GENERIC_RE = /^(כן|לא|בטח|בשמחה|לצערי לא|כן בשמחה|כן בטח)$/;
const EVENT_CTX_RE = /openday|open_day|open_confirm|arrive|confirm|יום פתוח|הגעה|תזכורת|מפגש/i;
export function detectAttendance(text, history = []) {
  const t = (text || "").replace(ATT_TRIM, "").trim();
  if (!t || t.length > 40) return null;
  if (GENERIC_RE.test(t)) {
    const lastBot = [...(history || [])].reverse().find((m) => m.role === "assistant")?.content || "";
    const eventContext = !lastBot || (lastBot.startsWith("[") && EVENT_CTX_RE.test(lastBot));
    if (!eventContext) return null;
  }
  if (DECLINE_RE.test(t)) return "no";
  if (CONFIRM_RE.test(t)) return "yes";
  return null;
}
const CONFIRM_REPLY = "תודה! רשמנו את אישור ההגעה, נתראה ביום הפתוח 🙂";
const DECLINE_REPLY = "תודה שעדכנת 🙂 נשמח לראותך בפעם הבאה.";

/**
 * @param {object} lead - { name, persona, score, ... }
 * @param {Array<{role,content}>} history - שיחה קודמת (אופציונלי)
 * @param {string} incoming - ההודעה החדשה מהליד
 * @returns {Promise<object>} החלטה: reply, persona, intent, score_delta, handoff, ...
 */
// מנקה קווים מפרידים (—, –, --) שנשמעים "רובוטיים" → פסיק, לטון אנושי
function humanizeDashes(text) {
  if (!text) return text;
  text = text.replace(/(\d)\s*[—–]\s*(\d)/g, "$1-$2"); // טווחי מספרים: מקף רגיל
  text = text.replace(/\s*[—–]\s*/g, ", "); // קו מפריד → פסיק
  text = text.replace(/\s*--+\s*/g, ", ");
  text = text.replace(/,\s*,/g, ",").replace(/[ \t]{2,}/g, " ");
  return text;
}

// רישום בקמפיין ("אני רוצה להרשם" אחרי תפוצת מבצע): כפתור או משפט קצר שמביע רצון להירשם.
// לא "איך נרשמים?" (שאלה) ולא "נרשמתי כבר" (עבר) — אלה לנועה.
const REGISTER_RE = /(רוצה|מעוניין|מעוניינת|מעוניינים|מעונין|מעונינת|אשמח|בא לי|אני בפנים|מוכן|מוכנה|מוכנים)\s*(ל|לה)?(הרשם|הירשם|הירשמ|הרשמה|להצטרף|להתחיל)|^(ל|לה)?(הרשם|הירשם|הרשמה)(\s+בבקשה)?$|^אני רוצה להרשם|שמרו לי מקום|שריון מקום|לשמור (לי )?מקום|תשמרו לי מקום|^אני (מוכן|מוכנה|בפנים|איתכם)$|שמרו לי את ה(הטבה|מלגה|מענק|מקום)|לשמור (לי )?את ה(הטבה|מלגה|מענק|מקום)|רוצה את ה(הטבה|מלגה|מענק)|תשמרו לי את ה(הטבה|מלגה|מענק|מקום)/;
export function detectRegistration(text) {
  const t = (text || "").replace(ATT_TRIM, "").trim();
  if (!t || t.length > 60 || t.includes("?")) return false;
  if (/^(איך|מה|כמה|מתי|האם)/.test(t)) return false; // שאלות
  if (/נרשמתי|כבר רשומ|לא רוצה|לא מעוניינ/.test(t)) return false;
  return REGISTER_RE.test(t);
}

// לחיצה על כפתור של קמפיין: התאמה מדויקת לטקסט הכפתור (אחרי ניקוי פיסוק/אימוג'י בקצוות).
// כך כפתור חדש עובד מהרגע שהוגדר בקמפיין, בלי לגעת ב-REGISTER_RE ובלי לחכות לפריסה.
export function matchesCampaignButton(text, buttons) {
  if (!buttons || !buttons.length) return false;
  const norm = (x) => (x || "").replace(ATT_TRIM, "").replace(/\s+/g, " ").trim();
  const t = norm(text);
  return !!t && buttons.some((b) => norm(b) === t);
}

export async function handleMessage(lead, history, incoming, askFn = askClaude, opts = {}) {
  // גרדרייל קמפיין: מצב מבצע פעיל + "אני רוצה להרשם" → תשובה קבועה, ליד חם, רישום ב-CRM (ב-server)
  if (opts.campaign && (matchesCampaignButton(incoming, opts.campaign.buttons) || detectRegistration(incoming))) {
    return {
      reply: opts.campaign.reply || "מעולה! רשמנו אותך להטבה 🙂 יועצת לימודים תחזור אליך בהקדם לסיום ההרשמה.",
      persona: lead.persona || "unknown",
      intent: "buying_signal",
      score_delta: 40,
      handoff: true,
      handoff_reason: `${opts.campaign.name}: רוצה להירשם`,
      lead_summary: `ענה/תה לתפוצת "${opts.campaign.name}" שרוצה להירשם.`,
      _guardrail: "campaign_register",
    };
  }
  // גרדרייל 0: אישור/ביטול הגעה לאירוע — תשובה קבועה, בלי מודל (הרשימה נשמרת ב-server על הליד)
  const attendance = detectAttendance(incoming, history);
  if (attendance) {
    return {
      reply: attendance === "yes" ? CONFIRM_REPLY : DECLINE_REPLY,
      persona: lead.persona || "unknown",
      intent: "smalltalk",
      score_delta: 0,
      handoff: false,
      handoff_reason: "",
      _guardrail: attendance === "yes" ? "event_confirm" : "event_decline",
    };
  }

  // גרדרייל 0.2: "תודה" אחרי פרידה — שקט (השיחה כבר הסתיימה יפה)
  if (isAckAfterClosing(incoming, history)) {
    return { reply: null, persona: lead.persona || "unknown", intent: "smalltalk",
      score_delta: 0, handoff: false, handoff_reason: "", _guardrail: "ack_closing", _silent: true };
  }

  // גרדרייל 0.3: הודעה זהה שחוזרת (משיבון אוטומטי) — לא שורפים קריאות מודל על לולאה
  const repeats = repeatCount(incoming, history);
  if (repeats >= 2) {
    return { reply: null, persona: lead.persona || "unknown", intent: "smalltalk",
      score_delta: 0, handoff: false, handoff_reason: "", _guardrail: "repeat_loop", _silent: true };
  }
  if (repeats === 1) {
    return {
      reply: "נראה שההודעה נשלחה שוב אוטומטית 🙂 אם יש שאלה אמיתית, אני כאן!",
      persona: lead.persona || "unknown", intent: "smalltalk",
      score_delta: 0, handoff: false, handoff_reason: "", _guardrail: "repeat_loop",
    };
  }

  // גרדרייל 0.5: מחפש עבודה — תשובה קבועה, בלי מודל (חוסך קריאות Sonnet על קהל לא רלוונטי)
  if (isJobSeeker(incoming, history)) {
    return {
      reply: JOB_REPLY,
      persona: lead.persona || "unknown",
      intent: "smalltalk",
      score_delta: 0,
      handoff: false,
      handoff_reason: "",
      _guardrail: "job_seeker",
    };
  }

  // גרדרייל 1: הסרה — דטרמיניסטי, לא שולחים בכלל למודל
  if (isUnsubscribe(incoming)) {
    return {
      reply: UNSUB_REPLY,
      persona: lead.persona || "unknown",
      intent: "unsubscribe",
      score_delta: -100,
      handoff: false,
      handoff_reason: "",
      _guardrail: "unsubscribe",
    };
  }

  // בניית רשימת ההודעות למודל. שורת הקשר ראשונה עם פרטי הליד.
  const context = opts.student
    ? `⚠️ זהו/זוהי תלמיד/ה קיים/ת של המכללה (סטטוס ב-CRM: ${opts.student}). מצב שירות: ענה/י לפי הסעיף "מצב שירות לתלמידים קיימים". בלי שיווק, בלי שיעור מבוא, בלי שיחת התאמה. שם=${lead.name || "לא ידוע"}.${opts.studentInfo ? "\n" + opts.studentInfo + "\n(מותר לצטט מהנתונים האלה: קורס, מחזור, מרצה, תאריך פתיחה, יום ושעה. על יתרות/חובות — להפנות למזכירות.)" : ""}`
    : `פרטי הליד: שם=${lead.name || "לא ידוע"}, פרסונה=${lead.persona || "unknown"}, ציון חום=${lead.score ?? 0}.`;

  const messages = [];
  if (history && history.length) {
    messages.push(...history);
  }
  messages.push({ role: "user", content: `${context}\n\nהודעת הליד: ${incoming}` });

  let result = await askFn(messages);

  // גרדרייל 2: רשת ביטחון למחיר — אם המודל נקב במחיר לימוד, מחליפים תשובה
  if (mentionsYearOnePrice(result.reply)) {
    result.reply = PRICE_FALLBACK;
    result.intent = "buying_signal";
    result.handoff = true;
    result.handoff_reason = "שאלת מחיר — נדרשת יועצת (המודל ניסה לנקוב מחיר, נחסם)";
    result._guardrail = "price_scrubbed";
  }

  // גרדרייל 3: מילת "נציג" מפורשת → להבטיח handoff גם אם המודל פספס
  if (HUMAN_WORDS.some((w) => (incoming || "").includes(w))) {
    result.handoff = true;
    result.intent = result.intent === "unsubscribe" ? result.intent : "request_human";
    if (!result.handoff_reason) result.handoff_reason = "הליד ביקש לדבר עם נציג";
  }

  // ניקוי טון דטרמיניסטי לפני שליחה: קווים, הבטחות זמן, שם פרטי חוזר, מספר ישן
  result.reply = humanizeTone(result.reply, lead, history);
  return result;
}

// הבטחות זמן שהמודל ממשיך לייצר למרות הפרומפט (סקירה 11/10: 18 מקרים של "עוד היום") → "בהקדם"
// (\b לא עובד עם עברית ב-JS → גבולות מילה ידניים)
const TIME_PROMISE_RE = /(?<![א-ת])(עוד היום|היום עוד|תוך (?:חצי |כמה )?(?:שעה|שעות|דקות)|בדקות הקרובות|בשעות הקרובות|עוד מעט|בקרוב מאוד)(?![א-ת])/g;
// המספר הישן של השירות (052-288-4221) יוצא משימוש — המזכירות היא 8752* / 077-412-1443
const OLD_SERVICE_NUMBER_RE = /0?52[-\s]?288[-\s]?4221/g;

export function humanizeTone(text, lead = {}, history = []) {
  if (!text) return text;
  text = humanizeDashes(text);
  text = text.replace(TIME_PROMISE_RE, "בהקדם").replace(/בהקדם בהקדם/g, "בהקדם");
  text = text.replace(OLD_SERVICE_NUMBER_RE, "077-412-1443");
  text = stripRepeatedName(text, lead, history);
  return text;
}

// שם פרטי: פעם אחת בשיחה. אם נועה כבר פנתה בשם בתור קודם, מסירים פנייה בשם מהתשובה הנוכחית.
// מסירים רק צורות פנייה (בתחילת משפט, אחרי פסיק, לפני פסיק/אימוג'י), לא שם שמופיע בתוך משפט.
export function stripRepeatedName(text, lead = {}, history = []) {
  const first = (lead.name || "").trim().split(/\s+/)[0];
  if (!first || first.length < 2 || !/^[א-ת]+$/.test(first)) return text; // רק שמות בעברית, בלי אימוג'י/לטינית
  if (!text.includes(first)) return text;
  const usedBefore = (history || []).some((m) => m.role === "assistant" && !(m.content || "").startsWith("[") && (m.content || "").includes(first));
  if (!usedBefore) {
    // גם בתוך תשובה אחת: לא יותר מפעם אחת
    let n = 0;
    return text.replace(new RegExp(`(^|[\\s,])${first}(?=[\\s,!.🙂😊]|$)`, "g"), (m, pre) => (++n === 1 ? m : pre === "," ? "" : pre.trimEnd()));
  }
  let t = text;
  t = t.replace(new RegExp(`^${first},?\\s+`, "gm"), ""); // "תניא, אני..." בתחילת שורה
  t = t.replace(new RegExp(`(היי|שלום|בוקר טוב|ערב טוב|תודה|מעולה|מצוין|קיבלתי|בכיף|בשמחה|בהצלחה)\\s+${first}(?=[\\s,!.🙂😊]|$)`, "g"), "$1"); // "היי תניא"
  t = t.replace(new RegExp(`,\\s*${first}(?=[\\s,!.🙂😊]|$)`, "g"), ""); // "מעולה, תניא 🙂"
  t = t.replace(new RegExp(`\\s+${first}\\s*(?=[!.🙂😊])`, "g"), ""); // "בהצלחה תניא!"
  return t.replace(/[ \t]{2,}/g, " ").replace(/\s+([,!.])/g, "$1");
}
