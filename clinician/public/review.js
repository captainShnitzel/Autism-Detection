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
function status(value,error=false){text("saved",value);$("saved").dataset.error=String(error);}
function locked(){return !!(busy||unsaved||loading);}
function controls(){
  const hold=locked();
  menu.disabled=hold||!!editing;
  $("review").disabled=$("enableEdit").disabled=menu.disabled;
  $("prev").disabled=menu.disabled||menu.selectedIndex<=0;
  $("next").disabled=menu.disabled||menu.selectedIndex>=clips.length-1;
  $("add").disabled=hold||!!editing||!!clip?.done;
  for(const key of ["commit","cancel","finish","logout","complete"]) $(key).disabled=hold;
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
  let preferred=sessionStorage.getItem("clip");
  await openClip(clips.find(v=>v.id===preferred)?.id??clips.find(v=>!v.done)?.id??clips[0].id);
}
// Pick up batch additions on return without reopening the film or replacing review data.
let checkingList=false;
async function checkList(){
  const ready=()=>!document.hidden&&!locked()&&!editing&&!$("confirm").open;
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
    const saved=Number(sessionStorage.getItem(id)||0);
    clip=next;editOther=false;selectCurrent();sessionStorage.setItem("clip",id);
    show("gate",false);show("desk");show("chooser");show("playError",false);
    $("seek").max=clip.durationMs;text("length",clock(clip.durationMs));
    film.onloadedmetadata=()=>{
      film.playbackRate=Number($("rate").value);
      if(saved>0 && saved<clip.durationMs-100)film.currentTime=saved/1000;
    };
    film.src="/media/"+id;
    tab="all";$("filter").value="";$("list").scrollTop=0;render();status("✓ נשמר");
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
$("refresh").onclick=$("reload").onclick=()=>{unsaved=null;editing=null;location.reload();};
$("logout").onclick=async()=>{
  if(editing&&!confirm("לצאת בלי לשמור את העריכה הנוכחית?"))return;
  try{await api("/logout",{});sessionStorage.clear();editing=null;location.reload();}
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
    return {...r,...d?.event,raw:r,action:d?.action,pair:d?.pair};
  }),...clip.manual.map(r=>({...r,source:"H",action:"add"}))].sort((a,b)=>a.startMs-b.startMs);
}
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
  if(clip&&film.readyState){sessionStorage.setItem(clip.id,now());syncTime();}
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
  $("team").dataset.mode=editOther?"edit":target===own?"own":"view";
  show("enableEdit",target!==own);
  text("enableEdit",editOther?"חזרה לצפייה":"הפעלת עריכה");
  show("add",canEdit());show("finish",canEdit());show("readOnly",!canEdit());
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
    if(states[r.status])info.append(node("span","",states[r.status]));
    if(r.action)info.append(node("b","verdict",verdicts[r.action]+(r.pair?" · אוחד עם "+r.pair.find(x=>x!==r.id):"")));
    card.append(jump,info);
    if(r.action==="edit"){
      const original=node("button","clock","מקור · "+names[r.raw.key]+"  "+span(r.raw));
      original.onclick=()=>seek(r.raw.startMs);card.append(original);
    }
    if(!clip.done&&canEdit()){
      const box=node("div","actions");
      const send=action=>save({action,id:r.id});
      if(!r.action)actions(box,["Absent","Unclear"].includes(r.status)?"אישור הממצא":"✓ אישור",()=>send("accept"),"agree");
      if(r.action!=="reject")actions(box,"עריכה",()=>editor(r));
      if(r.source==="H")actions(box,"מחיקה",()=>{if(confirm("למחוק את האירוע הידני?"))send("remove");},"reject");
      else{
        if(r.action!=="reject")actions(box,"דחייה",()=>send("reject"),"reject");
        if(r.action)actions(box,r.pair?"ביטול האיחוד":"ביטול החלטה",()=>send("reset"));
      }
      card.append(box);
    }
    list.append(card);activeRows.push([card,r]);
  }
  if(!list.childElementCount)list.append(node("div","empty",tab==="pending"?"אין סימונים נוספים לבדיקה":"אין סימונים בתצוגה זו"));
  list.scrollTop=old;timeline(all);controls();syncTime();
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
  text("formError","");show("browse",false);show("editor");togglePoint();controls();
}
function togglePoint(){
  $("end").disabled=$("instant").checked;
  $("markEnd").disabled=$("instant").checked;
}
$("instant").onchange=togglePoint;
$("add").onclick=()=>editor();
function closeEdit(){
  editing=null;show("editor",false);show("browse");controls();
}
$("cancel").onclick=closeEdit;
function mark(field) {
  film.pause();$(field).value=sec(now());text("formError","");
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
  const n=clip.records.length-Object.keys(clip.decisions).length;
  text("summary",n?n+" סימונים טרם נבדקו. הם יישארו ללא הכרעה ולא ייכללו באירועים המאושרים.":"כל הסימונים נבדקו. השינויים נשמרו.");
  $("confirm").showModal();
};
$("keep").onclick=()=>$("confirm").close();
$("complete").onclick=()=>{$("confirm").close();save({action:"finish",allowPending:true});};

async function save(change){
  if(busy||loading||!clip||!canEdit())return;
  if(!unsaved)unsaved={requestId:crypto.randomUUID(),revision:clip.revision,change};
  const intent=unsaved.change;
  warn();busy=true;controls();status("שומר…");
  try{
    const updated=await api("/videos/"+clip.id,unsaved);
    clip=updated;unsaved=null;
    if(editing)closeEdit();
    if(intent.action==="add"||intent.action==="edit"){
      tab="all";$("filter").value="";
    }
    status("✓ נשמר");render();
    if(intent.event){
      const item=activeRows.find(([,r])=>r.id===(intent.id||clip.manual.at(-1)?.id));
      if(item)$("list").scrollTop=Math.max(0,item[0].offsetTop-$("list").firstChild.offsetTop-30);
    }
  } catch(e) {
    status("השמירה לא אושרה",true);
    if(e.status===409)warn("הסרטון השתנה בחלון אחר. טעינה מחדש תציג את הגרסה שנשמרה ותבטל את העריכה המקומית.",false,true);
    else if([401,403,404].includes(e.status))warn("הגישה פגה או הוסרה. התחברו מחדש ובדקו את השינוי האחרון.",false,true);
    else if(e.status===400){unsaved=null;warn("הסימון לא נשמר. בדקו את סוג האירוע ואת הזמנים.");}
    else warn("השמירה לא אושרה. בדקו את החיבור ונסו שוב לפני מעבר לסרטון אחר.",true);
  }finally{busy=false;controls();}
}
$("retry").onclick=()=>save();
window.addEventListener("online",()=>{if(unsaved&&!$("retry").hidden)save();});
window.addEventListener("keydown",e=>{
  if(!clip||$("confirm").open||e.target.matches("input,select,textarea")||e.ctrlKey||e.altKey||e.metaKey)return;
  if(e.code==="Space"&&!e.target.matches("button")){e.preventDefault();play();}
  if(["ArrowRight","ArrowLeft"].includes(e.key)){e.preventDefault();step(e.key==="ArrowRight"?1:-1);}
  if(editing&&!locked()&&e.code==="KeyI")mark("start");
  if(editing&&!locked()&&e.code==="KeyO"&&!$("instant").checked)mark("end");
});
start();
