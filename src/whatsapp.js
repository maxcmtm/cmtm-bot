// חיבור ישיר ל-Meta WhatsApp Cloud API — אימות webhook, פענוח הודעות, ושליחה.
import { config } from "./config.js";
import { getRuntimeToken, getGroqToken } from "./store.js";

const GRAPH = "https://graph.facebook.com/v21.0";

// NOA2CRM (07.12.2026): מאזין לכל שליחה מוצלחת (טקסט ותבנית) - server.js מחבר אותו לרישום ההודעה בכרטיס ב-CRM.
// מקבל {to, kind: "text"|"template", text?, template?, params?, id (wamid), by?}. תקלה במאזין לא נוגעת בשליחה.
let sentListener = null;
export function onSent(fn) { sentListener = fn; }
function notifySent(info) {
  try { sentListener?.(info); } catch (e) { console.error("[whatsapp] onSent:", e.message); }
}
// מזהה ההודעה שמטא מחזירה (wamid) - כדי שאותה הודעה לא תירשם פעמיים
async function sentId(res) {
  try { return (await res.json())?.messages?.[0]?.id || ""; } catch { return ""; }
}

// הטוקן הפעיל: עדכון בזמן ריצה גובר על משתנה הסביבה
export function activeToken() {
  return getRuntimeToken() || config.whatsapp.token;
}

// אימות ה-webhook מול Meta (הקריאה הראשונה כשמגדירים את הכתובת)
export function verifyWebhook(query) {
  const mode = query.get("hub.mode");
  const token = query.get("hub.verify_token");
  const challenge = query.get("hub.challenge");
  if (mode === "subscribe" && token === config.whatsapp.verifyToken) {
    return { ok: true, challenge };
  }
  return { ok: false };
}

// פענוח גוף ה-webhook של Meta → רשימת הודעות {from, name, text, id, type}
export function parseIncoming(body) {
  const out = [];
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const nameByWa = {};
      for (const c of value.contacts || []) nameByWa[c.wa_id] = c.profile?.name;
      for (const m of value.messages || []) {
        // בחירה מתפריט (list/button של WizUp) — נשמר הכיתוב שנבחר, הסוג נשאר interactive
        const interactiveText = m.type === "interactive"
          ? m.interactive?.list_reply?.title || m.interactive?.button_reply?.title || ""
          : "";
        // לחיצה על כפתור מהיר בתבנית — מתנהג כטקסט רגיל
        const isButton = m.type === "button";
        out.push({
          from: m.from,
          name: nameByWa[m.from] || "",
          id: m.id,
          type: isButton ? "text" : m.type,
          text: m.type === "text" ? m.text?.body || "" : isButton ? m.button?.text || "" : interactiveText,
          audioId: m.type === "audio" ? m.audio?.id || "" : "",
          ts: Number(m.timestamp) > 0 ? Number(m.timestamp) * 1000 : Date.now(), // NOA2CRM: זמן ההודעה אצל וואטסאפ
          caption: m[m.type]?.caption || "", // NOA2CRM: הכיתוב של תמונה/וידאו/מסמך (לכרטיס ב-CRM)
          emoji: m.type === "reaction" ? m.reaction?.emoji || "" : "",
        });
      }
    }
  }
  return out;
}

// סטטוסי מסירה שמטא שולחת על כל הודעה יוצאת (sent / delivered / read / failed).
// שליחה שחוזרת 200 עדיין יכולה להיכשל בדרך לטלפון; הסיבה מגיעה רק כאן, בקוד השגיאה.
export function parseStatuses(body) {
  const out = [];
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      for (const s of change.value?.statuses || []) {
        const e = (s.errors || [])[0] || {};
        out.push({
          id: s.id || "",
          status: s.status || "",
          to: s.recipient_id || "",
          code: e.code || 0,
          title: e.title || e.message || "",
        });
      }
    }
  }
  return out;
}

// דירוג איכות המספר אצל מטא: GREEN / YELLOW / RED / UNKNOWN
export async function getNumberQuality() {
  if (!activeToken() || !config.whatsapp.phoneNumberId) return "UNKNOWN";
  try {
    const r = await fetch(`${GRAPH}/${config.whatsapp.phoneNumberId}?fields=quality_rating`, {
      headers: { authorization: `Bearer ${activeToken()}` },
    });
    if (!r.ok) return "UNKNOWN";
    return (await r.json())?.quality_rating || "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

// שליחת תבנית מאושרת (Marketing) ללקוח. params = מערך ערכים ל-{{1}}, {{2}}...
export async function sendTemplate(to, templateName, params = []) {
  if (!activeToken() || !config.whatsapp.phoneNumberId) {
    console.log(`[whatsapp:DRY] תבנית ${templateName} → ${to} (${params.join(",")})`);
    return { dryRun: true };
  }
  const components = params.length
    ? [{ type: "body", parameters: params.map((t) => ({ type: "text", text: String(t) })) }]
    : [];
  const res = await fetch(`${GRAPH}/${config.whatsapp.phoneNumberId}/messages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${activeToken()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: { name: templateName, language: { code: "he" }, components },
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    console.error(`[whatsapp] template ${templateName} → ${res.status}: ${t}`);
    return { ok: false, status: res.status };
  }
  const id = await sentId(res);
  notifySent({ to, kind: "template", template: templateName, params, id });
  return { ok: true, id };
}

// הורדת מדיה (הודעה קולית וכו') מ-Meta: קודם מקבלים URL זמני, ואז את הקובץ עצמו
export async function downloadMedia(mediaId) {
  try {
    const meta = await fetch(`${GRAPH}/${mediaId}`, {
      headers: { authorization: `Bearer ${activeToken()}` },
    });
    if (!meta.ok) return null;
    const { url, mime_type } = await meta.json();
    const bin = await fetch(url, { headers: { authorization: `Bearer ${activeToken()}` } });
    if (!bin.ok) return null;
    return { buffer: Buffer.from(await bin.arrayBuffer()), mime: mime_type || "audio/ogg" };
  } catch (e) {
    console.error("[whatsapp] downloadMedia:", e.message);
    return null;
  }
}

// תמלול הודעה קולית בעברית (Whisper). תומך גם ב-OpenAI (מפתח sk-...) וגם ב-Groq (gsk_...).
export async function transcribeAudio(buffer, mime) {
  const gk = getGroqToken() || config.groqKey;
  if (!gk) return null;
  const isOpenAI = gk.startsWith("sk-");
  const endpoint = isOpenAI
    ? "https://api.openai.com/v1/audio/transcriptions"
    : "https://api.groq.com/openai/v1/audio/transcriptions";
  try {
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: mime }), "voice.ogg");
    form.append("model", isOpenAI ? "whisper-1" : "whisper-large-v3");
    form.append("language", "he");
    const r = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${gk}` },
      body: form,
    });
    if (!r.ok) {
      console.error(`[transcribe] ${r.status}: ${(await r.text()).slice(0, 120)}`);
      return null;
    }
    const text = (await r.json()).text?.trim();
    return text || null;
  } catch (e) {
    console.error("[transcribe]", e.message);
    return null;
  }
}

// חיווי "מקליד..." + סימון ההודעה כנקראה. נמשך עד ~25 שניות או עד שליחת תשובה.
export async function sendTypingIndicator(messageId) {
  if (!activeToken() || !config.whatsapp.phoneNumberId || !messageId) return;
  try {
    await fetch(`${GRAPH}/${config.whatsapp.phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${activeToken()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        status: "read",
        message_id: messageId,
        typing_indicator: { type: "text" },
      }),
    });
  } catch {
    /* לא קריטי אם נכשל */
  }
}

// שליחת הודעת טקסט (session) ללקוח דרך Meta. יבש אם אין טוקן.
// opts.by = "staff": נשלח מהדאשבורד / מאוטומציה ולא מנועה (נרשם בכרטיס עם "[מזכירות]")
export async function sendText(to, text, opts = {}) {
  if (!activeToken() || !config.whatsapp.phoneNumberId) {
    console.log(`[whatsapp:DRY] → ${to}: ${text}`);
    return { dryRun: true };
  }
  const res = await fetch(`${GRAPH}/${config.whatsapp.phoneNumberId}/messages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${activeToken()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "text",
      text: { preview_url: false, body: text },
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    console.error(`[whatsapp] send ${res.status}: ${t}`);
    return { ok: false, status: res.status };
  }
  const id = await sentId(res);
  notifySent({ to, kind: "text", text, id, by: opts.by || "" });
  return { ok: true, id };
}
