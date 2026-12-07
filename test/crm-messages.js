// NOA2CRM (מקס 07.12.2026): כל הודעה בין נועה לליד נכנסת לכרטיס ב-CRM (POST /api/v1/whatsapp).
// בדיקה בלי רשת - fetch מוחלף, שום דבר לא יוצא. התיקייה של הנתונים זמנית (לא נוגעת ב-data/).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "noa2crm-"));
process.env.CRM_INTAKE_KEY = "test-only-not-a-key";
delete process.env.CRM_WHATSAPP_URL;
delete process.env.CRM_INTAKE_URL;
delete process.env.WHATSAPP_TOKEN;
delete process.env.WHATSAPP_PHONE_NUMBER_ID;
process.env.ADMIN_PHONE = "972500000001";

const { crmLogInbound, crmLogSent, crmMessagesStatus, crmMessagesUrl, phoneForms, inboundText, crmMessagesRetryTick, _test } =
  await import("../src/crm-messages.js");
const { intakeHooks } = await import("../src/crm-intake.js");
const { getCrmMsgRetry, setCrmMsgRetry, setAlertPhone } = await import("../src/store.js");
const { parseIncoming, sendText, sendTemplate, onSent } = await import("../src/whatsapp.js");

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); } else { fail++; console.log(`  ❌ ${name} ${detail ? "— " + detail : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async () => { await sleep(15); for (let i = 0; i < 300 && _test.busy(); i++) await sleep(5); await sleep(15); };

// CRM מדומה: answer(body) מחליט מה לענות
let calls = [];
let answer = () => ({ status: 201, body: { id: "1", created: true } });
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  calls.push({ url, body, headers: opts.headers });
  const a = await answer(body);
  if (a.throw) throw new Error(a.throw);
  return { status: a.status, json: async () => a.body || {} };
};
const reset = () => {
  calls = []; setCrmMsgRetry([]); _test.noCard.clear(); _test.nudgedAt.clear(); _test.resetPause();
  answer = () => ({ status: 201, body: { id: "1", created: true } });
};

console.log("💬 NOA2CRM - כתובת וצורות טלפון");
check("default URL = the CRM whatsapp endpoint", crmMessagesUrl() === "https://portal.cmtm.co.il/api/v1/whatsapp", crmMessagesUrl());
check("phone forms: 05 / without 0 / 972", JSON.stringify(phoneForms("972521234567")) === JSON.stringify(["0521234567", "521234567", "972521234567"]));
check("phone forms: a foreign number stays as is", JSON.stringify(phoneForms("447700900123")) === JSON.stringify(["447700900123"]));
check("inbound text: menu choice / picture / caption / reaction",
  inboundText({ type: "interactive", text: "פרטים" }) === "[בחירה מתפריט] פרטים" && inboundText({ type: "image" }) === "[תמונה]" &&
  inboundText({ type: "image", caption: "התעודה שלי" }) === "[תמונה] התעודה שלי" && inboundText({ type: "reaction", emoji: "👍" }) === "[תגובה 👍]");

console.log("📩 הודעה נכנסת");
reset();
crmLogInbound({ from: "972521234567", id: "wamid.IN1", type: "text", text: "כמה עולה הקורס?", ts: Date.UTC(2026, 11, 7, 12, 0, 0) });
await settle();
let b = calls[0]?.body || {};
check("one call to /api/v1/whatsapp with the key", calls.length === 1 && calls[0].url.endsWith("/api/v1/whatsapp") && calls[0].headers["x-api-key"] === "test-only-not-a-key");
check("inbound, source noa, the WhatsApp message id", b.direction === "inbound" && b.source === "noa" && b.external_message_id === "wamid.IN1");
check("Israeli phone + the lead's words + WhatsApp's time", b.phone === "0521234567" && b.body === "כמה עולה הקורס?" && b.occurred_at === "2026-12-07T12:00:00.000Z");
check("nothing waits", getCrmMsgRetry().length === 0);

reset();
crmLogInbound({ from: "972521234567", id: "retry.x", type: "text", text: "שוב", _retry: true });
await settle();
check("Noa's own retry of a message is not logged twice", calls.length === 0);

console.log("💾 נשמר לפני הניסיון הראשון");
reset();
let release;
answer = () => new Promise((r) => { release = () => r({ status: 201, body: { id: "2", created: true } }); });
crmLogInbound({ from: "972521234567", id: "wamid.SAVED", type: "text", text: "רגע" });
crmLogInbound({ from: "972521234567", id: "wamid.SAVED", type: "text", text: "רגע" });
await sleep(20);
check("while the CRM call runs, the message is on disk (survives a deploy) - once", getCrmMsgRetry().length === 1 && getCrmMsgRetry()[0].id === "wamid.SAVED");
release();
await settle();
check("after the CRM took it, it leaves the outbox", getCrmMsgRetry().length === 0 && calls.length === 1);

console.log("📤 הודעה יוצאת");
reset();
crmLogSent({ to: "972521234567", kind: "text", text: "הקורס עולה...", id: "wamid.OUT1" });
crmLogSent({ to: "972521234567", kind: "text", text: "חוזרים אלייך היום", id: "wamid.OUT2", by: "staff" });
crmLogSent({ to: "972521234567", kind: "template", template: "followup_reply", params: ["דנה"], id: "wamid.T1" });
crmLogSent({ to: "972521234567", kind: "text", text: "בלי מזהה" });
await settle();
const byId = (x) => calls.find((c) => c.body.external_message_id === x)?.body;
check("Noa's reply = outbound with its id", byId("wamid.OUT1")?.direction === "outbound" && byId("wamid.OUT1")?.body === "הקורס עולה...");
check("a dashboard reply is marked [מזכירות]", byId("wamid.OUT2")?.body === "[מזכירות] חוזרים אלייך היום");
check("a template shows its name + values", byId("wamid.T1")?.body === "[תבנית followup_reply: דנה]");
const noId = calls.find((c) => c.body.body === "בלי מזהה")?.body.external_message_id || "";
check("no id from WhatsApp → a stable key without the phone", /^nova:out:[0-9a-f]{24}$/.test(noId), noId);
check("4 messages, 4 calls", calls.length === 4);

console.log("🚫 מספרי צוות");
reset();
setAlertPhone("0529999999");
crmLogSent({ to: "972500000001", kind: "text", text: "התראת מערכת" });
crmLogSent({ to: "972529999999", kind: "template", template: "hot_lead_alert", params: ["x"] });
crmLogSent({ to: "972521234567", kind: "template", template: "hot_lead_alert", params: ["x"] });
crmLogInbound({ from: "972529999999", id: "wamid.STAFF", type: "text", text: "בדיקה" });
await settle();
check("Max / the alert phone / alert templates are never logged", calls.length === 0, `${calls.length} calls`);

console.log("🔎 כרטיס שנשמר בלי 0");
reset();
answer = (body) => body.phone === "521234567" ? { status: 201, body: { id: "9", created: true } } : { status: 202, body: { matched: false } };
crmLogInbound({ from: "972521234567", id: "wamid.BARE", type: "text", text: "היי" });
await settle();
check("tries 05 first, then the bare form, and stops", calls.length === 2 && calls[0].body.phone === "0521234567" && calls[1].body.phone === "521234567");
check("found = nothing waits", getCrmMsgRetry().length === 0);

console.log("⏳ אין כרטיס עדיין");
reset();
answer = () => ({ status: 202, body: { matched: false } });
crmLogInbound({ from: "972531111111", id: "wamid.N1", type: "text", text: "שלום", ts: 1000 });
await settle();
check("all 3 forms asked, then the message waits", calls.length === 3 && getCrmMsgRetry().length === 1 && getCrmMsgRetry()[0].tries === 1);
calls = [];
crmLogSent({ to: "972531111111", kind: "text", text: "היי! איך אפשר לעזור?", id: "wamid.N2" });
await settle();
check("the same phone within 10 minutes: no new calls, waits too", calls.length === 0 && getCrmMsgRetry().length === 2);
check("status counts the waiting", crmMessagesStatus().waiting === 2 && crmMessagesStatus().configured === true);
calls = [];
answer = () => ({ status: 201, body: { id: "5", created: true } });
intakeHooks.ok("0531111111"); // ליד חם / קליטה מוצלחת אצל נועה = נפתח כרטיס
await sleep(3300);
await settle();
check("a card opened at Noa → the waiting talk goes in, in order", calls.length === 2 && calls[0].body.external_message_id === "wamid.N1" && calls[1].body.external_message_id === "wamid.N2", calls.map((c) => c.body.external_message_id).join(","));
check("nothing waits after it", getCrmMsgRetry().length === 0);

reset();
let releaseNC;
answer = () => new Promise((r) => { releaseNC = () => r({ status: 202, body: { matched: false } }); });
crmLogInbound({ from: "972532222222", id: "wamid.RACE", type: "text", text: "מרוץ" });
await sleep(20);
intakeHooks.ok("0532222222"); // הכרטיס נפתח בזמן שבדקנו
answer = () => ({ status: 202, body: { matched: false } });
releaseNC();
await settle();
const raceItem = getCrmMsgRetry().find((x) => x.id === "wamid.RACE");
check("a card opened during the check: retried in seconds, not punished", raceItem && raceItem.tries === 0 && raceItem.nextTs - Date.now() < 5000, JSON.stringify(raceItem));
check("…and the phone is not marked 'no card' after the card opened", !_test.noCard.has("532222222"));
calls = [];
answer = () => ({ status: 201, body: { id: "8", created: true } });
await sleep(3400);
await settle();
check("…so it goes in a few seconds later by itself", calls.length === 1 && !getCrmMsgRetry().some((x) => x.id === "wamid.RACE"));

console.log("🔁 תקלות");
reset();
answer = () => ({ status: 403, body: { message: "scope whatsapp:write required" } });
crmLogInbound({ from: "972521234567", id: "wamid.E403", type: "text", text: "x" });
await settle();
check("no permission → the message waits and the bot pauses", getCrmMsgRetry().length === 1 && crmMessagesStatus().pausedUntil > Date.now());
calls = [];
crmLogInbound({ from: "972521234567", id: "wamid.PAUSED", type: "text", text: "y" });
await settle();
check("while paused: no calls at all (no flood), the new message is saved", calls.length === 0 && getCrmMsgRetry().length === 2);
_test.resetPause();
answer = () => ({ throw: "timeout" });
for (const x of getCrmMsgRetry()) x.nextTs = 0;
await crmMessagesRetryTick();
await settle();
check("a timeout = one call, then pause again", calls.length === 1 && crmMessagesStatus().pausedUntil > Date.now());
reset();
answer = () => ({ status: 400, body: { message: "bad" } });
crmLogInbound({ from: "972521234567", id: "wamid.E400", type: "text", text: "z" });
await settle();
check("a bad request (400) does not wait", getCrmMsgRetry().length === 0 && crmMessagesStatus().failed >= 1);
setCrmMsgRetry([
  { id: "wamid.W1", phone: "972521234567", direction: "inbound", body: "a", at: 2, tries: 1, nextTs: 0, kind: "in" },
  { id: "wamid.W2", phone: "972521234567", direction: "outbound", body: "b", at: 3, tries: 2, nextTs: 0, kind: "out" },
]);
answer = () => ({ status: 200, body: { id: "7", created: false } });
calls = [];
await crmMessagesRetryTick();
await settle();
check("the retry round sends them in time order; already-there (200) counts as done", calls.length === 2 && calls[0].body.external_message_id === "wamid.W1" && getCrmMsgRetry().length === 0);

reset();
answer = () => ({ status: 202, body: { matched: false } });
setCrmMsgRetry([{ id: "wamid.OLD", phone: "972541111111", direction: "inbound", body: "ישן", at: 1, tries: 5, nextTs: 0, kind: "in" }]);
const dropped0 = crmMessagesStatus().dropped;
await crmMessagesRetryTick();
await settle();
check("after the 5th failed try the message is given up (counted)", getCrmMsgRetry().length === 0 && crmMessagesStatus().dropped === dropped0 + 1);

console.log("📦 תקרת תיבת היציאה");
reset();
answer = () => ({ status: 503, body: {} });
const full = [];
for (let i = 0; i < 1999; i++) full.push({ id: `wamid.F${i}`, phone: "972521234567", direction: "inbound", body: "x", at: 10 + i, tries: 1, nextTs: Date.now() + 3600e3, kind: i === 5 ? "template" : "in" });
setCrmMsgRetry(full);
crmLogSent({ to: "972521234567", kind: "text", text: "חדש", id: "wamid.NEW1" });
crmLogSent({ to: "972521234567", kind: "text", text: "חדש 2", id: "wamid.NEW2" });
let box = getCrmMsgRetry();
check("over 2000: a broadcast template goes first", box.length === 2000 && !box.some((x) => x.id === "wamid.F5") && box.some((x) => x.id === "wamid.F0") && box.some((x) => x.id === "wamid.NEW2"));
crmLogSent({ to: "972521234567", kind: "text", text: "חדש 3", id: "wamid.NEW3" });
box = getCrmMsgRetry();
check("no template left: the oldest goes; the live talk stays", box.length === 2000 && !box.some((x) => x.id === "wamid.F0") && box.some((x) => x.id === "wamid.NEW1") && box.some((x) => x.id === "wamid.NEW3"));
await settle();

console.log("📱 whatsapp.js");
const inc = parseIncoming({ entry: [{ changes: [{ value: { contacts: [{ wa_id: "972521234567", profile: { name: "דנה" } }], messages: [
  { from: "972521234567", id: "wamid.P", type: "text", text: { body: "hi" }, timestamp: "1765108800" },
  { from: "972521234567", id: "wamid.P2", type: "image", image: { caption: "התעודה" }, timestamp: "1765108801" },
  { from: "972521234567", id: "wamid.P3", type: "reaction", reaction: { emoji: "❤️" }, timestamp: "1765108802" },
] } }] }] });
check("parseIncoming keeps WhatsApp's time", inc[0]?.ts === 1765108800000);
check("parseIncoming keeps a caption and a reaction emoji (text stays as before)", inc[1]?.caption === "התעודה" && inc[1]?.text === "" && inc[2]?.emoji === "❤️");
const { config } = await import("../src/config.js");
config.whatsapp.token = "test"; config.whatsapp.phoneNumberId = "123";
const seen = [];
onSent((i) => seen.push(i));
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ messages: [{ id: "wamid.SENT" }] }), text: async () => "" });
const r1 = await sendText("972521234567", "שלום", { by: "staff" });
const r2 = await sendTemplate("972521234567", "followup_reply", ["דנה"]);
check("sendText returns the WhatsApp id and tells the listener", r1.ok && r1.id === "wamid.SENT" && seen[0]?.kind === "text" && seen[0]?.by === "staff" && seen[0]?.id === "wamid.SENT");
check("sendTemplate tells the listener with name + values", r2.ok && seen[1]?.kind === "template" && seen[1]?.template === "followup_reply" && seen[1]?.params[0] === "דנה");
globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({}), text: async () => "err" });
await sendText("972521234567", "נכשל");
check("a failed send is not reported", seen.length === 2);
onSent(() => { throw new Error("boom"); });
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" });
const r3 = await sendText("972521234567", "x");
check("a broken listener never breaks the send", r3.ok === true && r3.id === "");

console.log(`\n${pass} עברו, ${fail} נכשלו`);
process.exit(fail ? 1 : 0);
