import {coordinates,regionFrame,regionPicker} from "./regions.mjs";
import {timecode} from "./metrics.mjs";

const percent=(n,total)=>(100*n/total).toFixed(1)+"%";

export function installArmPanel({field,state,request,syncControls,drawOverlay,syncGpuWorker},onReady) {
  const video=field("video"), canvas=field("arm-frame"), setup=field("arm-setup");
  const mode=field("arm-mode"), body=field("arm-body"), head=field("arm-head");
  const toggle=field("show-arms"), run=field("movement-run"), key=field("arm-key");
  const status=field("arm-status"), pickBody=field("pick-body"), pickHead=field("pick-head");
  let last=null, edited=false, running=false, suggested=false;

  function message(text,error=false) {
    status.textContent=text;
    status.dataset.error=String(error);
  }
  function draw() {
    if (setup.hidden || !setup.open || !video.videoWidth || video.readyState<2) return;
    const {rect}=regionFrame(canvas,video);
    rect(coordinates(body.value),"#48dafa");
    rect(coordinates(head.value),"#ffcc54");
  }
  function describe() {
    if (running) return;
    if (edited && last?.joints) {
      message("The overlay still shows the saved run. Analyze again to apply these areas.");
    } else if (last?.joints) {
      const coverage=percent(last.overlayMs,last.durationMs);
      const subject=last.body?(last.selection==="auto"?"Auto-selected infant · Check both boxes":"Selected infant"):"Full frame";
      const profile=last.profileReview;
      const recovered=profile?.byViewMs ? profile.validMs-(profile.byViewMs.original??0) : 0;
      const detail=profile?.validMs ? "Profile review "+(profile.validMs/1000).toFixed(1)+" s"+
        (recovered>0 ? " including "+(recovered/1000).toFixed(1)+" s recovered by retries" : "")+". " : "";
      message(subject+" · Visible arm segments "+coverage+" · Usable for reach "+
        percent(last.trackedMs,last.durationMs)+". "+detail+
        (last.overlayMs ? (last.body ?
          "Direction uses the other person’s tracked position. Check each candidate in the video." :
          "Two people in the video? Choose Selected infant to track the infant and caregiver separately.") :
          "No reliable segments found. Check the subject and search areas."));
    } else if (last) {
      message("This earlier analysis saved events only. Run arm analysis once to add the overlay.");
    } else {
      message(mode.value==="focus"
        ? "Mark the infant’s body and head before running arm analysis."
        : "If a caregiver is in the picture, choose Selected infant to avoid tracking the adult.");
    }
  }
  function change() {
    edited=true;
    setup.hidden=mode.value!=="focus";
    draw();
    describe();
  }
  const resetPicker=regionPicker(canvas,video,()=>!state.busy && !running && !setup.hidden,change,
    {radio:pickBody,input:body},{radio:pickHead,input:head});
  body.oninput=head.oninput=change;
  mode.onchange=()=>{
    setup.open=mode.value==="focus";
    change();
  };
  setup.ontoggle=draw;
  for (const event of ["timeupdate","loadeddata","seeked"]) video.addEventListener(event,draw);

  function display() {
    const limbs=state.run?.limbs??null, scene=state.run?.sceneRun;
    if (limbs!==last) {
      last=limbs;
      edited=false;
      toggle.checked=Boolean(limbs?.joints);
      mode.value=limbs?.body?"focus":"full";
      body.value=limbs?.body?.join(", ")??"";
      head.value=limbs?.head?.join(", ")??"";
      setup.open=false;
    }
    if (!edited && !suggested && !limbs?.body && scene?.mode==="visible" && !limbs?.overlayVersion) {
      mode.value="focus";
      head.value=scene.infantRegion.join(", ");
      suggested=true;
    }
    setup.hidden=mode.value!=="focus";
    key.hidden=!limbs?.overlayMs;
    toggle.disabled=!limbs?.joints;
    if (!running) run.textContent=limbs?.joints?"Update arm tracking":"Analyze arm movement";
    describe();
    draw();
  }

  const progress=field("arm-progress"), job=field("arm-job");
const detail=field("arm-detail"), trial=field("profile-trial"), trialResult=field("profile-result");
  let lastPosition="", lastChange=0;
  function clearProgress() {
    lastPosition="";
    detail.hidden=true;
  }
  function showProgress(answer) {
    const {percent:p,positionMs:ms,backend}=answer;
    const phase=p===99 ? (state.phase==="running"?"Waiting for gaze analysis":"Saving arm results")
      : p>=96 ? "Side-view expressions" : p===95 ? "Verifying reaches"
      : p>=90 ? "Checking arm extension" : "Tracking arms";
    const position=[phase,ms,backend].join("/");
    if (lastPosition!==position) { lastPosition=position; lastChange=performance.now(); }
    const still=Math.floor((performance.now()-lastChange)/1000);
    const duration=answer.durationMs||state.durationMs;
    const clock=Number.isFinite(ms) && duration && p!==95 && p!==99 ?
      timecode(ms)+" / "+timecode(duration) : "";
    const phaseProgress=p>=96 && p<99 && duration ? Math.min(99,Math.floor(100*ms/duration))+"% of this pass" : "";
    const label=[phase,p===99?"":p>=90&&p<96?"CPU":backend,p==null?"":p+"%",clock,phaseProgress,
      still>=30?"No progress for "+still+" s":""].filter(Boolean).join(" · ");
    showJob("Arms · "+label);
    detail.hidden=!(p>=90);
    detail.textContent=label;
  }
  trial.onclick=async()=>{
    if (state.busy || state.trackingArms || state.trackingScene || state.profileTrial || !state.project) return;
    const project=state.project;
    const url="/api/profile-trial?id="+project.id;
    state.profileTrial=true;
    syncControls();
    trialResult.hidden=false;
    trialResult.textContent="Checking GPU speed and agreement on the saved side view. The CPU review stays in place.";
    try {
      let reply=await request(url,{});
      while (reply.phase==="running" && state.project===project) {
        syncGpuWorker(reply.gpuWorker,"arm-gpu-panel");
        const clock=timecode(reply.positionMs)+" / "+timecode(reply.durationMs);
        trialResult.textContent="Comparing full side view · "+(reply.backend||"Preparing")+" · "+clock;
        await new Promise(resolve=>setTimeout(resolve,450));
        reply=await request(url);
      }
      if (state.project!==project) return;
      if (reply.phase!=="ready") throw Error(reply.message||"Comparison interrupted.");
      const c=reply.comparison;
      const speed=c.gpuSeconds>0 ? (c.cpuSeconds/c.gpuSeconds).toFixed(2)+"× CPU speed" : "";
      const verdict=!c.identical ? "Outputs differ" : c.measured ? "Exact match on this clip" :
        "Same output but no usable expression evidence";
      trialResult.textContent=[verdict,"CPU × "+c.cpuWorkers+" · "+c.cpuSeconds+" s",
        "GPU · "+c.gpuSeconds+" s",speed,c.renderer,
        "Samples CPU/GPU "+c.cpuSamples+"/"+c.gpuSamples,
        "Smile candidates CPU/GPU "+c.cpuEvents+"/"+c.gpuEvents,
        "Event times "+(c.eventsMatch?"match":"differ"),"Coverage "+(c.validMsMatch?"matches":"differs"),
        "Saved CPU results unchanged."].filter(Boolean).join(" · ");
    } catch(e) {
      if (state.project===project) trialResult.textContent="GPU comparison stopped. "+e.message+
        " Saved CPU results unchanged.";
    } finally {
      state.profileTrial=false;
      syncGpuWorker(null,"arm-gpu-panel");
      syncControls();
    }
  };
  function showJob(text,error=false) {
    job.textContent=text;
    job.dataset.error=String(error);
  }
  async function analyze(automatic) {
    if (running) return;
    const project=state.project, args={automatic,force:!automatic};
    if (!automatic && mode.value==="focus") {
      args.body=coordinates(body.value);
      args.head=coordinates(head.value);
      if (!args.body || !args.head) {
        setup.open=true;
        message("Mark both areas on the frame or enter four coordinates from 0 to 1 for each.",true);
        return;
      }
    }
    const controls=[mode,body,head,pickBody,pickHead];
    clearProgress();
    trialResult.hidden=true;
    state.armFailure=false;
    state.trackingArms=running=true;
    for (const el of controls) el.disabled=true;
    syncControls();
    progress.hidden=false;
    progress.value=0;
    run.textContent="Tracking arms…";
    showJob("Arms · Preparing pose analysis…");
    message("Checking shoulders, elbows and wrists across the full clip…");
    try {
      const url="/api/movement?id="+project.id;
      let answer=await request(url,args);
      while (answer.phase==="running" && state.project===project) {
        syncGpuWorker(answer.gpuWorker,"arm-gpu-panel");
        if (answer.percent==null) progress.removeAttribute("value");
        else progress.value=answer.percent;
        showProgress(answer);
        await new Promise(resolve=>setTimeout(resolve,450));
        answer=await request(url);
      }
      if (state.project!==project) return;
      if (answer.phase!=="ready") throw Error(answer.message || "Arm tracking stopped.");
      const limbs=answer.result;
      state.pendingArms=limbs;
      const backend=limbs.gpuFallback?"CPU fallback":limbs.backend;
      job.title=limbs.gpuFallback||limbs.renderer||"";
      if (limbs.profileReview?.error) message("Profile expression analysis unavailable. Retry arm tracking to refresh.",true);
      showJob(["Arms",limbs.frames.toLocaleString()+" frames",backend,answer.cached?"Saved":limbs.elapsedSeconds+" s",
        limbs.body?(limbs.selection==="auto"?"Auto-selected infant":"Selected infant"):"Full frame",
        limbs.profileMetrics?.seconds?"Full side view · "+limbs.profileMetrics.samples+" samples · "+limbs.profileMetrics.seconds+" s":limbs.profileReview?.error?
          "Side-view expressions unavailable":""].filter(Boolean).join(" · "));
      if (state.run) {
        state.run.limbs=limbs;
        running=false;
        onReady(automatic);
        drawOverlay();
      }
    } catch(e) {
      if (state.project===project) {
        state.armFailure=true;
        showJob("Arms · "+e.message+" Retry in Clinician review.",true);
        message(e.message,true);
      }
    } finally {
      if (state.project===project) {
        clearProgress();
        state.trackingArms=running=false;
        syncGpuWorker(null,"arm-gpu-panel");
        progress.hidden=true;
        for (const el of controls) el.disabled=false;
        run.textContent=last?.joints?"Update arm tracking":"Analyze arm movement";
        syncControls();
      }
    }
  }
  run.onclick=()=>analyze(false);
  function reset() {
    clearProgress();
    last=null;
    trialResult.hidden=true;
    state.armFailure=false;
    state.trackingArms=running=false;
    state.pendingArms=null;
    progress.hidden=true;
    showJob("");
    job.title="";
    syncGpuWorker(null,"arm-gpu-panel");
    edited=suggested=false;
    resetPicker();
    body.value=head.value="";
    mode.value="full";
    pickBody.checked=true;
    toggle.checked=setup.open=false;
    toggle.disabled=setup.hidden=key.hidden=true;
    canvas.width=0;
    message("");
  }
  return {display,reset,automatic:()=>analyze(true)};
}
