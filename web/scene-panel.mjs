import {modelReview, modelMeasures, voteReview, voterReview} from "./scene-review.mjs";
import {scoreReview} from "./clinical.mjs";

const pct=n=>Number.isFinite(n) ? (100*n).toFixed(1)+"%" : "—";
const names={gaze:"Gaze",smile:"Smile",au12:"AU12",au6:"AU6"};
const backends={pyafar:"PyAFAR · mesh","pyafar-box":"PyAFAR · box","infant-onnx":"Infant AFAR · ONNX"};

export function coordinates(value) {
  const box=value.trim().split(/[\s,]+/).map(Number);
  if (box.length!==4 || !box.every(v=>Number.isFinite(v) && v>=0 && v<=1) ||
      box[2]-box[0]<.04 || box[3]-box[1]<.04) return null;
  return box;
}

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

export function installScene({field,state,reference,request,seekButton,exportCsv,syncControls}, render) {
  const panel=field("model-comparison"), mode=field("scene-mode"), backend=field("scene-backend");
  const status=field("scene-status"), note=field("scene-note"), progress=field("scene-progress");
  const run=field("scene-run"), save=field("scene-save"), video=field("video");
  const canvas=field("scene-frame"), infant=field("scene-infant"), caregiver=field("scene-caregiver");
  let last=null, votes=null, anchor=null;
  function point(event) {
    const box=canvas.getBoundingClientRect();
    const unit=x=>Math.max(0,Math.min(1,x));
    return [unit((event.clientX-box.left)/box.width),unit((event.clientY-box.top)/box.height)];
  }
  function draw() {
    if (!panel.open || !video.videoWidth || video.readyState<2) return;
    const editing=mode.value==="visible";
    field("scene-regions").hidden=!editing;
    canvas.hidden=!editing && !last;
    if (canvas.hidden) { field("scene-evidence").textContent=""; return; }
    const w=canvas.width=720, h=canvas.height=Math.round(w*video.videoHeight/video.videoWidth);
    const ctx=canvas.getContext("2d");
    ctx.drawImage(video,0,0,w,h);
    const rect=(xy,color,dashed=false)=>{
      if (!xy) return;
      const [x,y,right,bottom]=xy;
      ctx.strokeStyle=color;
      ctx.lineWidth=dashed ? 2 : 3;
      ctx.setLineDash(dashed ? [7,5] : []);
      ctx.strokeRect(x*w,y*h,(right-x)*w,(bottom-y)*h);
    };
    const blue="#48dafa", gold="#ffcc54";
    if (editing) {
      rect(coordinates(infant.value),blue,true);
      rect(coordinates(caregiver.value),gold,true);
    }
    const ms=Math.round(video.currentTime*1000);
    const s=last && sampleAt(last.samples,ms);
    const cell=votes && sampleAt(votes.cells,ms);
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
    const val=(k,v)=>v==null ? "unknown" : k==="gaze" ? (v?"toward":"away") : (v?"yes":"no");
    const evidence=field("scene-evidence");
    evidence.textContent="Blue = infant · Gold = caregiver · Pink = predicted target. "+
      (last ? "Saved pass · In-frame score "+fmt(t?.inFrame)+" · AU12 "+fmt(s?.actions?.au12)+
        " · AU6 "+fmt(s?.actions?.au6) : "Dashed boxes are search areas.");
    if (cell) for (const k of ["gaze","smile"]) {
      const voters=k==="gaze" ? ["Current","Gaze-LLE","MobileGaze"] : ["Current",backends[last.backend],"LibreFace"];
      evidence.append(document.createElement("br"),names[k]+" vote = "+val(k,cell[k])+" · "+
        voters.map((name,i)=>name+" "+val(k,cell.votes[k][i])).join(" · "));
    }
  }
  const chosen=()=>field("pick-infant").checked ? infant : caregiver;
  function move(e) {
    if (!anchor) return;
    const [x,y]=point(e), [a,b]=anchor;
    chosen().value=[Math.min(a,x),Math.min(b,y),Math.max(a,x),Math.max(b,y)].map(v=>v.toFixed(3)).join(", ");
    draw();
  }
  canvas.onpointerdown=e=>{
    if (mode.value!=="visible" || state.busy) return;
    video.pause();
    canvas.setPointerCapture(e.pointerId);
    anchor=point(e);
  };
  canvas.onpointermove=move;
  canvas.onpointerup=e=>{
    if (!anchor) return;
    move(e);
    if (chosen()===infant && coordinates(infant.value)) field("pick-caregiver").checked=true;
    anchor=null;
  };
  canvas.onpointercancel=()=>{anchor=null;};
  infant.oninput=caregiver.oninput=mode.onchange=panel.ontoggle=draw;
  for (const event of ["timeupdate","loadeddata","seeked"]) video.addEventListener(event,draw);

  run.onclick=async()=>{
    const project=state.project, visible=mode.value==="visible";
    const args={mode:mode.value,backend:backend.value};
    if (visible) {
      args.infant=coordinates(infant.value);
      args.caregiver=coordinates(caregiver.value);
      if (!args.infant || !args.caregiver) {
        status.textContent="Mark both search areas first.";
        return;
      }
    } else if (reference.value!=="camera") {
      status.textContent="Select Near camera in Gaze settings before running this comparison.";
      return;
    }
    state.busy=true;
    syncControls();
    mode.disabled=backend.disabled=infant.disabled=caregiver.disabled=true;
    status.textContent="Loading local models…";
    const url="/api/scene?id="+project.id;
    try {
      let answer=await request(url,args);
      progress.hidden=false;
      while (answer.phase==="running" && project===state.project) {
        if (answer.percent==null) progress.removeAttribute("value");
        else progress.value=answer.percent;
        status.textContent="Running Gaze-LLE, MobileGaze, "+backends[args.backend]+" and LibreFace…";
        await new Promise(resolve=>setTimeout(resolve,1200));
        answer=await request(url);
      }
      if (project!==state.project) return;
      if (answer.phase!=="ready") throw Error(answer.message || "Model run interrupted.");
      state.run.sceneRun=answer.result;
      status.textContent="Saved locally. A new run replaces only this comparison.";
      render();
    } catch(error) { status.textContent=error.message; }
    finally {
      progress.hidden=true;
      mode.disabled=backend.disabled=infant.disabled=caregiver.disabled=false;
      state.busy=false;
      syncControls();
    }
  };
  save.onclick=()=>{
    if (!last || !votes) return;
    const box=b=>b??[null,null,null,null];
    const columns=["time_ms","mode","model","in_frame","peak_x","peak_y","peak","au12","au6",
      "mobile_yaw_deg","mobile_pitch_deg","libre_au12","libre_au6",
      ...["infant","caregiver"].flatMap(k=>["left","top","right","bottom"].map(d=>k+"_"+d)),
      ...modelMeasures.flatMap(k=>(k==="gaze" ? ["current","gaze_lle","mobilegaze","majority"] :
        ["current","infant_model","libreface","majority"]).map(m=>k+"_"+m))];
    exportCsv("model-samples.csv",columns,last.samples.map((s,i)=>[s.time,last.mode,last.backend,
      s.target?.inFrame,s.target?.x,s.target?.y,s.target?.peak,s.actions?.au12,s.actions?.au6,
      s.mobile?.yaw,s.mobile?.pitch,s.libre?.au12,s.libre?.au6,
      ...box(s.infant),...box(s.caregiver),
      ...modelMeasures.flatMap(k=>[...votes.cells[i].votes[k],votes.cells[i][k]].map(v=>v==null?null:Number(v)))]));
  };

  function display(base,labels) {
    const pass=state.run?.sceneRun;
    const results=field("scene-results");
    results.hidden=save.hidden=!pass;
    if (!pass) { if (last) reset(); return; }
    if (pass!==last) {
      last=pass;
      mode.value=pass.mode;
      backend.value=pass.backend;
      infant.value=pass.infantRegion.join(", ");
      caregiver.value=pass.caregiverRegion?.join(", ")??"";
    }
    votes=null;
    const visible=pass.mode==="visible";
    if (!visible && reference.value!=="camera") {
      results.hidden=save.hidden=true;
      note.textContent="Select Near camera to compare the saved run.";
      draw();
      return;
    }
    const trial=modelReview(pass,state.result);
    votes=voteReview(pass,state.result,state.track);
    const sampled=voterReview(votes,0);
    draw();
    const {samples,predictions,caregiver:found}=trial.stats;
    const gaze=visible?"Gaze-LLE":"Camera + Gaze-LLE";
    note.textContent=backends[pass.backend]+" · "+gaze+" · "+pass.device.toUpperCase()+
      " · 5 Hz · "+predictions+" of "+samples+" samples with gaze predictions. "+
      (visible ? "Caregiver detected in "+found+". Missing targets stay unknown. The current fixed target is different."
        : "A sustained in-frame target can indicate a look away. Off-screen alone cannot establish a look toward the camera.")+
      " Two agreeing votes decide each sample. All other cases stay unknown. "+
      "Current at 5 Hz uses the first voter alone with the same grouping as the vote. "+
      "Matching requires overlap and both boundaries within ±500 ms. Dashes mean unscored.";
    const body=field("scene-scores"), events=field("scene-events");
    body.replaceChildren();
    events.replaceChildren();
    const comparisons=[base,trial,sampled,votes].map(review=>({
      review, scores:scoreReview(review,labels,state.cameraIntervals.length>0 || (visible && review===base))
    }));
    for (const k of modelMeasures) {
      for (const {review,scores} of comparisons) {
        const s=scores[k], row=body.insertRow(), m=s?.matches;
        const label=review===base ? "Current" : review===sampled ? "Current at 5 Hz" :
          review===votes ? "2 of 3" : k==="gaze" ? gaze : backends[pass.backend];
        for (const val of [names[k],label,pct(review.coverage[k]/review.durationMs),pct(s?.iou),
              m?.tp,m?.fp,m?.fn]) row.insertCell().textContent=val??"—";
      }
    }
    for (const review of [trial,votes]) for (const k of modelMeasures) {
      const line=document.createElement("div");
      const prefix=review===trial?"Models":"2 of 3";
      line.append(prefix+" · "+names[k]+" · "+(review.coverage[k] ? review.events[k].length+" candidates " : "unscored"));
      for (const e of review.events[k]) line.append(seekButton(e.startMs)," – ",seekButton(e.endMs),"  ");
      events.append(line);
    }
  }
  function reset() {
    last=votes=anchor=null;
    mode.value="camera";
    backend.value="pyafar";
    infant.value=caregiver.value=note.textContent=status.textContent=field("scene-evidence").textContent="";
    field("pick-infant").checked=true;
    canvas.width=0;
    field("scene-results").hidden=field("scene-regions").hidden=canvas.hidden=save.hidden=true;
    field("scene-events").replaceChildren();
    field("scene-scores").replaceChildren();
  }
  return {display,reset};
}
