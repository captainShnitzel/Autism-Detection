import {coordinates,regionFrame,regionPicker} from "./regions.mjs";

const percent=(n,total)=>(100*n/total).toFixed(1)+"%";

export function installArmPanel({field,state,request,syncControls,drawOverlay},onReady) {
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
      const subject=last.body?"Selected infant":"Full frame";
      message(subject+" · Visible arm segments "+coverage+" · Usable for movement "+
        percent(last.trackedMs,last.durationMs)+". "+
        (last.overlayMs ? "Check the overlay before interpreting a reach." :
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
  const resetPicker=regionPicker(canvas,video,()=>!state.busy && !setup.hidden,change,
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
    if (!edited && !suggested && !limbs?.joints && scene?.mode==="visible") {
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

  run.onclick=async()=>{
    const project=state.project, args={};
    if (mode.value==="focus") {
      args.body=coordinates(body.value);
      args.head=coordinates(head.value);
      if (!args.body || !args.head) {
        setup.open=true;
        message("Mark both areas on the frame or enter four coordinates from 0 to 1 for each.",true);
        return;
      }
    }
    const controls=[mode,body,head,pickBody,pickHead];
    state.busy=running=true;
    for (const el of controls) el.disabled=true;
    syncControls();
    run.textContent="Tracking arms…";
    message("Checking shoulder, elbow and wrist positions across the full clip…");
    try {
      const limbs=await request("/api/movement?id="+project.id,args);
      if (state.project!==project) return;
      state.run.limbs=limbs;
      running=false;
      onReady();
      drawOverlay();
    } catch(e) {
      message(e.message,true);
    } finally {
      running=state.busy=false;
      for (const el of controls) el.disabled=false;
      run.textContent=last?.joints?"Update arm tracking":"Analyze arm movement";
      syncControls();
    }
  };
  function reset() {
    last=null;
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
  return {display,reset};
}
