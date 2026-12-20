// Review projected trajectories independently of the 3D pose gate. Each
// chain needs all three joints. Convert image fractions to display pixels.
const sub=(a,b)=>[a[0]-b[0],a[1]-b[1]];
const norm=x=>Math.hypot(...x);
const distance=(a,b)=>norm(sub(a,b));
const cosine=(a,b)=>(a[0]*b[0]+a[1]*b[1])/(norm(a)*norm(b)||1);
const overlaps=(a,b)=>a.startMs<b.endMs && b.startMs<a.endMs;

function point(chain,w,h) {
  if (chain?.length!==3 || !chain.every(p=>p?.length===2 &&
      p.every(v=>Number.isFinite(v)&&v>=0&&v<=1))) return null;
  const [s,e,hand]=chain.map(([x,y])=>[x*w,y*h]);
  const v=sub(hand,s),r=norm(v),length=distance(s,e)+distance(e,hand);
  if (length<.05*Math.min(w,h)) return null;
  return {s,hand,v,r,length,extension:r/length};
}

function advance(a,b) {
  return {delta:sub(b.v,a.v),gain:(b.r-a.r)/b.length,
    motion:distance(b.hand,a.hand)/b.length,drift:distance(a.s,b.s)/b.length};
}

// Both wrists move out from their own shoulders in similar directions.
// A single moving camera or a change in overall scale is insufficient.
function bilateral(rows) {
  let run=[], active=[];
  const events=[];
  function finish() {
    if (active.length>=3 && active.at(-1).t-active[0].t>=60) {
      const best=active.reduce((a,b)=>a.score>=b.score?a:b);
      events.push({side:"both",method:"coordinated extension",startMs:Math.min(...active.map(a=>a.start)),
        peakMs:best.t,endMs:active.at(-1).end,towardCaregiver:null});
    }
    active=[];
  }
  for(const row of rows) {
    if (!row.points.every(Boolean) || (run.length && row.t-run.at(-1).t>100)) {
      finish(); run=[];
    }
    if (!row.points.every(Boolean)) continue;
    if (active.length && row.t-active.at(-1).t>200) finish();
    while(run.length && row.t-run[0].t>550) run.shift();
    const [l,r]=row.points;
    let best=null;
    if (Math.min(l.extension,r.extension)>=.88 && cosine(l.v,r.v)>=.65) {
      for(const prior of run) {
        if (row.t-prior.t<130) break;
        const span=distance(l.s,r.s),before=distance(prior.points[0].s,prior.points[1].s);
        if (before<1 || span/before<.7 || span/before>1.3) continue;
        const a=advance(prior.points[0],l),b=advance(prior.points[1],r);
        if (Math.min(a.gain,b.gain,a.motion,b.motion)<.25 ||
            Math.max(a.gain,b.gain)<.35 || Math.max(a.drift,b.drift)>.25 ||
            norm(a.delta)<.3*l.length || norm(b.delta)<.3*r.length ||
            cosine(a.delta,b.delta)<.7) continue;
        const score=a.gain+b.gain;
        if (!best || score>best.score) best={score,start:prior.t,t:row.t,end:row.end};
      }
    }
    if(best) active.push(best);
    run.push(row);
  }
  finish();
  return events;
}

// A moving shoulder rules out the stationary extension test. For a lean,
// require a bent arm, coordinated shoulder and wrist travel, a large
// shoulder-relative change and a sustained straight arm. Neither a pan
// nor a uniform zoom alone changes elbow extension.
function leaning(rows,k,side) {
  const events=[];
  let history=[],active=[];
  function finish() {
    if(active.length>=3 && active.at(-1).t-active[0].t>=100) {
      const peak=active.reduce((a,b)=>a.r>=b.r?a:b);
      events.push({startMs:active[0].start,peakMs:peak.t,endMs:active.at(-1).end,
        side,method:"extension with lean",towardCaregiver:null});
    }
    active=[];
  }
  for(const [i,{t,points}] of rows.entries()) {
    const p=points[k];
    if(!p) continue;
    if(history.length && t-history.at(-1).t>100) history=[];
    if(active.length && t-active.at(-1).t>100) finish();
    while(history.length && t-history[0].t>1000) history.shift();
    const prior=[];
    if(p.extension>=.93) {
      for(const a of history) {
        if(t-a.t<300) break;
        if(a.extension>=.75 || p.r<1.8*a.r || p.length<1.3*a.length) continue;
        const hand=sub(p.hand,a.hand), shoulder=sub(p.s,a.s);
        if(norm(hand)>=.5*p.length && norm(shoulder)>=.5*p.length &&
            norm(sub(p.v,a.v))>=.4*p.length && cosine(hand,shoulder)>=.5) prior.push(a);
      }
    }
    history.push({t,...p});
    if(prior.length<3 || prior.at(-1).t-prior[0].t<60) continue;
    let end=t, last=t, measured=0;
    for(let j=i;j<rows.length && rows[j].t-t<=450;j++) {
      const next=rows[j].points[k];
      if(!next) continue;
      if(rows[j].t-last>100 || next.extension<.9) break;
      last=rows[j].t;
      end=rows[j].end;
      measured+=end-last;
    }
    if(measured>=350) active.push({start:prior[0].t,t,end,r:p.r});
  }
  finish();
  return events;
}

function runs(rows,side) {
  const groups=[];
  let current=[];
  for(const {t,end,points} of rows) {
    const p=points[side];
    if(!p || (current.length && t-current.at(-1).t>100)) current=[];
    if(!p) continue;
    if(!current.length) groups.push(current);
    current.push({...p,t,end});
  }
  return groups;
}

// Require repeated full excursions within a single tracked arm. Suppress
// short isolated folds and end the gesture at a distinct reaching movement.
function cycles(seq,side) {
  const events=[];
  let extended=null,folded=0,train=[];
  const close=()=>{
    if (train.length>=3) events.push({side,method:"repeated flexion",
      startMs:train[0].start,endMs:train.at(-1).end});
    train=[];
  };
  for(const p of seq) {
    if (p.extension>=.8) {
      if(extended && folded>=2 && p.t-extended.t>=200 && p.t-extended.t<=1000) {
        if(train.length && extended.t-train.at(-1).end>600) close();
        train.push({start:extended.t,end:p.end});
      }
      extended=p;
      folded=0;
    } else if (p.extension<.5) folded++;
  }
  close();
  return events;
}

// Refine existing gesture windows using a raised wrist and continuing
// motion. A static pose, a tracking break or lowering the arm ends support.
function expand(seed,seq) {
  const elevated=p=>p.v[1]<=.5*p.length;
  const first=seq.findIndex(p=>p.t>=seed.startMs);
  if(first<0 || seq[first].t>=seed.endMs || !elevated(seq[first])) return seed;
  let start=first;
  while(start>0 && seq[start-1].t>=seed.startMs-300 && elevated(seq[start-1])) start--;
  let endMs=seed.endMs;
  for(let i=first;i<seq.length;i++){
    const x=seq[i];
    if(x.t<seed.endMs)continue;
    if(!elevated(x) || x.t>=seed.endMs+3000) break;
    let moving=false;
    for(let j=i-1;j>=first && x.t-seq[j].t<=450;j--) {
      if(distance(x.v,seq[j].v)>.09*x.length) { moving=true; break; }
    }
    if(!moving && x.t-endMs>200) break;
    if(moving) endMs=x.end;
  }
  return {...seed,startMs:Math.min(seed.startMs,seq[start].t),endMs,method:"raised wrist"};
}

function gestures(rows,base,reaches) {
  const all=[];
  for(const [k,side] of ["left","right"].entries()){
    const segments=runs(rows,k);
    const candidates=segments.flatMap(seq=>cycles(seq,side));
    const related=reaches.filter(r=>r.side===side||r.side==="both");
    for (const seed of base.filter(e=>e.side===side)) {
      if(related.some(e=>e.startMs<=seed.startMs && seed.endMs<=e.endMs)) continue;
      const seq=segments.find(s=>s[0].t<=seed.startMs && s.at(-1).end>=seed.endMs);
      candidates.push(seq?expand({...seed},seq):{...seed});
    }
    const merged=[];
    for (const x of candidates.sort((a,b)=>a.startMs-b.startMs)) {
      for (const r of related) {
        if(!overlaps(x,r)) continue;
        if(x.startMs<r.startMs) x.endMs=r.startMs;
        else x.startMs=r.endMs;
      }
      if (x.endMs-x.startMs<180) continue;
      const prev=merged.at(-1);
      if(prev && x.startMs<=prev.endMs) prev.endMs=Math.max(prev.endMs,x.endMs);
      else merged.push(x);
    }
    all.push(...merged);
  }
  return all.sort((a,b)=>a.startMs-b.startMs);
}

export function movementReview(track,arms) {
  const {width,height}=track?.scene?.camera??{};
  if(!arms?.joints || !arms.trackedMs || arms.profileMs || !track?.gaze?.length ||
      !(width>0 && height>0) || !arms.gesture || !arms.reach) return arms;
  const rows=track.gaze.map(([t],i)=>({t,end:Math.min(track.gaze[i+1]?.[0]??arms.durationMs,t+100),
    points:[0,1].map(k=>point(arms.joints[t]?.[k],width,height))}));
  const reach=[...arms.reach];
  for(const e of [...bilateral(rows),...leaning(rows,0,"left"),...leaning(rows,1,"right")]) {
    if(!reach.some(r=>r.startMs<=e.endMs+150 && r.endMs>=e.startMs-150)) reach.push(e);
  }
  reach.sort((a,b)=>a.startMs-b.startMs);
  const gesture=gestures(rows,arms.gesture,reach);
  const projectedMs=rows.reduce((sum,row)=>sum+(row.points.some(Boolean)?row.end-row.t:0),0);
  return {...arms,reach,gesture,projectedMs};
}
