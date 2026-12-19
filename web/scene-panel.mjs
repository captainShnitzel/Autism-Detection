import {comparisonInput} from "./review.mjs";
import {modelReview,modelMeasures,voteReview} from "./scene-review.mjs";
import {coordinates,regionPicker,regionFrame} from "./regions.mjs";
export {coordinates} from "./regions.mjs";

export function sampleAt(samples, ms) {
  let lo=0, hi=samples.length;
  while (lo<hi) {
    const i=(lo+hi)>>1;
    if (samples[i].time<=ms) lo=i+1;
    else hi=i;
  }
  const s=samples[lo-1];
  return s && ms-s.time<250 && (s.end==null || ms<s.end) ? s : null;
}

export function installScene({field,state,reference,request,seekButton,exportCsv,syncControls,readControls}, render) {
  const panel=field("model-comparison"), mode=field("scene-mode");
  const status=field("scene-status"), note=field("scene-note"), progress=field("scene-progress");
  const run=field("scene-run"), save=field("scene-save"), video=field("video");
  const canvas=field("scene-frame"), infant=field("scene-infant"), caregiver=field("scene-caregiver");
  let last=null, running=false;
  function draw() {
    if (!panel.open || !video.videoWidth || video.readyState<2) return;
    const editing=mode.value==="visible";
    field("scene-regions").hidden=!editing;
    canvas.hidden=!editing && !last;
    if (canvas.hidden) { field("scene-evidence").textContent=""; return; }
    const {ctx,w,h,rect}=regionFrame(canvas,video);
    const blue="#48dafa", gold="#ffcc54";
    if (editing) {
      rect(coordinates(infant.value),blue,true);
      rect(coordinates(caregiver.value),gold,true);
    }
    const ms=Math.round(video.currentTime*1000);
    const s=last && sampleAt(last.samples,ms);
    rect(s?.infant,blue);
    rect(s?.caregiver,gold);
    const t=s?.target;
    if (t && t.inFrame>=.6 && t.peak>=.15) {
      ctx.beginPath();
      ctx.arc(t.x*w,t.y*h,7,0,2*Math.PI);
      ctx.fillStyle="#ff4888";
      ctx.fill();
      ctx.setLineDash([]);
      ctx.lineWidth=2;
      ctx.strokeStyle="#fff";
      ctx.stroke();
    }
    const fmt=x=>Number.isFinite(x)?x.toFixed(2):"—";
    field("scene-evidence").textContent="Blue = infant · Gold = caregiver · Pink = predicted target. "+
      (last ? "In-frame score "+fmt(t?.inFrame)+" · AU12 "+fmt(s?.actions?.au12)+
        " · AU6 "+fmt(s?.actions?.au6)+(s?.source ? " · "+s.source : "")+(s?.enhanced ? " · contrast" : "") : "Dashed boxes are search areas.");
  }
  const resetPicker=regionPicker(canvas,video,()=>mode.value==="visible" && !state.busy && !running,draw,
    {radio:field("pick-infant"),input:infant},{radio:field("pick-caregiver"),input:caregiver});
  infant.oninput=caregiver.oninput=mode.onchange=panel.ontoggle=draw;
  for (const event of ["timeupdate","loadeddata","seeked"]) video.addEventListener(event,draw);

  function setRunning(value) {
    state.trackingScene=running=value;
    mode.disabled=infant.disabled=caregiver.disabled=value;
    progress.hidden=!value;
    syncControls();
  }

  function describe(pass,cached) {
    const counts=pass.actionSources;
    const coverage=counts ? " · "+counts.mesh+" mesh, "+counts.box+" box fallback" : " · mesh";
    const models=pass.expressionsOnly ? " · expression assistance only" :
      pass.reusedGaze ? " · saved gaze" : " · Gaze-LLE "+pass.device.toUpperCase();
    const elapsed=cached ? " · saved" : Number.isFinite(pass.elapsedSeconds) ? " · "+pass.elapsedSeconds+" s" : "";
    const focus=pass.autoFocus ? " · Auto-selected infant" : "";
    const enhanced=pass.enhancedSamples ? " · "+pass.enhancedSamples+" contrast recoveries" : "";
    return "PyAFAR infant"+coverage+focus+enhanced+models+elapsed;
  }

  async function analyze(automatic) {
    const project=state.project;
    if (running || !project) return;
    const args=automatic ? {automatic:true} : {mode:mode.value,backend:"pyafar"};
    if (args.mode==="visible") {
      args.infant=coordinates(infant.value);
      args.caregiver=coordinates(caregiver.value);
      if (!args.infant || !args.caregiver) {
        note.textContent="Mark both search areas first.";
        return;
      }
    }
    state.pendingScene=null;
    status.dataset.error="false";
    status.textContent="Checking local PyAFAR and gaze models…";
    progress.removeAttribute("value");
    setRunning(true);
    const url="/api/scene?id="+project.id;
    try {
      let answer=await request(url,args);
      while (answer.phase==="running" && project===state.project) {
        if (answer.percent==null) progress.removeAttribute("value");
        else progress.value=answer.percent;
        status.textContent="PyAFAR and model evidence"+(answer.percent==null?"…":" · "+answer.percent+"%");
        await new Promise(resolve=>setTimeout(resolve,600));
        if (project!==state.project) return;
        answer=await request(url);
      }
      if (project!==state.project) return;
      if (answer.phase==="unavailable") { status.textContent=answer.message; return; }
      if (answer.phase!=="ready") throw Error(answer.message || "Model run interrupted.");
      const pass=state.pendingScene=answer.result;
      status.textContent=describe(pass,answer.cached);
      // The face summary may still be in transit even after the server has merged the pass.
      if (state.run && state.run.sceneRun!==pass) {
        state.run.sceneRun=pass;
        await render();
      }
    } catch(error) {
      if (project===state.project) {
        status.dataset.error="true";
        status.textContent=error.message;
      }
    } finally {
      if (project===state.project) setRunning(false);
    }
  }
  run.onclick=()=>analyze(false);
  save.onclick=()=>{
    if (!last || !state.result) return;
    // Retain the diagnostic CSV without recalculating three-way voting on every render.
    const options={...readControls(),cameraIntervals:state.cameraIntervals};
    const base=comparisonInput(state.result,state.track,reference.value,options);
    const votes=last.mode==="visible" || reference.value==="camera" ? voteReview(last,base,state.track) : null;
    const box=b=>b??[null,null,null,null];
    const columns=["time_ms","mode","model","in_frame","peak_x","peak_y","peak","au12","au6",
      "mobile_yaw_deg","mobile_pitch_deg","libre_au12","libre_au6",
      ...["infant","caregiver"].flatMap(k=>["left","top","right","bottom"].map(d=>k+"_"+d)),
      ...modelMeasures.flatMap(k=>(k==="gaze" ? ["current","gaze_lle","mobilegaze","majority"] :
        ["current","infant_model","libreface","majority"]).map(m=>k+"_"+m)), "alignment","contrast_retry"];
    exportCsv("model-samples.csv",columns,last.samples.map((s,i)=>[s.time,last.mode,last.backend,
      s.target?.inFrame,s.target?.x,s.target?.y,s.target?.peak,s.actions?.au12,s.actions?.au6,
      s.mobile?.yaw,s.mobile?.pitch,s.libre?.au12,s.libre?.au6,
      ...box(s.infant),...box(s.caregiver),
      ...modelMeasures.flatMap(k=>votes ? [...votes.cells[i].votes[k],votes.cells[i][k]].map(v=>v==null?null:Number(v))
        : [null,null,null,null]),s.source??(s.actions && last.backend==="pyafar"?"mesh":null),Number(!!s.enhanced)]));
  };

  function display() {
    const pass=state.run?.sceneRun;
    save.hidden=!pass;
    if (!pass) return;
    if (pass!==last) {
      last=pass;
      mode.value=pass.mode;
      infant.value=pass.infantRegion?.join(", ")??"";
      caregiver.value=pass.caregiverRegion?.join(", ")??"";
    }
    draw();
    const events=field("scene-events");
    events.replaceChildren();
    note.textContent=pass.gazeFallback ? "Gaze model failed. PyAFAR completed. Check model setup to restore gaze assistance." :
      "Model samples are saved locally at 5 Hz. Missing measurements stay unknown.";
    if (pass.mode==="visible") {
      if (pass.expressionsOnly) {
        note.textContent="Gaze-LLE is unavailable. Caregiver looks are unscored.";
        return;
      }
      const trial=modelReview(pass,state.result);
      note.textContent=(pass.autoFocus ? "Check the automatically selected infant and caregiver areas. " : "")+
        "Visible caregiver detected in "+trial.stats.caregiver+" of "+trial.stats.samples+
        " samples. These candidates are separate from the fixed-target gaze timeline.";
      events.append("Possible looks toward caregiver · "+(trial.coverage.gaze?trial.events.gaze.length:"unscored")+" ");
      for (const e of trial.events.gaze) events.append(seekButton(e.startMs)," – ",seekButton(e.endMs),"  ");
    }
  }
  function reset() {
    last=state.pendingScene=null;
    state.trackingScene=running=false;
    resetPicker();
    mode.disabled=infant.disabled=caregiver.disabled=false;
    mode.value="camera";
    infant.value=caregiver.value=note.textContent=status.textContent=field("scene-evidence").textContent="";
    field("pick-infant").checked=true;
    canvas.width=0;
    progress.hidden=field("scene-regions").hidden=canvas.hidden=save.hidden=true;
    field("scene-events").replaceChildren();
  }
  return {display,reset,automatic:()=>analyze(true)};
}
