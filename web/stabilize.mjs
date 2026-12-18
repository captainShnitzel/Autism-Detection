// Offline, symmetric smoothing in angle space. Reliability values are engineering
// weights, not posterior probabilities. No event labels are used by this module.
const clip=x=>Math.min(1,Math.max(0,x));
const delta=(a,b)=>((a-b+540)%360)-180;
const separation=(a,b)=>Math.hypot(delta(a[0],b[0]),a[1]-b[1]);
const valid=p=>p?.length===2 && p.every(Number.isFinite);
const sides=["left","right"];

export function reliability(o) {
  const h=o?.head;
  const bad=!h || h.source==="temporal_3d" || o.reason==="subject_rejected" ||
    o.passes==="head_conflict" || !valid([h.yaw_deg,h.pitch_deg]);
  if (bad) return {head:0,eyes:0};
  const agreement=Number.isFinite(o.reverse_yaw) ?
    clip(1-Math.abs(delta(o.reverse_yaw,h.yaw_deg))/25) : .6;
  const head=h.source==="face_mesh" ? .55+.25*agreement+.2*clip(1-(o.mesh?.error??.04)/.10) :
    h.source==="profile_retry" ? .55 : .32;
  if (o.passes==="conflict" || !o.eyes && !o.candidateUsed) return {head,eyes:0};
  const usable=sides.filter(s=>o[s]?.status==="ok");
  if (!usable.length) return {head,eyes:0};
  const eye=s=>{
    const e=o[s], visible=o.mesh?.lids?.[s]?.visible;
    return .25*clip((e.width_px??10)/22)+.2*clip((e.opening??.2)/.25)+
      .25*clip((visible??.65)/.70)+.15*clip(1-(e.center_error??.02)/.09)+
      .15*clip(1-(e.lid_error??.02)/.045);
  };
  const both=usable.length===2 && (o.eyes?.eyes_used===2 || o.candidateUsed);
  const agreementEye=both ? clip(1-Math.hypot((o.left.horizontal??0)-(o.right.horizontal??0),
    (o.left.vertical??0)-(o.right.vertical??0))/.25) : 0;
  const pass=o.passes==="both" && valid(o.forward_direction) && valid(o.backward_direction)
    ? clip(1-separation(o.forward_direction,o.backward_direction)/16) : .4;
  const eyes=(both?1:.55)*(.60*Math.min(...usable.map(eye))+.2*agreementEye+.2*pass);
  return {head,eyes};
}

// Each segment has a consistent source. An absent, invalid or closed eye
// ends gaze smoothing without interrupting the independently tracked head.
export function smoothAngles(rows, radiusMs=100) {
  const adjacent=(a,b)=>a && b && a.group===b.group && b.time>a.time && b.time-a.time<=80;
  return rows.map((at,i)=>{
    if (!at || !radiusMs) return at?.point ?? null;
    const prev=rows[i-1], next=rows[i+1];
    if (!adjacent(prev,at) || !adjacent(at,next)) return at.point;
    const travel=separation(prev.point,next.point);
    // A common direction on both sides supports correcting an isolated outlier.
    // A real rapid turn has displaced neighbors and keeps its original timing.
    const outlier=travel<4 && Math.min(separation(at.point,prev.point),separation(at.point,next.point))>8;
    const center=outlier? [prev.point[0]+.5*delta(next.point[0],prev.point[0]),
      .5*(prev.point[1]+next.point[1])]:at.point;
    const width=(.86-.47*at.weight)*radiusMs;
    let sum=0,dx=0,dy=0;
    for (let sign of [-1,1]) {
      for (let j=i+sign;j>=0 && j<rows.length;j+=sign) {
        const v=rows[j], p=rows[j-sign];
        if (!(sign>0 ? adjacent(p,v) : adjacent(v,p)) || Math.abs(v.time-at.time)>radiusMs) break;
        const dist=separation(v.point,center);
        if (dist>14) break;
        const w=v.weight*Math.exp(-.5*(((v.time-at.time)/width)**2+(dist/7)**2));
        dx+=w*delta(v.point[0],center[0]);
        dy+=w*(v.point[1]-center[1]);
        sum+=w;
      }
    }
    const centerWeight=outlier ? .03 : at.weight;
    const gain=outlier ? 1 : 1/(1+(travel/10)**4);
    const denom=centerWeight+sum;
    if (!denom) return at.point;
    return [center[0]+gain*dx/denom,center[1]+gain*dy/denom];
  });
}

// Suppress residual frame jitter within one continuous fit. Use real frame
// times and a centered window. Fast turns receive almost no extra smoothing.
export function settle(rows,radiusMs) {
  const points=smoothAngles(rows,radiusMs);
  if (!radiusMs) return points;
  return points.map((p,i)=>{
    const l=points[i-1],r=points[i+1];
    if (!l || !p || !r || rows[i-1].group!==rows[i].group || rows[i+1].group!==rows[i].group)
      return p;
    const a=rows[i].time-rows[i-1].time,b=rows[i+1].time-rows[i].time;
    if (a<=0 || b<=0 || Math.max(a,b)>Math.min(70,radiusMs)) return p;
    const excursion=Math.max(separation(p,l),separation(p,r));
    // Protect the ambiguous band between camera and away thresholds.
    const radius=Math.hypot(...p);
    if (excursion>8 || (radius>=16 && radius<=28)) return p;
    const speed=1000*separation(l,r)/(a+b);
    const gain=(.5-.22*rows[i].weight)/(1+(speed/90)**4);
    return [p[0]+gain*(b*delta(l[0],p[0])+a*delta(r[0],p[0]))/(a+b),
      p[1]+gain*(b*(l[1]-p[1])+a*(r[1]-p[1]))/(a+b)];
  });
}

export function stabilize(samples, observations, radiusMs) {
  const quality=observations.map(reliability);
  const heads=[],directions=[];
  for (const [i,row] of samples.entries()) {
    const o=observations[i], h=o?.head, q=quality[i];
    const time=row[0], aligned=o?.timestamp_ms===time;
    const group=h?.source+"-"+!!o?.fitActive;
    heads.push(aligned && q?.head>0 ? {time,group,weight:q.head,point:[h.yaw_deg,h.pitch_deg]} : null);
    const open=sides.some(k=>o?.[k]?.status==="ok" && (o[k].opening??0)>=.14);
    directions.push(aligned && q?.eyes>0 && valid(row.slice(1)) && open ?
      {time,group:group+"-"+o.eyes?.eyes_used,weight:Math.sqrt(q.head*q.eyes),point:row.slice(1)} : null);
  }
  const head=settle(heads,radiusMs), gaze=settle(directions,radiusMs);
  return {
    observations: observations.map((o,i)=>!o ? o : {...o,reliability:quality[i],
      rawHead:o.head,head:head[i]?{...o.head,yaw_deg:head[i][0],pitch_deg:head[i][1]}:o.head}),
    samples:samples.map((row,i)=>gaze[i]?[row[0],...gaze[i]]:row),
  };
}

// Only the player badge retains its color during a brief gap. The timeline,
// labels, event logic and measured duration continue to use the original kind.
export function markDisplayGaps(spans,frames,maxMs) {
  let i=0;
  for (const [j,gap] of spans.entries()) {
    const left=spans[j-1],right=spans[j+1];
    if (gap.kind!=="uncertain" || !left || left.kind==="uncertain" ||
        left.kind!==right?.kind || gap.endMs-gap.startMs>maxMs) continue;
    while (i<frames.length && frames[i].time<gap.startMs) i++;
    let safe=true;
    for (let k=i;k<frames.length && frames[k].time<gap.endMs;k++) {
      const f=frames[k];
      if (f.obs?.reason==="subject_rejected" || ["conflict","head_conflict"].includes(f.obs?.passes)
          || f.decision==="unconfirmed_return" || (f.raw!=="uncertain" && f.raw!==left.kind)) {
        safe=false;
        break;
      }
    }
    if (safe) gap.displayContext=left.kind;
  }
}
