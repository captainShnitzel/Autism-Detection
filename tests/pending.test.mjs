import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
const source=name=>readFileSync(new URL("../clinician/public/"+name,import.meta.url),"utf8");
const util=source("pending.js"), ui=source("review.js");
const key=()=>btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const globals={crypto,atob,btoa,TextDecoder,TextEncoder};
const Pending=runInNewContext(util+"\nPendingEdits",globals);
function memory(){
  const map=new Map();
  return {get length(){return map.size;},map,key:i=>[...map.keys()][i],
    getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};
}
const op=()=>({revision:0,requestId:crypto.randomUUID(),change:{action:"accept",id:"P01"}});
test("two tabs, ciphertext only, same account reload and scoped deletion",async()=>{
  const db=memory(), k=key(), a=await Pending.open(k,db), b=await Pending.open(k,db);
  const x=op(), y=op();
  await Promise.all([a.put(x),b.put(y)]);
  assert.equal(db.length,2);
  assert.ok(!JSON.stringify([...db.map]).includes("accept"));
  assert.equal((await (await Pending.open(key(),db)).read()).length,0);
  b.remove(y);
  assert.equal(JSON.stringify(await a.read()),JSON.stringify([x]));
  const [slot,body]=[...db.map][0];
  db.map.set(slot,JSON.stringify({...JSON.parse(body),expires:1}));
  assert.equal((await b.read()).length,0);
  assert.equal(db.length,0);
});
test("reject damaged ciphertext",async()=>{
  const db=memory(), a=await Pending.open(key(),db);
  await a.put(op());
  const [slot,data]=[...db.map][0];
  db.map.set(slot,JSON.stringify({...JSON.parse(data),data:"YWJj"}));
  await assert.rejects(a.read());
});
function editor(localStorage,api){
  const handlers={}, context={...globals,localStorage,api,clip:{id:"c",revision:0},busy:false,loading:false,
    unsaved:null,editing:null,pairIndex:-1,canEdit:()=>true,window:{addEventListener(){}},
    $:id=>handlers[id]??={},setTimeout:fn=>{context.retry=fn;return 1;},clearTimeout:()=>{},
    warn:t=>context.warning=t,status(){},show(){},controls(){},render(){},savedStatus(){}};
  runInNewContext(util+"\n"+ui.slice(ui.indexOf("let pendingStore="),ui.indexOf('window.addEventListener("keydown"')),context);
  return context;
}
test("lost reply, refreshed page, explicit retry reuses original request",async()=>{
  const db=memory(), k=key(), calls=[];
  const post=async(_,req)=>{calls.push(JSON.stringify(req));if(calls.length===1)throw Error("lost");
    return {id:"c",revision:1};};
  let tab=editor(db,post);
  await tab.recoverEdit(k);
  await tab.save(op().change);
  assert.equal(db.length,1);
  tab=editor(db,post);
  await tab.recoverEdit(k);
  assert.equal(calls.length,1);
  await tab.save();
  assert.equal(calls[0],calls[1]);
  assert.equal(tab.unsaved,null);
  assert.equal(db.length,0);
});
test("conflict and auth expiry retain the change without automatic overwrite",async()=>{
  for(const status of [409,401,403]){
    const db=memory(), tab=editor(db,async()=>{throw {status};});
    await tab.recoverEdit(key()); await tab.save(op().change);
    assert.equal(db.length,1);assert.equal(tab.retry,undefined);
    assert.equal(tab.unsaved.revision,0);
  }
});
test("storage unavailable still allows retry in memory",async()=>{
  const db=memory(),calls=[];
  db.setItem=()=>{throw Error("disabled");};
  const tab=editor(db,async(_,req)=>{calls.push(req.requestId);if(calls.length===1)throw {status:503};
    return {id:"c",revision:1};});
  await tab.recoverEdit(key());await tab.save(op().change);
  assert.equal(db.length,0);assert.ok(tab.warning.includes("אל תסגרו"));
  await tab.save();assert.equal(calls[0],calls[1]);assert.equal(tab.unsaved,null);
});
test("automatic retry keeps one operation after the server comes back",async()=>{
  const db=memory(), requests=[];
  const tab=editor(db, async(_,req)=>{
    requests.push(req.requestId);
    if(requests.length===1)throw Error("offline");
    return {id:"c",revision:1};
  });
  await tab.recoverEdit(key());await tab.save(op().change);
  assert.equal(typeof tab.retry,"function");
  tab.retry();
  for(let i=0;i<100&&tab.busy;i++)await new Promise(r=>setTimeout(r,2));
  assert.equal(requests.length,2);assert.equal(requests[0],requests[1]);
  assert.equal(db.length,0);
});
