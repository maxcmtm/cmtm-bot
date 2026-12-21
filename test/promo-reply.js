// PROMOTAB (מקס 21.12.2026): כל תשובה להודעת מבצע נרשמת ב-CRM פעם אחת עם promo, בלי Fireberry. בלי רשת - fetch מוחלף.
import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
Object.assign(process.env, { DATA_DIR: mkdtempSync(join(tmpdir(), "noa-")), PORT: "4871", ANTHROPIC_API_KEY: "", LLM_PROXY_URL: "http://llm.test", LLM_PROXY_SECRET: "x", GROQ_API_KEY: "", WEBHOOK_SECRET: "t",
  WHATSAPP_TOKEN: "test", WHATSAPP_PHONE_NUMBER_ID: "1", FIREBERRY_API_TOKEN: "test", CRM_INTAKE_KEY: "test", CRM_INTAKE_URL: "http://crm.test/intake", CRM_WHATSAPP_URL: "http://crm.test/wa" });
const real = globalThis.fetch; const calls = [];
globalThis.fetch = async (url, o = {}) => {
  url = String(url);
  if (url.startsWith("http://localhost:4871")) return real(url, o);
  let body = {}; try { body = JSON.parse(o.body || "{}"); } catch { /* */ }
  calls.push({ url, method: o.method || "GET", body });
  const j = url.includes("crm.test/intake") ? { accepted: true, action: "kept", id: "1" } : url.includes("llm.test") ? { stop_reason: "tool_use", usage: {}, content: [{ type: "tool_use", name: "respond", input: { reply: "היי", persona: "unknown", intent: "other", score_delta: 0, handoff: false, lead_summary: "x" } }] } : url.includes("graph.facebook") ? { messages: [{ id: "w" }] } : { data: { Data: [], Record: {} } };
  return { ok: true, status: 200, json: async () => j, text: async () => "{}" };
};
const store = await import("../src/store.js"); await import("../src/server.js");
let pass = 0, fail = 0; const check = (n, c, d = "") => { c ? pass++ : fail++; console.log(`  ${c ? "✅" : "❌"} ${n} ${c ? "" : d}`); };
const post = (p, b) => fetch("http://localhost:4871" + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
const T = "year2_last_places_1226_v2", NAME = "מקומות אחרונים שנה ב";
await new Promise((r) => setTimeout(r, 400));
await post("/admin/campaign", { secret: "t", template: T, name: NAME, reply: "קיבלנו", buttons: ["שמרו לי מקום"], hours: 240, promo: "year2_last_1226", crmOnly: true });
let i = 0;
const say = async (phone, text, type = "text") => {
  calls.length = 0;
  await post("/whatsapp", { entry: [{ changes: [{ value: { contacts: [{ wa_id: phone, profile: { name: "דנה" } }], messages: [{ id: "m" + i++, from: phone, type, ...(type === "button" ? { button: { text } } : { text: { body: text } }) }] } }] }] });
  await new Promise((r) => setTimeout(r, 900));
  return { intake: calls.filter((c) => c.url.endsWith("/intake")).map((c) => c.body), fbWrites: calls.filter((c) => /fireberry/.test(c.url) && c.method === "PUT") };
};
const sent = (p) => { store.getLead(p, "דנה"); store.pushTurn(p, "", `[נשלחה תבנית ${T}: דנה]`); };
const P = [1, 2, 3, 4, 5].map((n) => `97250000000${n}`); P.slice(0, 4).forEach(sent);
let r = await say(P[0], "שמרו לי מקום", "button");
check("button: one intake row with the promo code", r.intake.length === 1 && r.intake[0].promo === "year2_last_1226", JSON.stringify(r.intake));
check("button: nothing written in Fireberry by the campaign", !r.fbWrites.some((c) => c.body.pcfsystemfield323 || c.body.ownerid || c.body.statuscode === 23), JSON.stringify(r.fbWrites));
r = await say(P[1], "שלום, אפשר לשמוע עוד?");
check("free text: registered, with the words", r.intake.some((b) => b.promo && b.free_text.includes("אפשר לשמוע עוד")), JSON.stringify(r.intake));
r = await say(P[1], "ומתי זה מתחיל?");
check("second text: not registered twice", !r.intake.some((b) => b.promo));
r = await say(P[2], "שנה ב'");
check("text an automation answers: still registered", r.intake.some((b) => b.promo), JSON.stringify(r.intake));
r = await say(P[3], "לא רלוונטי, הסר", "button");
check("removal request: not registered", !r.intake.some((b) => b.promo), JSON.stringify(r.intake));
r = await say(P[4], "שלום, אפשר לשמוע עוד?");
check("someone who did not get the message: no promo", !r.intake.some((b) => b.promo));
console.log(`\n${pass} עברו, ${fail} נכשלו`); process.exit(fail ? 1 : 0);
