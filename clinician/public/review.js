"use strict";
const $ = id => document.getElementById(id);
const film=$("film"), menu=$("videos");
const names={away:"הסטת מבט",smile:"חיוך",reach:"הושטת יד",gaze:"מבט למצלמה",au12:"הרמת זוויות הפה",
  au6:"הרמת לחיים",gesture:"מחוות יד",caregiverReach:"הושטת יד למטפל",synchrony:"לחיים ופה יחד",smileReview:"חשד לחיוך"};
const sources={P:"תוכנה",A:"בינה מלאכותית",H:"ידני"};
const states={Visible:"נראה בבירור",Likely:"סביר",Absent:"לא נצפה",Unclear:"לא ברור",Possible:"אפשרי",Marked:""};
const verdicts={accept:"אושר",reject:"נדחה",edit:"תוקן",add:"נוסף ידנית"};
const node=(tag,cls="",value="")=>{const el=document.createElement(tag);el.className=cls;el.textContent=value;return el;};
const clock=t=>[Math.floor(t/60000),Math.floor(t/1000)%60].map(v=>String(v).padStart(2,"0")).join(":")+"."+String(t%1000).padStart(3,"0");
const sec=ms=>(ms/1000).toFixed(3);
const span=r=>clock(r.startMs)+(r.endMs==null?"":" – "+clock(r.endMs));
const fmt=v=>v.alias.replace(/^demo[_ -]?(\d+)$/i,"סרטון $1");
// Playback position is optional even if the browser blocks all site storage.
function positionFor(id){try{return sessionStorage.getItem(id);}catch{return null;}}
function remember(id,value){try{sessionStorage.setItem(id,value);}catch{}}
let csrf="", clips=[], clip=null, tab="all", editing=null, busy=false, unsaved=null, loading=false;
const reviewNames={clinician:"בדיקת הקלינאית",supervisor:"בדיקת המנחה",owner:"בדיקת מנהל הפרויקט"};
let own=null, target=null, editOther=false;
const canEdit=()=>target===own||editOther;
const text=(id,s)=>$(id).textContent=s;
const show=(id,yes=true)=>$(id).hidden=!yes;
const now=()=>Math.min(clip?.durationMs??0,Math.round((film.currentTime||0)*1000));
let activeRows=[], ticks=[];
for(const [key,name] of Object.entries(names)) $("measure").add(new Option(name,key));
function warn(message="",retry=false,reload=false) {
  show("warning",!!message);text("message",message);show("retry",retry);show("reload",reload);
}
function status(value,error=false){text("saved",value);$("saved").dataset.draft="false";$("saved").dataset.error=String(error);}
function locked(){return !!(busy||unsaved||loading);}
function controls(){
  const hold=locked();
  menu.disabled=hold||!!editing;
  $("review").disabled=$("enableEdit").disabled=menu.disabled;
  $("prev").disabled=menu.disabled||menu.selectedIndex<=0;
  $("next").disabled=menu.disabled||menu.selectedIndex>=clips.length-1;
  $("add").disabled=hold||!!editing||!!clip?.done;
  for(const key of ["commit","cancel","logout","showPending","showPairs","showContradiction","backToList","previousPair","nextPair"])
    $(key).disabled=hold;
  $("finish").disabled=$("complete").disabled=hold||!canEdit()||!!editing||unfinished();
  for(const b of document.querySelectorAll(".actions button")) b.disabled=hold;
  $("editForm").inert=hold;
}
async function api(path,data) {
  const headers=data?{"Content-Type":"application/json","X-Review-CSRF":csrf}:{};
  if(target&&path.startsWith("/videos")){
    headers["X-Review-Target"]=target;
    if(data&&editOther)headers["X-Review-Edit"]=target+"/"+clip.id;
  }
  const response=await fetch(path,{method:data?"POST":"GET",cache:"no-store",headers,
    body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(18000)});
  if(!response.ok) throw Object.assign(new Error(),{status:response.status});
  return response.json();
}
function gate(title,detail) {
  film.pause();film.removeAttribute("src");film.load();
  show("desk",false);show("chooser",false);show("gate");text("gateTitle",title);text("gateText",detail);
}
function actions(box,label,cb,cls="") {
  const b=node("button",cls,label);b.type="button";b.onclick=()=>{if(!locked())cb();};box.append(b);
}
async function start(){
  const token=location.hash.slice(1),denied=location.search==="?denied";
  const selected=new URLSearchParams(location.search).get("review");
  history.replaceState(null,"","/");
  try{
    let session=await api("/session");
    if(token&&!session.google){await api("/invite",{token});session=await api("/session");}
    csrf=session.csrf;
    show("banner",session.test);
    if(!csrf){
      show("login",session.google);
      gate(denied?"הכניסה לא אושרה":"כניסה לבדיקה",session.google?
        "יש לבחור את חשבון Google שקיבל הרשאה לצפות בסרטונים.":"יש לפתוח קישור כניסה חדש ממחשב המארח.");
      return;
    }
    show("logout");
    if(session.reviews){
      own=session.role;
      target=session.reviews.includes(selected)?selected:own;
      if(target!==own)history.replaceState(null,"","/?review="+target);
      for(const role of [own,...session.reviews.filter(r=>r!==own)]){
        $("review").add(new Option(role===own?"הבדיקה שלי":reviewNames[role],role));
      }
      $("review").value=target;
      show("team");
    }
    await list();
  }catch{gate("לא ניתן להיכנס","בדקו את החיבור או בקשו קישור כניסה חדש ממחשב המארח.");}
}
function fillMenu(items){
  clips=items;
  menu.replaceChildren();
  for(const v of clips)menu.add(new Option(fmt(v)+(v.done?"  ✓":""),v.id));
}
function selectCurrent(){
  menu.value=clip.id;
  text("position",(menu.selectedIndex+1)+" מתוך "+clips.length);
}
async function list(){
  const items=await api("/videos");
  if(!items.length){
    gate("אין סרטונים לבדיקה","סרטונים יופיעו כאן לאחר שיוקצו לבדיקה.");
    show("refresh");return;
  }
  fillMenu(items);
  let preferred=positionFor("clip");
  await openClip(clips.find(v=>v.id===preferred)?.id??clips.find(v=>!v.done)?.id??clips[0].id);
}
// Pick up batch additions on return without reopening the film or replacing review data.
let checkingList=false;
async function checkList(){
  const ready=()=>!document.hidden&&!locked()&&!editing&&!$("confirm").open&&!reasonDialog.open;
  if(checkingList||!csrf||!ready())return;
  const current=clip, role=target;
  checkingList=true;
  try{
    if(!current){
      if(!$("refresh").hidden)await list();
      return;
    }
    const items=await api("/videos");
    if(!ready()||clip!==current||role!==target||!items.some(v=>v.id===current.id))return;
    if(items.length===clips.length&&items.every((v,i)=>v.id===clips[i].id))return;
    fillMenu(items);
    selectCurrent();
    controls();
  }catch{
    // The loaded review and any save error must remain visible if the connection drops.
  }finally{checkingList=false;}
}
document.addEventListener("visibilitychange",checkList);
window.addEventListener("focus",checkList);
async function openClip(id){
  if(!id||editing||locked())return;
  loading=true;controls();warn();film.pause();status("בטעינה…");
  try{
    const next=await api("/videos/"+id);
    const saved=Number(positionFor(id)||0);
    const encoded=next.pendingKey;delete next.pendingKey;
    clip=next;editOther=false;selectCurrent();remember("clip",id);
    show("gate",false);show("desk");show("chooser");show("playError",false);
    $("seek").max=clip.durationMs;text("length",clock(clip.durationMs));
    film.onloadedmetadata=()=>{
      film.playbackRate=Number($("rate").value);
      if(saved>0 && saved<clip.durationMs-100)film.currentTime=saved/1000;
    };
    film.src="/media/"+id;
    pairIndex=-1;tab="all";$("filter").value="";$("list").scrollTop=0;render();savedStatus();
    await recoverEdit(encoded);
  }catch{
    if(clip)menu.value=clip.id;
    status("לא נטען",true);warn("הסרטון אינו זמין כרגע. יש לטעון מחדש.",false,true);
  }finally{loading=false;controls();}
}
function changeVideo(d){
  if(editing||locked())return;
  openClip(clips[menu.selectedIndex+d]?.id);
}
menu.onchange=()=>openClip(menu.value);
$("review").onchange=()=>{
  if(locked()||editing){$("review").value=target;return;}
  const selected=$("review").value;
  loading=true;controls();film.pause();
  location.replace(selected===own?"/":"/?review="+selected);
};
$("enableEdit").onclick=()=>{
  if(locked()||editing||target===own)return;
  if(!editOther&&!confirm("לערוך את "+reviewNames[target]+" בסרטון הזה? השינויים יישמרו בבדיקה זו ויירשמו על שמך."))return;
  editOther=!editOther;
  render();
};
$("prev").onclick=()=>changeVideo(-1);$("next").onclick=()=>changeVideo(1);
$("refresh").onclick=$("reload").onclick=()=>{if(busy||(unsaved&&!persisted))return;unsaved=null;editing=null;location.reload();};
$("logout").onclick=async()=>{
  if(editing&&!confirm("לצאת בלי לשמור את העריכה הנוכחית?"))return;
  try{await api("/logout",{});try{sessionStorage.clear();}catch{}editing=null;location.reload();}
  catch{warn("היציאה נכשלה. יש לבדוק את החיבור ולנסות שוב.");}
};
window.addEventListener("beforeunload",e=>{
  if(editing||unsaved||busy){e.preventDefault();e.returnValue="";}
});
window.addEventListener("pageshow",e=>{if(e.persisted)location.reload();});

function rows(){
  const decisions=clip.decisions;
  return [...clip.records.map(r=>{
    const d=decisions[r.id];
    return {...r,...d?.event,raw:r,action:d?.action,pair:d?.pair,reason:d?.reason};
  }),...clip.manual.map(r=>({...r,source:"H",action:"add"})),
    ...clip.dismissedManual.map(r=>({...r,source:"H",action:"reject"}))].sort((a,b)=>a.startMs-b.startMs);
}
// The server returns all counts and the next window of unresolved pairs.
// Only the editor preview uses uncommitted browser input.
let pairIndex=-1;
function unfinished(){
  return !clip || !!(clip.pendingIds.length || clip.overlapCount || clip.negativeConflicts.length);
}
function savedStatus(){
  status(clip.done?"✓ הבדיקה הושלמה":"✓ טיוטה נשמרה");
  $("saved").dataset.draft=String(!clip.done);
}
// Mirror clinician.adjudication.conflict_kind for a proposed unsaved edit.
// The server supplies the final decisions and checks every save.
function previewConflict(draft, row){
  if(!intersects(draft,row))return false;
  const event=row.action==="edit"||!["Absent","Unclear"].includes(row.status);
  if(draft.key!==row.key)
    return event&&((draft.key==="gaze"&&row.key==="away")||(draft.key==="away"&&row.key==="gaze"));
  if(!event||draft.startMs!==row.startMs||draft.endMs!==row.endMs)return true;
  return (row.pair||[row.id]).some(id=>draft.origins.has(id[0]));
}
function previewWarnings(){
  if(!editing)return;
  const startMs=Math.round($("start").valueAsNumber*1000);
  const point=$("instant").checked, end=point?startMs+1:Math.round($("end").valueAsNumber*1000);
  const valid=Number.isFinite(startMs)&&Number.isFinite(end)&&startMs>=0&&end>startMs&&end<=clip.durationMs;
  const exclude=new Set([editing.id,...(editing.pair||[]),$("also").value]);
  const pending=clip.pendingIds.filter(id=>!exclude.has(id)).length;
  const key=$("measure").value;
  const origins=new Set([...exclude].filter(Boolean).map(id=>id[0]));
  if(!editing.id)origins.add("H");
  const draft={key,startMs,endMs:point?null:end,origins};
  const hits=valid?rows().filter(r=>r.action!=="reject"&&!exclude.has(r.id)&&
    (!r.pair||r.pair[0]===r.id)&&previewConflict(draft,r)):[];
  const warnings=[];
  if(valid&&clip.records.some(r=>clip.decisions[r.id]?.reason==="no_event"&&r.key===key&&
        r.startMs<end&&startMs<(r.endMs??r.startMs+1)))
    warnings.push("סימון זה סותר דחייה קודמת של אותו מדד. לאחר השמירה יש לבדוק את סיבת הדחייה.");
  if(hits.length){
    const labels=hits.slice(0,3).map(r=>names[r.key]+" ("+(r.source==="H"?"ידני":r.id)+")");
    warnings.push("התנגשויות עם הסימון הזה ("+hits.length+") — "+labels.join(" · ")+(hits.length>3?"…":""));
  }
  if(clip.overlapCount>clip.overlaps.length || clip.overlaps.some(ids=>ids.every(id=>!exclude.has(id))))
    warnings.push("יש התנגשויות נוספות לבדיקה בסרטון.");
  if(pending)warnings.push("סימונים שעדיין ממתינים להחלטה — "+pending);
  if(warnings.length)warnings.push("אפשר לשמור טיוטה ולהמשיך בבדיקה. לפני הסיום יש להכריע בכל הסימונים ולפתור את ההתנגשויות והסתירות.");
  text("draftHint",warnings.join("\n"));
  show("draftHint",!!warnings.length);
}
function sourceLabel(r){
  const code=r.source==="H"?"":(r.pair?.join(" + ")||r.id);
  return r.action==="edit"?"תיקון ידני · "+code:sources[r.source]+(code?" · "+code:"");
}
function describeChoice(r){
  const note=r.action!=="edit"&&states[r.status]?" ("+states[r.status]+")":"";
  // Isolate both timestamps as a single left-to-right range in Hebrew text.
  return sourceLabel(r)+" — "+names[r.key]+note+" · \u2066"+span(r)+"\u2069";
}
// A rejection labels the original predictions, never an inferred interval.
const reasonLabels={
  no_event:"האירוע לא התרחש",
  incorrect_status:"הקביעה המקורית שגויה",
  wrong_timing:"תזמון שגוי",
  wrong_type:"סוג אירוע שגוי",
  duplicate:"סימון כפול של אותו אירוע",
  insufficient_evidence:"אין מספיק מידע חזותי להכרעה"
};
const reasonDialog=$("reasonDialog");
let rejecting=null;
function intersects(a,b){
  return a.startMs<(b.endMs??b.startMs+1)&&b.startMs<(a.endMs??a.startMs+1);
}
function reasonPrompt(row,change={action:"reject",id:row.id},kept=null){
  if(locked()||!canEdit()||clip.done||reasonDialog.open)return;
  film.pause();
  const ids=row.pair||[row.id];
  const originals=clip.records.filter(r=>ids.includes(r.id));
  const assertion=originals.every(r=>["Visible","Likely","Marked"].includes(r.status));
  const conflict=assertion&&rows().some(r=>!ids.includes(r.id)&&
    (r.action==="add"||r.action==="edit"||
      ((r.action==="accept"||r.id===kept?.id)&&!["Unclear","Absent"].includes(r.status)))&&
    originals.some(raw=>raw.key===r.key&&intersects(raw,r)));
  rejecting=change;
  text("reasonTitle",row.action==="reject"?"עדכון סיבת הדחייה":"סיבת הדחייה");
  const cards=$("rejectRows");
  cards.replaceChildren();
  for(const raw of originals){
    const card=node("div");
    const when=node("bdi","clock",span(raw));when.dir="ltr";
    card.append(node("span","chip "+raw.source,sourceLabel(raw)),
      node("strong","",names[raw.key]+(states[raw.status]?" · "+states[raw.status]:"")),when);
    cards.append(card);
  }
  show("keepSummary",!!kept);
  text("keepSummary",kept?"הסימון שיישמר — "+describeChoice(kept):"");
  const group=$("reasonOptions");
  for(const old of group.querySelectorAll("label"))old.remove();
  const previous=clip.decisions[row.id]?.reason;
  for(const [value,label] of Object.entries(reasonLabels)){
    if(value===(assertion?"incorrect_status":"no_event"))continue;
    const option=node("label"),input=node("input");
    input.type="radio";input.name="reason";input.value=value;input.required=true;
    input.disabled=value==="no_event"&&conflict;
    input.checked=!input.disabled&&value===previous;
    option.append(input,label);
    group.append(option);
  }
  $("reasonNote").dataset.warning=String(conflict);
  text("reasonNote",conflict?"באותו זמן כבר קיים סימון חיובי לאותו מדד. אם מדובר באותו אירוע, בחרו בסימון כפול או בתזמון שגוי.":
    !assertion?"המקור לא קבע שהאירוע התרחש. דחייה זו לא תיחשב לזיהוי חיובי שגוי.":
    "רק בחירה ב״האירוע לא התרחש״ יוצרת דוגמה שלילית. אם ידוע התיקון, אפשר לחזור ולבחור בעריכה.");
  text("saveReason",kept?"שמירת ההכרעה":row.action==="reject"?"עדכון הסיבה":"שמירת הדחייה");
  $("saveReason").disabled=!group.querySelector("input:checked");
  reasonDialog.showModal();
  reasonDialog.scrollTop=0;
}
$("reasonOptions").onchange=()=>{$("saveReason").disabled=false;};
$("cancelReason").onclick=()=>reasonDialog.close();
reasonDialog.onclose=()=>{if(!reasonDialog.open)rejecting=null;};
$("reasonForm").onsubmit=e=>{
  e.preventDefault();
  const selected=$("reasonOptions").querySelector("input:checked:enabled");
  if(!selected||!rejecting||locked()||!canEdit()||clip.done)return;
  const change={...rejecting,reason:selected.value};
  reasonDialog.close();
  save(change);
};
$("showContradiction").onclick=()=>{
  if(locked())return;
  browse("all");
  const first=activeRows.find(([,r])=>clip.negativeConflicts.includes(r.id));
  if(!first)return;
  const [card,row]=first;
  seek(row.startMs);
  $("list").scrollTop=card.offsetTop-$("list").firstChild.offsetTop;
  card.scrollIntoView({block:"nearest"});
};

function resolvePair(a,b,keep){
  if(locked()||!canEdit()||clip.done)return;
  const kept=keep===a.id?a:b, dropped=kept===a?b:a;
  const change={action:"resolve",id:a.id,other:b.id,keep};
  if(dropped.source!=="H")return reasonPrompt(dropped,change,kept);
  const question="לשמור רק את הסימון הזה?\n"+describeChoice(kept)+"\n\nהסימון הבא יידחה\n"+describeChoice(dropped);
  if(confirm(question))save(change);
}
function renderChecks(all){
  const count=clip.overlapCount, pending=clip.pendingIds.length;
  const messages=[];
  if(pending)messages.push("לבדיקה ("+pending+")");
  if(count)messages.push("התנגשויות ("+count+")");
  const conflicts=clip.negativeConflicts.length;
  if(conflicts)messages.push("סתירות ("+conflicts+")");
  show("showContradiction",!!conflicts);
  text("blockers",messages.length?"הבדיקה טרם הושלמה · "+messages.join(" · "):"");
  show("attention",messages.length>0);
  show("showPairs",count>0);
  show("showPending",pending>0);
  if(!count)pairIndex=-1;
  const open=pairIndex>=0;
  show("pairs",open);show("list",!open);show("filters",!open);
  $("pairRows").replaceChildren();
  if(!open)return;
  pairIndex=Math.min(pairIndex,clip.overlaps.length-1);
  // Show clinical additions/corrections first, then AI, then program. No default choice.
  const order=r=>r.source==="H"||r.action==="edit"?0:r.source==="A"?1:2;
  const [a,b]=clip.overlaps[pairIndex].map(id=>all.find(r=>r.id===id)).sort((x,y)=>order(x)-order(y));
  const [label,hint]={
    timing:["פער בתזמון","המקורות מציינים את אותו מדד בזמנים שונים. בחרו את התזמון הנכון או תקנו את הזמנים בעריכה."],
    duplicate:["כפילות","שני סימונים מאותו מקור מתארים את אותו מדד בזמנים חופפים. בחרו אחד או תקנו את הזמנים."],
    direction:["סתירה בכיוון המבט","מבט למצלמה והסטת מבט אינם יכולים לחול באותו רגע. בדקו את כיוון המבט ואת זמני המעבר."],
    status:["מחלוקת על הממצא","המקורות חלוקים לגבי קיום האירוע. בדקו את הממצא ותקנו את הסימון לפי הצורך."]
  }[clip.overlapKinds[pairIndex]];
  text("pairTitle",label+" · "+(pairIndex+1)+" מתוך "+count);
  text("pairHint",hint);
  if(count>clip.overlaps.length)$("pairHint").append(" התנגשויות נוספות יוצגו לאחר ההכרעה.");
  for(const r of [a,b]){
    const card=node("div"), info=node("div","source");
    info.append(node("span","chip "+(r.action==="edit"?"H":r.source),sourceLabel(r)));
    if(states[r.status]&&r.action!=="edit")info.append(node("span","",states[r.status]));
    if(!r.action)info.append(node("span","","טרם נבדק"));
    else if(r.action==="accept")info.append(node("b","verdict","אושר"));
    const jump=node("button","jump title");
    jump.append(node("span","",names[r.key]),node("span","clock",span(r)));
    jump.onclick=()=>seek(r.startMs);
    card.append(info,jump);
    if(["Absent","Unclear"].includes(r.status)&&r.action!=="edit")
      card.append(node("p","source","אישור הקביעה לא יוסיף אירוע חיובי."));
    if(canEdit()){
      const buttons=node("div","actions");
      actions(buttons,"לשמור רק את זה",()=>resolvePair(a,b,r.id),"agree");
      actions(buttons,"עריכה",()=>editor(r));
      if(r.source!=="H")actions(buttons,"דחייה",()=>reasonPrompt(r),"reject");
      else actions(buttons,"מחיקה",()=>{if(confirm("למחוק את האירוע הידני?"))save({action:"remove",id:r.id});},"reject");
      card.append(buttons);
    }
    $("pairRows").append(card);
  }
  show("pairNav",clip.overlaps.length>1);
  show("previousPair",pairIndex>0);
  show("nextPair",pairIndex+1<clip.overlaps.length);
  $("pairs").scrollTop=0;
}
function seekPair(number){
  const ids=clip.overlaps[number];
  seek(Math.max(...rows().filter(r=>ids.includes(r.id)).map(r=>r.startMs)));
}
function reviewPair(number){
  if(locked()||!clip.overlaps[number])return;
  pairIndex=number;$("filter").value="";tab="all";render();
  seekPair(number);
  $("pairTitle").focus({preventScroll:true});
  $("pairTitle").scrollIntoView({block:"nearest"});
}
function browse(filter){
  if(locked())return;
  pairIndex=-1;tab=filter;$("filter").value="";$("list").scrollTop=0;render();
  $("list").querySelector("article")?.scrollIntoView({block:"nearest"});
}
$("showPairs").onclick=()=>reviewPair(0);
$("showPending").onclick=()=>browse("pending");
$("previousPair").onclick=()=>reviewPair(pairIndex-1);
$("nextPair").onclick=()=>reviewPair(pairIndex+1);
$("backToList").onclick=()=>browse("all");

function seek(ms,pause=true){
  if(!clip)return;
  if(pause)film.pause();
  film.currentTime=Math.max(0,Math.min(clip.durationMs,ms))/1000;
  syncTime();
}
function syncTime(){
  if(!clip || !$("desk").getClientRects().length)return;
  const t=now();
  text("now",clock(t));$("seek").value=t;$("needle").style.left=(t/clip.durationMs*100)+"%";
  for(const source of ["A","P"]){
    const visible=clip.records.filter(r=>r.source===source&&r.startMs<=t&&t<(r.endMs??r.startMs+90)
      &&(!$("filter").value||$("filter").value===r.key)&&clip.decisions[r.id]?.action!=="reject");
    const label=visible.map(r=>names[r.key]+(["Unclear","Absent","Possible","Likely"].includes(r.status)?" ("+states[r.status]+")":"")).join(" · ");
    const el=$("read"+source);
    if(el.textContent!==(label||"—")){el.textContent=label||"—";el.title=label;}
  }
  for(const [el,r] of [...activeRows,...ticks]){
    const current=r.startMs<=t&&t<(r.endMs??r.startMs+90);
    el.classList.toggle(el.tagName==="ARTICLE"?"active":"hot",current);
  }
}
function play(){
  if(film.paused) film.play().catch(()=>show("playError"));
  else film.pause();
}
function step(sign) {
  const t=now(), frames=clip.frames;
  const target=sign<0?frames.findLast(x=>x<t-1)??0:frames.find(x=>x>t+1)??clip.durationMs;
  seek(target);
}
film.onclick=$("play").onclick=play;
$("back").onclick=()=>step(-1);$("forward").onclick=()=>step(1);
$("seek").oninput=()=>seek(Number($("seek").value),false);
$("rate").onchange=()=>film.playbackRate=Number($("rate").value);
$("mute").onclick=()=>{
  film.muted=!film.muted;
  $("sound").setAttribute("d",film.muted?"M16 9l6 6m-6 0l6-6":"M16 8q4 4 0 8m3-11q7 7 0 14");
};
film.onplay=()=>textState(true);film.onpause=()=>textState(false);
function textState(playing){$("glyph").setAttribute("d",playing?"M6 4h4v16H6zM14 4h4v16h-4z":"M7 4 20 12 7 20Z");}
film.onseeked=syncTime;
film.ontimeupdate=()=>{
  if(clip&&film.readyState){remember(clip.id,now());syncTime();}
};
film.onerror=()=>{if(clip && film.getAttribute("src"))show("playError");};
if("requestVideoFrameCallback" in film){
  const tick=()=>{syncTime();film.requestVideoFrameCallback(tick);};
  film.requestVideoFrameCallback(tick);
}
function timeline(all){
  ticks=[];$("lanes").replaceChildren();
  const human=all.filter(r=>r.action&&(r.action==="edit"||r.action==="add")&&(!r.pair||r.pair[0]===r.id));
  show("mine",human.length>0);
  for(const source of ["P","A","H"]){
    if(source==="H"&&!human.length)continue;
    const rail=node("div","lane "+source);
    rail.onclick=e=>{
      const mark=e.target.closest(".tick");
      seek(mark?Number(mark.dataset.ms):clip.durationMs*(e.clientX-rail.getBoundingClientRect().left)/rail.clientWidth);
      if(mark&&!editing){
        const hit=activeRows.find(([,r])=>r.id===mark.dataset.id);
        if(hit)$("list").scrollTop=hit[0].offsetTop-$("list").firstChild.offsetTop;
      }
    };
    for(const r of source==="H"?human:clip.records.filter(x=>x.source===source)){
      if($("filter").value&&$("filter").value!==r.key)continue;
      const faded=source!=="H" && (clip.decisions[r.id]?.action==="reject"||["Absent","Unclear"].includes(r.status));
      const mark=node("span","tick"+(faded?" pale":""));
      mark.style.left=(r.startMs/clip.durationMs*100)+"%";
      mark.style.width=((r.endMs??r.startMs)-r.startMs)/clip.durationMs*100+"%";
      if(faded)mark.style.zIndex="0";else mark.style.zIndex="1";
      mark.title=names[r.key]+" · "+span(r);mark.dataset.ms=r.startMs;mark.dataset.id=r.id;rail.append(mark);ticks.push([mark,r]);
    }
    $("lanes").append(rail);
  }
}
function render(){
  const all=rows(), count=Object.keys(clip.decisions).length, list=$("list"), old=list.scrollTop;
  const agreements=new Set(clip.agreementIds);
  const conflicts=new Set(clip.negativeConflicts);
  $("team").dataset.mode=editOther?"edit":target===own?"own":"view";
  show("enableEdit",target!==own);
  text("enableEdit",editOther?"חזרה לצפייה":"הפעלת עריכה");
  show("add",canEdit()&&!clip.done);show("finish",canEdit());show("readOnly",!canEdit());
  text("progress",(clip.done?"הבדיקה הושלמה · ":"")+count+" מתוך "+clip.records.length+" נבדקו");
  text("finish",clip.done?"פתיחת הבדיקה מחדש":"סיום בדיקת הסרטון");
  menu.selectedOptions[0].textContent=fmt(clip)+(clip.done?"  ✓":"");
  const filter=$("filter"), selected=filter.value;
  filter.replaceChildren(new Option("כל הסוגים",""));
  for(const [key,name] of Object.entries(names)) if(all.some(r=>r.key===key))filter.add(new Option(name,key));
  if([...filter.options].some(o=>o.value===selected))filter.value=selected;
  list.replaceChildren();activeRows=[];
  for(const b of $("tabs").children)b.setAttribute("aria-pressed",String(b.dataset.filter===tab));
  for(const r of all){
    if((filter.value&&r.key!==filter.value)||(tab==="pending"&&r.action)||(tab==="reviewed"&&!r.action))continue;
    const card=node("article",r.action==="reject"?"rejected":"");
    card.dataset.id=r.id;
    const jump=node("button","jump title");
    const when=node("span","clock",span(r));when.dir="ltr";
    jump.append(node("span","",names[r.key]),when);jump.title="מעבר לזמן המסומן";
    jump.onclick=()=>seek(r.startMs);
    const info=node("div","source");
    info.append(node("span","chip "+r.source,sources[r.source]+(r.source==="H"?"":" · "+r.id)));
    if(states[r.status]&&r.action!=="edit")info.append(node("span","",states[r.status]));
    if(r.action)info.append(node("b","verdict",verdicts[r.action]+(r.pair?" · אוחד עם "+r.pair.find(x=>x!==r.id):"")));
    if(agreements.has(r.pair?.[0]??r.id))info.append(node("span","verdict","התאמה בין מקורות"));
    card.append(jump,info);
    if(r.action==="reject"&&r.source!=="H"){
      card.append(node("p","reasonLabel",reasonLabels[r.reason]||"דחייה קודמת ללא סיבה מתועדת"));
      if(conflicts.has(r.id)){
        card.classList.add("hasConflict");
        card.append(node("p","reasonConflict","הדחייה סותרת אירוע שאושר באותו זמן. יש לשנות את הסיבה או לתקן את הסימון."));
      }
    }
    if(r.action==="edit"){
      const original=node("button","clock","מקור · "+names[r.raw.key]+"  "+span(r.raw));
      original.onclick=()=>seek(r.raw.startMs);card.append(original);
    }
    if(!clip.done&&canEdit()){
      const box=node("div","actions");
      const send=action=>save({action,id:r.id});
      if(!r.action)actions(box,["Absent","Unclear"].includes(r.status)?"אישור הממצא":"✓ אישור",()=>send("accept"),"agree");
      if(r.action!=="reject")actions(box,"עריכה",()=>editor(r));
      if(r.source==="H"&&r.action==="reject")actions(box,"החזרת סימון",()=>send("restore"));
      else if(r.source==="H")actions(box,"מחיקה",()=>{if(confirm("למחוק את האירוע הידני?"))send("remove");},"reject");
      else{
        if(r.action!=="reject")actions(box,"דחייה",()=>reasonPrompt(r),"reject");
        else actions(box,r.reason?"שינוי סיבה":"הוספת סיבה",()=>reasonPrompt(r));
        if(r.action)actions(box,r.pair?"ביטול האיחוד":"ביטול החלטה",()=>send("reset"));
      }
      card.append(box);
    }
    list.append(card);activeRows.push([card,r]);
  }
  if(!list.childElementCount)list.append(node("div","empty",tab==="pending"?"אין סימונים נוספים לבדיקה":"אין סימונים בתצוגה זו"));
  list.scrollTop=old;renderChecks(all);timeline(all);controls();syncTime();
}
$("tabs").onclick=ev=>{if(ev.target.dataset.filter){tab=ev.target.dataset.filter;$("list").scrollTop=0;render();}};
$("filter").onchange=()=>{$("list").scrollTop=0;render();};

function editor(r=null){
  film.pause();editing=r??{};
  if(r)seek(r.startMs);
  text("editTitle",r?"עריכת סימון · "+(r.source==="H"?"ידני":r.id):"הוספת אירוע שהוחמץ");
  $("measure").value=r?.key||$("filter").value||"away";
  $("editor").scrollTop=0;
  $("start").value=sec(r?.startMs??now());$("end").value=r?.endMs!=null?sec(r.endMs):"";
  $("start").max=sec(clip.durationMs-1);$("end").max=sec(clip.durationMs);
  $("instant").checked=!!r&&r.endMs==null;
  $("also").replaceChildren(new Option("ללא איחוד",""));
  if(r&&r.source!=="H"&&!r.pair){
    const related=clip.records.filter(x=>x.key===r.key&&r.source!==x.source&&!clip.decisions[x.id])
      .sort((a,b)=>Math.abs(a.startMs-r.startMs)-Math.abs(b.startMs-r.startMs));
    for(const x of related)$("also").add(new Option(sources[x.source]+" "+x.id+" · "+span(x),x.id));
  }
  show("linkLabel",$("also").options.length>1);
  text("formError","");show("browse",false);show("editor");togglePoint();controls();previewWarnings();
  $("editor").scrollTop=0;
  $("editor").scrollIntoView({block:"nearest"});
}
function togglePoint(){
  $("end").disabled=$("instant").checked;
  $("markEnd").disabled=$("instant").checked;
}
$("editForm").oninput=previewWarnings;
$("instant").onchange=()=>{togglePoint();previewWarnings();};
$("also").onchange=previewWarnings;
$("add").onclick=()=>editor();
function closeEdit(){
  editing=null;show("editor",false);show("browse");controls();
}
$("cancel").onclick=closeEdit;
function mark(field) {
  film.pause();$(field).value=sec(now());text("formError","");previewWarnings();
}
$("markStart").onclick=()=>mark("start");$("markEnd").onclick=()=>mark("end");
$("editForm").onsubmit=ev=>{
  ev.preventDefault();if(!editing||locked())return;
  const startMs=Math.round($("start").valueAsNumber*1000);
  const endMs=$("instant").checked?null:Math.round($("end").valueAsNumber*1000);
  if(endMs!==null&&endMs<=startMs){text("formError","זמן הסיום חייב להיות מאוחר מזמן ההתחלה.");return;}
  const event={key:$("measure").value,startMs,endMs};
  save({action:editing.id?"edit":"add",id:editing.id,event,also:$("also").value});
};
$("finish").onclick=()=>{
  film.pause();
  if(clip.done)return save({action:"reopen"});
  if(unfinished()||locked()||editing||!canEdit())return;
  text("summary","כל הסימונים נבדקו ואין התנגשויות או סתירות שטרם הוכרעו. לסיים את הבדיקה?");
  $("confirm").showModal();
};
$("keep").onclick=()=>$("confirm").close();
$("complete").onclick=()=>{$("confirm").close();if(!unfinished())save({action:"finish"});};

let pendingStore=null, persisted=false, retryTimer=0, failures=0, reconnect=false;
const memoryOnly=" אין עותק בדפדפן. אל תסגרו את הלשונית.";
function pendingText(){
  const {action,id,event,other,keep,reason,also}=unsaved.change;
  const labels={accept:"אישור",reject:"דחייה",edit:"תיקון",add:"הוספה",finish:"סיום",reopen:"פתיחה מחדש",
    reset:"ביטול החלטה",remove:"מחיקה",restore:"שחזור",resolve:"הכרעה בהתנגשות"};
  return [labels[action]||action,id,other,keep,also,reason,event&&names[event.key],event&&span(event)].filter(Boolean).join(" · ");
}
function offer(message,retry=true,reload=false){
  status("השמירה לא אושרה",true);
  warn(message+" "+pendingText()+(persisted?"":memoryOnly),retry,reload);
  show("discardPending");
}
async function recoverEdit(encoded){
  pendingStore=null;persisted=false;failures=0;reconnect=false;
  try {
    pendingStore=await PendingEdits.open(encoded);
    const items=await pendingStore.read();
    if(!items.length)return;
    unsaved=items[0];persisted=true;
    offer("נמצא שינוי קודם ללא אישור שמירה. לחצו על ניסיון נוסף כדי לבדוק ולשמור אותו לפי הצורך.");
  }catch{
    warn("שחזור מקומי אינו זמין. המתינו לאישור השרת לפני סגירת הלשונית.");
  }
}
function clearPending(){
  clearTimeout(retryTimer);
  if(persisted)try{pendingStore.remove(unsaved);}catch{/* An acknowledged ID is safe to replay. */}
  unsaved=null;persisted=false;failures=0;reconnect=false;
  show("discardPending",false);
}
$("discardPending").onclick=()=>{
  if(!unsaved||busy||!confirm("לוותר על השינוי המקומי ולטעון את גרסת השרת? פעולה זו לא תבטל שינוי שכבר נשמר בשרת."))return;
  clearPending();editing=null;location.reload();
};
async function save(change){
  if(busy||loading||!clip)return;
  if(!canEdit()){
    if(!unsaved||!confirm("לחדש את עריכת "+reviewNames[target]+" בסרטון הזה ולנסות לשמור בשמך?"))return;
    editOther=true;
  }
  if(!unsaved){
    if(!change)return;
    unsaved={requestId:crypto.randomUUID(),revision:clip.revision,change};
  }
  const intent=unsaved.change;
  clearTimeout(retryTimer);reconnect=false;
  warn();show("discardPending",false);busy=true;controls();status("שומר…");
  try{
    if(!persisted&&pendingStore)try{await pendingStore.put(unsaved);persisted=true;}catch{/* Memory only. */}
    const updated=await api("/videos/"+clip.id,unsaved);
    if(updated?.id!==clip.id||!Number.isInteger(updated.revision)||updated.revision<=unsaved.revision)
      throw Error("Unconfirmed response");
    clip=updated;clearPending();
    if(editing)closeEdit();
    if(["add","edit","finish","reopen"].includes(intent.action)){
      tab="all";$("filter").value="";
    }
    savedStatus();render();
    if(pairIndex>=0)seekPair(pairIndex);
    if(intent.event&&pairIndex<0){
      const item=activeRows.find(([,r])=>r.id===(intent.id||clip.manual.at(-1)?.id));
      if(item)$("list").scrollTop=Math.max(0,item[0].offsetTop-$("list").firstChild.offsetTop-30);
    }
    if(pendingStore&&(await pendingStore.read()).length)
      warn("יש שינויים נוספים בדפדפן ללא אישור שמירה. טענו מחדש כדי לבדוק אותם.",false,true);
  }catch(e){
    if(!unsaved){warn("השרת אישר את השמירה. טענו מחדש לעדכון התצוגה.",false,true);return;}
    if(e.status===409)offer("הגרסה בשרת השתנתה. השינוי המקומי לא ידרוס אותה. רשמו את פרטי השינוי ובדקו אותם מול הגרסה העדכנית.",false,persisted);
    else if([401,403,404].includes(e.status))offer(persisted?
      "הגישה אינה זמינה. היכנסו שוב באותו דפדפן ופתחו את אותה בדיקה וסרטון.":
      "התחברו שוב בלשונית אחרת ובדקו את השינוי האחרון.",false,persisted);
    else if(e.status===400){clearPending();status("השינוי נדחה",true);warn("הסימון לא נשמר. בדקו את סוג האירוע ואת הזמנים.");}
    else{
      const wait=Math.min(30,2**Math.min(++failures,5));
      reconnect=true;
      offer((e.status===503?"בעיה בשמירה או בגיבוי בשרת. עדכנו את מנהל המערכת.":"אין אישור מהשרת.")+
        " ניסיון חוזר בעוד "+wait+" שניות.");
      retryTimer=setTimeout(()=>{if(unsaved&&reconnect)save();},wait*1000);
    }
  }finally{busy=false;controls();}
}
$("retry").onclick=()=>save();
window.addEventListener("online",()=>{if(unsaved&&reconnect)save();});
window.addEventListener("keydown",e=>{
  if(!clip||$("confirm").open||reasonDialog.open||e.target.matches("input,select,textarea")||e.ctrlKey||e.altKey||e.metaKey)return;
  if(e.code==="Space"&&!e.target.matches("button")){e.preventDefault();play();}
  if(["ArrowRight","ArrowLeft"].includes(e.key)){e.preventDefault();step(e.key==="ArrowRight"?1:-1);}
  if(editing&&!locked()&&e.code==="KeyI")mark("start");
  if(editing&&!locked()&&e.code==="KeyO"&&!$("instant").checked)mark("end");
});
start();
