const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const source=fs.readFileSync("public/app.js","utf8");
const match=source.match(/async function refreshAll\([^)]*\) \{[\s\S]*?\n  \}/);
assert.ok(match,"refreshAll not found");
const state={bookings:[],results:[],liveCredits:null,liveCreditsFetchedAt:0,environment:"production",bookingMode:"live"};
let creditsCalls=0;
const API={bookings:"/bookings",results:"/results",credits:"/credits",liveCredits:"/live"};
const responses={
  "/bookings":{bookings:[],environment:"production",booking_mode:"live"},
  "/results":{results:[],incidents:[]},
  "/credits":{},
  "/live":{members:{person_1:{balances:{}}}}
};
const request=async path=>{if(path==="/live")creditsCalls++;return responses[path];};
const $=()=>({set textContent(value){}});
const noop=()=>{};
const render=vm.runInNewContext("("+match[0]+")",{
  state,API,request,$,Date,Intl,Promise,
  LIVE_CREDITS_CACHE_MS:15*60*1000,LIVE_CREDITS_FAILURE_PAUSE_MS:2*60*1000,
  renderMode:noop,renderStats:noop,renderHealth:noop,renderQuotaWarnings:noop,
  renderBookings:noop,renderActivity:noop,renderIncidentHistory:noop,renderCalendar:noop
});
(async()=>{
  await render();
  await render();
  assert.equal(creditsCalls,1,"Ordinary refresh must reuse recent live credits");
  await render(undefined,true);
  assert.equal(creditsCalls,2,"Explicit refresh must fetch new AimHarder data");
  state.liveCreditsFetchedAt=Date.now()-16*60*1000;
  await render();
  assert.equal(creditsCalls,3,"Expired credits cache must be revalidated");
  console.log("Live credit cache: reuse, manual refresh and expiry passed");
})().catch(e=>{console.error(e);process.exitCode=1;});
