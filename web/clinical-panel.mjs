import {clinicalReview, scoreReview, eventCsv, expressionCsv, clinicalSummaryCsv, measures, totalMs, measuredEvents} from "./clinical.mjs";
import {installArmPanel} from "./arm-panel.mjs";
import {installScene} from "./scene-panel.mjs";
import {parseIntervals} from "./intervals.mjs";

const seconds = ms => ms == null ? "—" : (ms/1000).toFixed(3)+" s";
const percent = value => Number.isFinite(value) ? (100*value).toFixed(1)+"%" : "—";
const stem = name => name.replace(/\.(mp4|mov|m4v|webm)$/i,"").trim().normalize().toLowerCase();
const movement = key => key==="reach" || key==="caregiverReach" || key==="gesture";

export function installClinicalPanel({field,state,reference,request,seekButton,exportCsv,syncControls,drawOverlay,syncGpuWorker,refreshSummary,renderResults,readControls}) {
  const scene=installScene({field,state,reference,request,seekButton,exportCsv,syncControls,readControls},renderResults);
  let rows=[], labels={}, selected="smile", review=null, scores={}, epoch=0;
  const sheet=field("workbook"), menu=field("workbook-row"), smile=field("smile-label");
  const arms=installArmPanel({field,state,request,syncControls,drawOverlay,syncGpuWorker},automatic=>{
    if (!automatic) selected="reach";
    refreshSummary();
    render();
  });
  const status=(text="",error=false)=>{
    field("coding-status").textContent=text;
    field("coding-status").dataset.error=String(error);
  };
  function clear() {
    epoch++;
    rows=[];
    labels={};
    scores={};
    sheet.value=smile.value="";
    menu.replaceChildren();
    menu.hidden=field("workbook-clear").hidden=true;
    status();
  }
  function selectRow() {
    const row=rows[Number(menu.value)];
    labels=row?.[1]??{};
    smile.value=labels.smile==null ? "" : labels.smile.length===0 ? "na" :
      labels.smile.map(([a,b])=>b==null ? a : a+"-"+b).join(", ");
    status(row ? "Labels affect comparison only. Blank cells stay unscored. A single timestamp has no duration." :
      "Select the matching video row. The filename did not match automatically.");
    render();
  }
  field("workbook-open").onclick=()=>sheet.click();
  sheet.onchange=async()=>{
    const file=sheet.files[0];
    if (!file) return;
    clear();
    render();
    const token=epoch;
    try {
      if (file.size>2_950_000) throw Error("Use a coding workbook smaller than 2.95 MB.");
      const data=await file.arrayBuffer();
      let binary="";
      for (let i=0; i<data.byteLength;i+=8192)
        binary+=String.fromCharCode(...new Uint8Array(data.slice(i,i+8192)));
      const result=await request("/api/annotations",{workbook:btoa(binary)});
      if (token!==epoch) return;
      rows=result.rows;
      if (!rows.length) throw Error("No coded videos found.");
      menu.add(new Option("Select a video row","-1"));
      rows.forEach(([name],i)=>menu.add(new Option(name,String(i))));
      const matches=rows.map(([name],i)=>stem(name)===stem(state.project.name)?i:-1).filter(i=>i>=0);
      menu.value=matches.length===1 ? String(matches[0]) : "-1";
      menu.hidden=field("workbook-clear").hidden=false;
      selectRow();
    } catch (e) { if (token===epoch) status(e.message,true); }
  };
  menu.onchange=selectRow;
  field("workbook-clear").onclick=()=>{clear();render();};
  field("smile-apply").onclick=()=>{
    try {
      const value=smile.value.trim();
      const manual=!value ? null : /^n\/?a$/i.test(value) ? [] :
        parseIntervals(value, state.durationMs).map(span=>span.map(t=>t/1000));
      labels={...labels,smile:manual};
      selected="smile";
      field("workbook-clear").hidden=false;
      status(manual==null ? "Overall smile labels cleared." : "Overall smiles scored independently of individual actions.");
      render();
    } catch(e) { status(e.message+" Previous labels retained.",true); }
  };
  function detail() {
    field("detail-heading").textContent=measures[selected];
    const score=scores[selected], body=field("clinical-rows");
    body.replaceChildren();
    const items=[...(review.events[selected]??[]).map((e,i)=>({...e,source:"Estimate",
        overlap:selected==="au12" ? review.summary.coactivation.events[i].withAU6 : undefined})),
      ...(score?.labels??[]).map(e=>({...e,source:"Manual"}))];
    for (const e of items.sort((a,b)=>a.startMs-b.startMs)) {
      const row=body.insertRow();
      row.insertCell().textContent=e.source;
      row.insertCell().append(seekButton(e.startMs));
      row.insertCell().append(e.endMs==null ? "—" : seekButton(e.endMs));
      row.insertCell().textContent=e.endMs==null ? "—" : seconds(e.endMs-e.startMs);
      row.insertCell().textContent=e.endMs==null ? "Point only" :
        e.evidence ? e.evidence.join(" / ")+(e.unobservedMs ? " · "+seconds(e.endMs-e.startMs-e.unobservedMs)+" measured" : "") :
        e.observedStartMs!=null ? "Estimated onset before blink · confirmed from "+seconds(e.observedStartMs) :
        e.gapStartMs!=null ? e.side+" arm · peak "+seconds(e.peakMs)+" · tracking gap "+
          seconds(e.gapStartMs)+" – "+seconds(e.gapEndMs) :
        e.unobservedMs ? (e.observedEndMs!=null ? "Profile end estimate. " : "")+seconds(e.unobservedMs)+" unobserved" : e.overlap!==undefined ? (e.overlap===null ? "AU6 unknown" : e.overlap ? "With AU6" : "Without AU6") :
        e.lagMs!=null ? "AU6 lag "+seconds(e.lagMs) :
        e.method && !e.side ? e.method : e.side ? e.side+" arm"+(e.peakMs!=null ? " · peak "+seconds(e.peakMs) : "")+
          (e.method?" · "+e.method:"")+(e.towardCaregiver?" · toward caregiver":"") : "—";
    }
    const notes=[];
    if (!review.coverage[selected]) notes.push("No usable observations. This measure is unscored.");
    if (selected==="gaze" && state.cameraIntervals.length) notes.push("Clear calibration windows for an independent full-clip comparison.");
    if (selected==="au12" && review.expressions.mouthSamples)
      notes.push("PyAFAR supports one mouth event across a tracking gap. Only the measured fragments contribute to duration and smiles.");
    if (selected==="au6" && review.expressions.cheekSamples)
      notes.push("Only confirmed cheek measurements contribute to duration and smile overlap. Estimated onsets and tracking gaps are excluded from these totals.");
    if (selected==="synchrony") notes.push("Only simultaneous AU12 and AU6 contribute here. This measure keeps the original combined smile definition.");
    if (selected==="smile") notes.push("Overlapping lip-corner pulls, combined smiles and candidate signals count once. The span may include a tracking gap. Only measured time contributes to the total.");
    if (selected==="smile" && labels.smile==null) notes.push("An independent overall smile annotation is needed to score this estimate.");
    if (movement(selected)) {
      notes.push("Check the video at each peak. The windows show movement evidence and cannot establish intent.");
      if(state.result.limbs?.projectedMs) notes.push("Full projected arm chains cover "+
        percent(state.result.limbs.projectedMs/state.durationMs)+". The coverage column uses the original pose validity rule.");
    }
    if (review.events[selected]?.some(e=>["profile flow","profile sweep"].includes(e.method)))
      notes.push("Side-view tracking uses image motion near a recently tracked shoulder. The wrist may be obscured at the peak.");
    if (selected==="caregiverReach") notes.push("This subset requires a second person in view. Direction cannot establish intent or contact.");
    if (selected==="smileReview") notes.push((review.expressions.reviewMs ? "Side-view crops show a corner pull and eye narrowing. AU6 is unverified." :
      "Mouth and cheek cues rose together.")+" These signals already contribute to the overall smile count.");
    if (score?.pointMatches) {
      const {tp,fp,fn,toleranceMs,rows}=score.pointMatches;
      notes.push(tp+" matched, "+fp+" extra and "+fn+" missed peaks at ±"+toleranceMs+" ms, paired one to one.");
      for (const {status,expectedMs,detectedMs} of rows) {
        if (status==="Matched") notes.push("Matched "+seconds(expectedMs)+" at "+seconds(detectedMs)+".");
        else notes.push(status+" at "+seconds(expectedMs??detectedMs)+".");
      }
    }
    if (score?.matches) notes.push(score.matches.tp+" matched, "+score.matches.fp+" extra and "+
      score.matches.fn+" missed intervals at ±"+score.matches.toleranceMs+" ms on both boundaries. "+
      "Intervals must overlap. This tolerance affects matching only.");
    if (score?.overlapMatches) {
      const {tp,fp,fn}=score.overlapMatches;
      notes.push("With any measured overlap, "+tp+" matched, "+fp+" extra and "+fn+" missed. Each interval can match once.");
    }
    if (score?.points.length && !score.pointOnly) {
      for (const point of score.points) if (point.nearestMs!=null) {
        notes.push("Closest "+(selected==="reach"?"peak":"start")+" to "+seconds(point.startMs)+
          " is "+seconds(point.nearestMs)+". This is a timing check only.");
      }
    }
    if (score?.points.length) notes.push(score.pointOnly ? "Point only. Duration unscored." :
      "Duration comparison stops at "+seconds(score.stop)+".");
    field("clinical-detail").textContent=notes.join(" ");
  }
  function renderSummary({gaze,au12,au6,smileMs,coactivation:c,counts}) {
    const rate = n => n == null ? "—" : n.toFixed(2);
    field("toward-per-minute").textContent = gaze.validMs ? rate(gaze.towardSecondsPerMinute)+" s" : "—";
    field("returns-per-minute").textContent = rate(gaze.returnsPerMinute);
    field("smile-duration").textContent = seconds(smileMs);
    field("smile-coverage").textContent = percent(review.coverage.smile/review.durationMs);
    for (const key of ["smile","synchrony","smileReview","reach","caregiverReach","gesture"])
      field("count-"+key).textContent=counts[key]??"—";
    field("reach-coverage").textContent=percent(review.coverage.reach/review.durationMs);
    const actions=field("action-rates");
    actions.replaceChildren();
    for (const [name,s] of [["Mouth · AU12",au12],["Cheeks · AU6",au6]]) {
      const row=actions.insertRow();
      for (const value of [name,s.count??"—",seconds(s.validMs),rate(s.perMinute)])
        row.insertCell().textContent=value;
    }
    field("overlap-summary").textContent=(c.valid
      ? "Cheek activity overlapped "+c.withAU6+" of "+c.valid+" evaluable mouth events ("+percent(c.proportion)+")."
      : "No evaluable mouth events for overlap.")+
      (c.unknown ? " Incomplete cheek measurements left "+c.unknown+" unclassified." : "");
  }
  function render() {
    field("observation-summary").hidden=field("clinical").hidden=!state.result;
    if (!state.result) return;
    review=clinicalReview(state.track,state.result,state.result.limbs);
    renderSummary(review.summary);
    arms.display();
    const method=review.expressions.method;
    field("expression-note").textContent="All smiles includes blue lip-corner pulls, purple combined smiles and rose partial smiles. "+
      "Overlapping signals count once. Cheek raises alone are excluded. "+
      "AU6 method · "+method+". Positive lag means AU6 began later.";
    try { scores=scoreReview(review,labels,state.cameraIntervals.length>0); }
    catch(e) { scores={}; status(e.message+" This row was excluded from comparison.",true); }
    try { scene.display(); }
    catch(e) { field("scene-note").textContent=e.message; }
    const body=field("measure-rows");
    body.replaceChildren();
    for (const [k,title] of Object.entries(measures)) {
      const row=body.insertRow(), s=scores[k], events=review.events[k], coverage=review.coverage[k];
      row.dataset.active=String(k===selected);
      const button=document.createElement("button");
      button.className="table-action";
      button.type="button";
      button.textContent=title;
      button.onclick=()=>{
        selected=k;
        for (const tr of body.rows) tr.dataset.active=String(tr===row);
        detail();
      };
      row.insertCell().append(button);
      row.insertCell().textContent=review.summary.counts[k]??"—";
      const measured=measuredEvents(review,k);
      row.insertCell().textContent=!coverage || movement(k) ? "—" : seconds(totalMs(measured??events));
      row.insertCell().textContent=s?.pointOnly ? "Point" : s && !s.labels.length ? "na" :
        s?.referenceMs!=null ? seconds(s.referenceMs)+(s.points.length ? " + point" : "") : "—";
      row.insertCell().textContent=percent(s?.iou);
      row.insertCell().textContent=percent(coverage/state.durationMs);
    }
    detail();
  }
  field("clinical-summary").onclick=()=>exportCsv("clinical-summary.csv",
    ...clinicalSummaryCsv(review,reference.value,state.result.reviewVersion));
  field("clinical-export").onclick=()=>exportCsv("clinical-intervals.csv",...eventCsv(review,scores,reference.value));
  field("expression-export").onclick=()=>exportCsv("expression-frames.csv",...expressionCsv(state.track,review));
  return {render, current:()=>review, automaticArms:arms.automatic,automaticScene:scene.automatic,reset(){clear(); scene.reset(); arms.reset(); review=null; selected="smile";}};
}
