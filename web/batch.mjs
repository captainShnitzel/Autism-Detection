// Workstation-only batch planner. The detector and single-clip publisher stay in app.mjs.
import {parseVisual} from "./annotations.mjs";

export async function readAnnotations(file) {
  if (file.size>16*1024*1024) throw Error("Choose a visual annotations file under 16 MB.");
  try { return JSON.parse((await file.text()).replace(/^\uFEFF/,"")); }
  catch { throw Error("Choose a valid visual annotations JSON file."); }
}

export function batchDemos(data) {
  if (data?.id!=="gaze-visual-annotations" || data.version!=="1.0" ||
      !Array.isArray(data.videos) || !data.videos.length)
    throw Error("Choose the combined visual annotations JSON (version 1.0).");
  const numbers=new Set(), keys=new Set();
  return data.videos.map(v=>{
    const n=typeof v?.id==="string" && Number(/^demo[_ -]?(\d{1,5})$/i.exec(v.id)?.[1]), key=v?.sha256;
    if (!n || numbers.has(n)) throw Error("Expected unique numbered demos in the annotation file.");
    if (typeof key!=="string" || !/^[0-9a-f]{64}$/.test(key) || keys.has(key))
      throw Error("Check the recording hashes. Each demo must identify exactly one original.");
    keys.add(key);
    numbers.add(n);
    try { return {n,key,visual:parseVisual(data,key)}; }
    catch (error) { return {n,key,error:error.message}; }
  }).sort((a,b)=>a.n-b.n);
}

export function demoStatus(v,data,report) {
  const entry=data.queue[v.key], project=data.projects[v.key], found=data.found.includes(v.key);
  if (entry) {
    if (!entry.enabled) return {type:"bad",label:"Withdrawn"};
    if (!entry.playback) return {type:"bad",label:"Queued · check playback"};
    if (entry.number!==v.n) return {type:"bad",label:"Queued under another label"};
    if (report?.type==="bad") return {type:"bad",label:"Check saved entry · "+report.label};
    return {type:"good",label:report?.label??"Already queued"};
  }
  if (Object.values(data.queue).some(row=>row.number===v.n))
    return {type:"bad",label:"Another recording has this demo number"};
  if (v.error) return {type:"bad",label:v.error};
  if (project?.invalid) return {type:"bad",label:"Check the saved project"};
  if (!found && !project?.linked) return {type:"bad",label:"Locate original",missing:true};
  return {eligible:true,type:report?.type??"",label:report?.label??(found?"Original found":"Ready to add")};
}

// Never count a successful POST alone. A recording must be active with matching playback.
export function verifyQueued(v,queue) {
  const item=queue[v.key];
  if (!item?.enabled || !item.playback || item.number!==v.n)
    throw Error("Could not verify the saved recording and playback. Refresh to check the queue.");
}

export function installBatchQueue({field,request,processClip,isBusy}) {
  const q=name=>field("batch-"+name), dialog=field("batch");
  const excluded=new Set(), reports=new Map();
  let demos=[], data=null, busy=false, running=false, stopping=false;
  function message(value,error=false) {
    q("message").textContent=value;
    q("message").dataset.error=String(error);
  }
  const status=v=>demoStatus(v,data,reports.get(v.key));
  const eligible=()=>data?demos.filter(v=>status(v).eligible):[];
  const selected=()=>eligible().filter(v=>!excluded.has(v.key));
  const needsSearch=v=>{
    const s=status(v);
    return s.missing || (s.eligible && s.type==="bad");
  };

  function controls(){
    const ready=eligible().length, count=selected().length;
    q("all").disabled=busy||!ready;
    q("all").checked=!!ready&&count===ready;
    q("all").indeterminate=!!count&&count!==ready;
    q("load").disabled=q("refresh").disabled=q("close").disabled=busy;
    q("find").disabled=q("browse").disabled=busy||!data||!demos.some(needsSearch);
    q("run").disabled=busy||!count;
    q("run").textContent=running?"Adding demos…":!ready?"Add all missing":
      (count===ready?"Add all missing":"Add selected")+" ("+count+")";
    q("stop").hidden=!running;
    q("stop").disabled=stopping;
  }
  function draw() {
    controls();
    if (!data) return;
    const active=Object.values(data.queue).filter(r=>r.enabled).length;
    q("total").textContent=active+" active · "+Object.keys(data.projects).length+" saved projects";
    const rows=q("rows");
    rows.replaceChildren();
    const list=demos.length?demos:Object.entries(data.queue).map(([key,r])=>({key,n:r.number}));
    if (!list.length) {
      const cell=rows.insertRow().insertCell();
      cell.colSpan=5;cell.textContent="No recordings in this queue yet.";
    }
    for (const v of list) {
      const s=status(v), p=data.projects[v.key], row=data.queue[v.key];
      const tr=rows.insertRow();
      tr.dataset.state=s.type;
      const box=document.createElement("input");
      box.type="checkbox";box.setAttribute("aria-label","Demo "+(v.n??"unknown"));
      box.disabled=busy||!s.eligible;
      box.checked=!!s.eligible&&!excluded.has(v.key);
      box.onchange=()=>{box.checked?excluded.delete(v.key):excluded.add(v.key);controls();};
      tr.insertCell().append(box);
      const saved=p?.invalid?"Could not read":!p?"No project":!p.face?"No face track":
        ["Face",p.arms?"arms":"",p.scene?"scene":""].filter(Boolean).join(" + ");
      const playback=row?(row.playback?"Verified":"Check file"):"—";
      for (const value of [v.n??"Other",saved,playback,s.label]) tr.insertCell().textContent=value;
    }
  }
  function summary() {
    if (!demos.length) return message("Load the combined AI annotations JSON to list all demos.");
    const missing=demos.filter(v=>status(v).missing).length;
    const active=demos.filter(v=>data.queue[v.key]?.enabled).length;
    message(active+" of "+demos.length+" demos queued. "+(missing?
      "Use Find originals to locate "+missing+" recording"+(missing===1?".":"s."):
      eligible().length?"Check the selection before adding recordings.":"Check the status of each demo below."));
  }
  async function inventory() {
    data=await request("/api/batch/inventory");
    draw();
  }
  async function perform(task) {
    if (busy) return;
    busy=true;stopping=false;draw();
    try { await task(); }
    catch (error) { message(error.message||"Refresh to check the queue.",true); }
    finally { busy=running=false;draw(); }
  }
  function load(input) {
    demos=[];reports.clear();excluded.clear();
    if (input) demos=batchDemos(input);
  }
  q("open").onclick=()=>{
    if (busy||isBusy()) return;
    dialog.showModal();
    field("video").pause();
    perform(async()=>{await inventory();summary();});
  };
  q("close").onclick=()=>dialog.close();
  dialog.oncancel=e=>{if(busy)e.preventDefault();};
  q("all").onchange=()=>{
    excluded.clear();
    if (!q("all").checked) for (const v of demos) excluded.add(v.key);
    draw();
  };
  q("refresh").onclick=()=>perform(async()=>{await inventory();summary();});
  q("load").onclick=()=>q("file").click();
  q("file").onchange=()=>perform(async()=>{
    const file=q("file").files[0];
    q("file").value="";
    if (!file) return;
    load(null);
    await inventory();
    load(await readAnnotations(file));
    summary();
  });
  for (const name of ["find","browse"]) q(name).onclick=()=>perform(async()=>{
    const ids=demos.filter(needsSearch).map(v=>v.key);
    if (!ids.length) {summary();return;}
    message("Matching video contents to the selected annotations…");
    const res=await request("/api/batch/find",{ids,browse:name==="browse"});
    await inventory();summary();
    if (!res.cancelled&&!res.count) message("No originals matched. Use Choose folder to check another location.",true);
  });

  q("stop").onclick=()=>{
    stopping=true;controls();message("Stopping after the current demo finishes.");
  };
  window.addEventListener("beforeunload",e=>{
    if(running){e.preventDefault();e.returnValue="";}
  });
  q("run").onclick=()=>perform(async()=>{
    if (isBusy()) throw Error("Wait for the open recording to finish processing.");
    message("Checking the selected demos against the current queue…");
    await inventory();
    const list=selected();
    if (!list.length) {summary();return;}
    const names=list.map(v=>v.n).join(", ");
    if (!confirm("Add demos "+names+" to the clinician queue?\n\n"+
      "Each recording will open with the recommended Near camera settings. Unsaved calibration windows will clear. "+
      "Missing analysis will run on this PC. "+
      "If optional scene models are unavailable, the standard analysis will be used and flagged. "+
      "Approved reviewers can access these videos during remote review.")) {summary();return;}
    running=true;
    let done=0,failed=0;
    for (const v of list) {
      if(stopping) break;
      message("Demo "+v.n+" · "+(done+failed+1)+" of "+list.length+" selected. Keep this tab open.");
      let error=null, result;
      const progress=label=>{
        reports.set(v.key,{label,type:"running"});draw();
      };
      try {
        result=await processClip(v.visual,data.found.includes(v.key),progress);
      } catch(e) {error=e;}
      try {
        data.queue=await request("/api/batch/queue");
        if (error) throw error;
        verifyQueued(v,data.queue);
        reports.set(v.key,{label:result.noScene?"Added without scene models":"Added and verified",type:"good"});
        done++;
      } catch(e) {
        failed++;
        reports.set(v.key,{label:e.message||"Could not verify this demo.",type:"bad"});
        // An export may have failed after SQLite committed. Don't retry a saved entry.
        if (isBusy()||data.queue[v.key]?.enabled||e instanceof TypeError||e!==error) stopping=true;
      }
      draw();
    }
    await inventory();
    const pending=list.length-done-failed;
    message(done+" added and verified. "+failed+" failed. "+(pending?pending+" left to process. ":"")+
      "Return to the clinician tab to see the active queue.",!!failed);
  });
  // A single-video JSON may lack batch labels. Do not block a valid single-clip import.
  return {remember(input){try{load(input);}catch{load(null);}}};
}
