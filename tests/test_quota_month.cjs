const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const js = fs.readFileSync("public/app.js", "utf8");
const html = fs.readFileSync("public/index.html", "utf8");

function extract(name, bindings = {}) {
  const match = js.match(new RegExp("function " + name + "\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}"));
  assert.ok(match, "Missing function " + name);
  return vm.runInNewContext("(" + match[0] + ")", bindings);
}

const nextMonthKey = extract("nextMonthKey");
assert.equal(nextMonthKey("2026-11"), "2026-12");
assert.equal(nextMonthKey("2026-12"), "2027-01");
assert.equal(nextMonthKey("2027-01"), "2027-02");

assert.ok(html.includes('id="quota-month-select"'), "Missing quota month selector");
assert.ok(js.includes('state.quotaMonth=month'), "Class date should select quota month");
assert.ok(js.includes('const futureMonth=monthKey!==madridMonthKey()'), "Do not reuse current-month live credits");
assert.ok(js.includes('if(futureMonth) {'), "Next month needs separate accounting");
assert.ok(js.includes('source:"future_fitbot"'), "Future counts must be labeled as estimates");
assert.ok(js.includes('saldo AimHarder sin verificar'), "Never claim an unverified balance");
assert.ok(js.includes('state.monthlyCreditsReadOnly||futureMonth'), "Manual current-month credits cannot be edited for future month");
const calendarAllowedMonth = extract("calendarAllowedMonth", {nextMonthKey});
assert.equal(calendarAllowedMonth("2026-11","2026-11"),true);
assert.equal(calendarAllowedMonth("2026-12","2026-11"),true);
assert.equal(calendarAllowedMonth("2026-10","2026-11"),false);
assert.equal(calendarAllowedMonth("2027-01","2026-11"),false);
assert.equal(calendarAllowedMonth("2027-01","2026-12"),true);
assert.equal(calendarAllowedMonth("2027-02","2026-12"),false);
assert.ok(js.includes('$("calendar-prev").disabled='), "Previous month arrow must stop at current month");
assert.ok(js.includes('$("calendar-next").disabled='), "Next month arrow must stop at following month");
assert.ok(js.includes('clampCalendarMonth();'), "Re-render must reset an expired calendar month");
assert.ok(js.includes('if(!calendarAllowedMonth(calendarMonthKey(date.getFullYear(),date.getMonth()),madridMonthKey())) return;'), "Out-of-range navigation should be rejected");
console.log("Monthly calendar: current/next-month only, cross-year rollover and disabled arrows OK");
console.log("Monthly quota selector: month rollover, isolation, labels and form guard OK");

const sortDays = js.match(/byDate\.forEach\(events=>events\.sort\([^\n]+\);/);
assert.ok(sortDays, "Sort day events before calendar preview");
assert.ok(js.indexOf(sortDays[0]) < js.indexOf("const preview=events.slice(0,2)"), "Sort before taking first two");
const byDate = new Map([["2026-12-14",[{time:"10:00"},{time:"09:00"},{time:"12:00"}]]]);
vm.runInNewContext(sortDays[0], {byDate});
assert.deepEqual(byDate.get("2026-12-14").map(e=>e.time), ["09:00","10:00","12:00"]);
assert.ok(html.includes('id="remember-device"'));
const storageCode = js.slice(js.indexOf("  const TOKEN_KEY"),js.indexOf("  const state ="));
function storage() {
  const values = new Map();
  return {getItem:k=>values.get(k)||null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k),clear:()=>values.clear()};
}
const sessionStorage = storage(), localStorage = storage();
const access = vm.runInNewContext(storageCode+";({readDeviceToken,rememberDeviceToken,forgetDeviceToken})", {sessionStorage,localStorage});
access.rememberDeviceToken("test-token",true);
sessionStorage.clear();
assert.equal(access.readDeviceToken(),"test-token");
access.forgetDeviceToken();
assert.equal(access.readDeviceToken(),"");
access.rememberDeviceToken("test-token",false);
sessionStorage.clear();
assert.equal(access.readDeviceToken(),"");
console.log("Calendar ordering and trusted-device storage OK");
