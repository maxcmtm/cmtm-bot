// R122 BOTHOT (מקס 06.12.2026): ליד חם מנועה נכנס ל-CRM עם hot:true. בדיקה בלי רשת - fetch מוחלף, שום דבר לא יוצא.
process.env.CRM_INTAKE_KEY = process.env.CRM_INTAKE_KEY || "test-only-not-a-key";
const { crmHotLead } = await import("../src/crm-intake.js");

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); } else { fail++; console.log(`  ❌ ${name} ${detail ? "— " + detail : ""}`); }
};

const calls = [];
globalThis.fetch = async (url, opts) => {
  calls.push({ url, body: JSON.parse(opts.body), headers: opts.headers });
  return { status: 200, json: async () => ({ accepted: true, action: "reentry", id: "1" }) };
};

console.log("🔥 R122 crmHotLead");
const r = await crmHotLead({ name: "דנה", phone: "972521234567", reason: "רוצה לדבר עם יועץ", freeText: 'כתב/ה לנועה: "אפשר שיחה?"' });
const b = calls[0]?.body || {};
check("one call to the intake", calls.length === 1 && /\/api\/v1\/leads\/intake$|intake/.test(calls[0].url));
check("hot:true + the reason", b.hot === true && b.hot_reason === "רוצה לדבר עם יועץ");
check("Israeli phone, WhatsApp source, the lead's words", b.phone === "0521234567" && b.source_code === 10 && b.free_text.includes("אפשר שיחה?"));
check("the key has no phone in it", /^nova:hot:[0-9a-f]{16}:\d+$/.test(b.intake_key) && !b.intake_key.includes("521234567"), b.intake_key);
check("the answer counts as ok", r.ok === true && r.action === "reentry");

calls.length = 0;
globalThis.fetch = async () => ({ status: 200, json: async () => ({ accepted: false, reason: "intake disabled" }) });
const off = await crmHotLead({ name: "", phone: "972500000000", reason: "" });
check("accepted:false = not ok", off.ok === false);

console.log(`\n${pass} עברו, ${fail} נכשלו`);
process.exit(fail ? 1 : 0);
