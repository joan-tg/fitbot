const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const html=fs.readFileSync("public/index.html","utf8");
const css=fs.readFileSync("public/styles.css","utf8");
const js=fs.readFileSync("public/app.js","utf8");
assert.ok(html.includes('id="incident-panel"'));
assert.ok(html.includes('id="incident-filter"'));
assert.ok(css.includes('#dashboard[data-view="simple"] .incident-panel'));
assert.ok(js.includes('state.incidentEvents=resultData.incidents||[]'));
assert.ok(js.includes('preopening_risk:"Riesgo antes de la apertura"'));
const match=js.match(/function incidentHistoryEntries\(\) \{[\s\S]*?\n  \}/);
assert.ok(match,"Incident history merger missing");
const state={
  bookings:[{id:"abc",status:"already_booked"}],
  results:[{booking_id:"abc",status:"outcome_unconfirmed",class:"CrossFit",recorded_at:"2026-11-29T10:00:00Z"}],
  incidentEvents:[
    {kind:"booking",booking_id:"abc",status:"outcome_unconfirmed",recorded_at:"2026-11-29T10:03:00Z"},
    {kind:"watchdog",status:"qstash_reconciliation_stopped",recorded_at:"2026-11-29T11:00:00Z"}
  ]
};
const func=vm.runInNewContext("("+match[0]+")",{
  state,Map,Set,Date,
  incidentStatuses:new Set(["outcome_unconfirmed","booking_failed","schedule_failed"]),
  completedStatuses:new Set(["already_booked","booking_confirmed"]),
});
const entries=func();
assert.equal(entries.length,2,"Booking and email event must be merged");
assert.equal(entries.find(e=>e.kind==="booking").resolution,"resolved");
assert.equal(entries.find(e=>e.kind==="booking").alerted_at,"2026-11-29T10:03:00Z");
assert.equal(entries.find(e=>e.kind==="watchdog").resolution,"notice");
console.log("Incident history: merge, resolution and detailed-only layout passed");
