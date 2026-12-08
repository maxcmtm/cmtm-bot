// NOACARD (מקס 08.12.2026 "ולהכניס מי שרלוונטי למערכת"): מי שכותב לנועה, אין לו כרטיס והשיחה רלוונטית - נפתח ליד ב-CRM.
// בדיקה בלי רשת - fetch מוחלף, שום דבר לא יוצא. התיקייה של הנתונים זמנית (לא נוגעת ב-data/).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "noacard-"));
process.env.CRM_INTAKE_KEY = "test-only-not-a-key";
delete process.env.CRM_WHATSAPP_URL;
delete process.env.CRM_INTAKE_URL;
delete process.env.WHATSAPP_TOKEN;
delete process.env.WHATSAPP_PHONE_NUMBER_ID;
delete process.env.NOA_CARD_MODE;
process.env.ADMIN_PHONE = "972500000001";

const { crmLogInbound, crmLogSent, _test: mt } = await import("../src/crm-messages.js");
const { relevantReason, noaCardAfterReply, noaCardStatus, _test: ct } = await import("../src/noa-card.js");
const { getLead, peekLead, setCrmMsgRetry, getCrmMsgRetry } = await import("../src/store.js");

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); } else { fail++; console.log(`  ❌ ${name} ${detail ? "— " + detail : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async () => { for (let k = 0; k < 4; k++) { await sleep(20); for (let i = 0; i < 400 && mt.busy(); i++) await sleep(5); } await sleep(30); };

// CRM מדומה: cards = טלפונים (צורת 05) שיש להם כרטיס. קליטה מוצלחת פותחת כרטיס.
let cards = new Set(), calls = [], intakeAnswer = null;
const is05 = (p) => /^05\d{8}$/.test(p);
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  calls.push({ url, body });
  if (/\/leads\/intake$/.test(url)) {
    if (intakeAnswer) return { status: intakeAnswer.status, json: async () => intakeAnswer.body };
    cards.add(body.phone);
    return { status: 201, json: async () => ({ id: "9", action: "created" }) };
  }
  if (/\/whatsapp$/.test(url)) {
    if (cards.has(body.phone)) return { status: 201, json: async () => ({ id: "1", created: true }) };
    return { status: 202, json: async () => ({ matched: false }) };
  }
  return { status: 404, json: async () => ({}) };
};
const intakeCalls = () => calls.filter((c) => /\/leads\/intake$/.test(c.url));
const waCalls = (dir) => calls.filter((c) => /\/whatsapp$/.test(c.url) && (!dir || c.body.direction === dir));
const reset = () => {
  calls = []; cards = new Set(); intakeAnswer = null; setCrmMsgRetry([]);
  mt.noCard.clear(); mt.nudgedAt.clear(); mt.noCardAt.clear(); mt.resetPause(); ct.inflight.clear();
};
let n = 0;
const lead = (name = "בדיקה") => { const p = `9725${String(41000000 + ++n)}`; getLead(p, name); return p; };
const inbound = (phone, text) => crmLogInbound({ id: `wamid.T${phone}.${Date.now()}.${Math.random()}`, from: phone, type: "text", text, ts: Date.now() });
const Q = { intent: "question", reply: "x" };

console.log("🗂️ NOACARD - מה רלוונטי");
check("question = relevant", relevantReason({ intent: "question" }) === "שאל/ה על הלימודים");
check("buying_signal = relevant", !!relevantReason({ intent: "buying_signal" }));
check("request_human = relevant", !!relevantReason({ intent: "request_human" }));
check("smalltalk = not relevant", relevantReason({ intent: "smalltalk" }) === "");
check("unsubscribe = not relevant", relevantReason({ intent: "unsubscribe" }) === "");
check("an existing student = not relevant", relevantReason(Q, { student: true }) === "");
check("unsubscribed = not relevant", relevantReason(Q, { unsubscribed: true }) === "");
check("staff = not relevant", relevantReason(Q, { staff: true }) === "");
check("a repeated message (silent) = not relevant", relevantReason({ ...Q, _silent: true }) === "");
check("default mode is on", noaCardStatus().mode === "on");

console.log("🗂️ NOACARD - אין כרטיס + שאלה = נפתח ליד, השיחה נכנסת אליו");
reset();
let p = lead("דנה");
inbound(p, "היי, כמה עולה הקורס?");
await settle();
check("the CRM was asked and said no card", waCalls("inbound").length === 3 && intakeCalls().length === 0, JSON.stringify(calls.map((c) => c.url.slice(-8))));
noaCardAfterReply(p, Q, {}, "היי, כמה עולה הקורס?");
await settle();
await sleep(3300); await settle(); // הכרטיס נפתח → ההודעות שחיכו נשלחות אחרי 3 שניות (crmMessagesNudge)
let ic = intakeCalls();
check("one intake call", ic.length === 1, `${ic.length}`);
check("intake: phone 05, WhatsApp source, not hot", is05(ic[0]?.body.phone || "") && ic[0]?.body.source_code === 10 && !ic[0]?.body.hot, JSON.stringify(ic[0]?.body));
check("intake: flow + reason in the form name", ic[0]?.body.flow_name === "נובה - פנייה בוואטסאפ" && /שאל\/ה על הלימודים/.test(ic[0]?.body.form_name || ""), ic[0]?.body.form_name);
check("intake: the first message in the free text", /כמה עולה הקורס/.test(ic[0]?.body.free_text || ""));
check("intake key has no phone in it", ic[0] && !ic[0].body.intake_key.includes("541000"), ic[0]?.body.intake_key);
check("the waiting message went into the new card (201)", getCrmMsgRetry().length === 0 && waCalls("inbound").length >= 4, `${getCrmMsgRetry().length}`);
check("the lead is marked as carded", !!peekLead(p)?.crmCardTs && peekLead(p)?.crmCardAction === "created");
check("counted as opened", noaCardStatus().opened === 1);
noaCardAfterReply(p, { intent: "buying_signal" }, {}, "ומתי מתחילים?");
inbound(p, "ומתי מתחילים?");
await settle();
check("a second relevant message does not open again", intakeCalls().length === 1, `${intakeCalls().length}`);

console.log("🗂️ NOACARD - כרטיס קיים: לא נוגעים");
reset();
p = lead();
cards.add("0" + p.slice(3));
inbound(p, "יש לכם קורס רפלקסולוגיה?");
await settle();
noaCardAfterReply(p, Q, {}, "יש לכם קורס רפלקסולוגיה?");
await settle();
check("existing card: no intake call", intakeCalls().length === 0, `${intakeCalls().length}`);
check("existing card: the message is in the card", waCalls("inbound").some((c) => cards.has(c.body.phone)));

console.log("🗂️ NOACARD - לא רלוונטי / תלמיד / הסרה / ליד חם");
reset();
p = lead();
inbound(p, "תודה");
await settle();
noaCardAfterReply(p, { intent: "smalltalk" }, {}, "תודה");
await settle();
check("smalltalk: no intake, the message keeps waiting off the CRM", intakeCalls().length === 0 && getCrmMsgRetry().length === 1);
noaCardAfterReply(p, Q, { student: true }, "מתי השיעור?");
await settle();
check("an existing student asking: no intake", intakeCalls().length === 0);
noaCardAfterReply(p, { intent: "unsubscribe" }, { unsubscribed: true }, "תורידו אותי");
await settle();
check("unsubscribe: no intake", intakeCalls().length === 0);
const p2 = lead();
inbound(p2, "אני רוצה לדבר עם נציגה");
await settle();
noaCardAfterReply(p2, { intent: "request_human" }, {}, "אני רוצה לדבר עם נציגה", { skipOpen: true });
await settle();
check("hot lead (its own intake opens the card): marked, no second intake", intakeCalls().length === 0 && !!peekLead(p2)?.noaRelevant);

console.log("🗂️ NOACARD - רלוונטי קודם, תשובת 'אין כרטיס' אחר כך");
reset();
p = lead();
noaCardAfterReply(p, Q, {}, "מה התנאים לקבלה?");
await settle();
check("no waiting message: nothing opened yet", intakeCalls().length === 0);
inbound(p, "ועוד שאלה");
await settle();
await sleep(3300); await settle();
check("the next 'no card' answer opens the lead once", intakeCalls().length === 1, `${intakeCalls().length}`);
check("and the message went into it", getCrmMsgRetry().length === 0);

console.log("🗂️ NOACARD - תשובת 'אין כרטיס' ישנה: שואלים שוב לפני פתיחה");
reset();
p = lead();
inbound(p, "שלום");
await settle();
mt.noCardAt.set(p.slice(-9), Date.now() - 5 * 60e3); // לפני חמש דקות
cards.add("0" + p.slice(3)); // בינתיים נפתח כרטיס מטופס באתר
noaCardAfterReply(p, Q, {}, "כמה זמן הלימודים?");
await settle();
check("a card opened meanwhile: no intake, the message went into that card", intakeCalls().length === 0 && getCrmMsgRetry().length === 0,
  `intake ${intakeCalls().length}, waiting ${getCrmMsgRetry().length}`);

console.log("🗂️ NOACARD - קליטה נכשלה / dry / off");
reset();
p = lead();
intakeAnswer = { status: 500, body: { message: "boom" } };
inbound(p, "שאלה");
await settle();
noaCardAfterReply(p, Q, {}, "שאלה");
await settle();
await sleep(1300); await settle(); // קליטה שנכשלה (500) מנסה פעמיים, שנייה ביניהן
check("intake failed: not marked carded, counted", !peekLead(p)?.crmCardTs && noaCardStatus().failed >= 1);
intakeAnswer = null;
mt.noCard.clear();
setCrmMsgRetry(getCrmMsgRetry().map((x) => ({ ...x, nextTs: 0 })));
inbound(p, "עוד שאלה");
await settle();
await sleep(300); await settle();
check("the next 'no card' answer tries again and opens", !!peekLead(p)?.crmCardTs, `${intakeCalls().length}`);
reset();
process.env.NOA_CARD_MODE = "dry";
p = lead();
inbound(p, "שאלה");
await settle();
noaCardAfterReply(p, Q, {}, "שאלה");
await settle();
check("dry: no intake call, counted as would-open", intakeCalls().length === 0 && noaCardStatus().wouldOpen === 1);
reset();
process.env.NOA_CARD_MODE = "off";
p = lead();
inbound(p, "שאלה");
await settle();
noaCardAfterReply(p, Q, {}, "שאלה");
await settle();
check("off: nothing", intakeCalls().length === 0);
delete process.env.NOA_CARD_MODE;

console.log(`\nNOACARD: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
