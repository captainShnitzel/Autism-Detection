// Iris-to-lid distances at the iris x coordinate, in units of eye width.
// Positive vertical points down from the midpoint of the two fitted lids.
// These geometric cues share input landmarks.
const sides = ["left","right"];
const median = values => {
  values.sort((a,b)=>a-b);
  const half = Math.floor(values.length/2);
  return (values[half]+values[values.length-1-half])/2;
};

function margins(f) {
  const o=f.obs;
  // The socket check already requires usable bilateral fits and a moderate pose.
  if (!f.socket?.visible || !o?.fitActive || o.passes!=="both" || f.inferred ||
      f.reason==="blink" || o.timestamp_ms!==f.time || !(f.end>f.time && f.end-f.time<=100) ||
      !sides.every(s=>{
        const e=o[s];
        return e?.status==="ok" && [e.opening,e.vertical,e.iris_y].every(Number.isFinite) &&
          e.opening>=.10 && Math.abs(e.vertical)<=e.opening/2;
      })) return null;
  return sides.map(s=>{
    const {opening,vertical,iris_y}=o[s];
    return {upper:opening/2+vertical, lower:opening/2-vertical, y:iris_y};
  });
}

export function reviewLids(frames) {
  const pairs=frames.map(margins);
  const anchors=[];
  for (const [i,p] of pairs.entries()) {
    const f=frames[i];
    if (p && f.offset!=null && sides.every(s=>f.obs[s].opening>=.25 &&
        f.obs.mesh.lids[s].visible>=.55)) anchors.push({time:f.time, pair:p});
  }
  if (anchors.length<30 || anchors.at(-1).time-anchors[0].time<1000) return null;
  const base=sides.map((_,i)=>({
    upper:median(anchors.map(p=>p.pair[i].upper)), lower:median(anchors.map(p=>p.pair[i].lower)),
    y:median(anchors.map(p=>p.pair[i].y)),
  }));
  if (base.some(b=>Math.min(b.upper,b.lower)<.05)) return null;
  const result={anchors:anchors.length, withheld:0, down:0};
  let pending=[], descent=[];
  function finishReturn() {
    // A short restricted prefix cannot borrow confirmation from later open eyes.
    if (pending.length>=2 && pending.at(-1).end-pending[0].time>=100) {
      for (const f of pending) f.restrictedStart=true;
    }
    pending=[];
  }
  function finishDown() {
    // Only label the direction of an existing away measurement. Both irises
    // must descend in socket and corner coordinates for the entire run.
    if (descent.length>=4 && descent.at(-1).end-descent[0].time>=200) {
      for (const f of descent) f.lidDown=true;
    }
    descent=[];
  }
  let returning=true;
  for (const [i,f] of frames.entries()) {
    const p=pairs[i];
    if (i && frames[i-1].end!==f.time) {
      finishReturn();
      finishDown();
      returning=true;
    }
    const toward=f.raw==="toward";
    const ratios=p?.map((e,k)=>[e.upper/base[k].upper,e.lower/base[k].lower]);
    if (ratios) f.lidRatios=ratios.flat();
    // Upper lid much closer to the iris than usual, with a measurable
    // lower margin on each side. Symmetric squinting is inconclusive.
    if (returning && toward && !f.steadyPair && ratios?.every(([u,l])=>u<.50 && l-u>.20)) {
      pending.push(f);
    } else {
      finishReturn();
      returning=!toward;
    }
    if (f.raw==="away" && p && Math.abs(f.obs.head.yaw_deg)<25 &&
        p.every((e,k)=>e.y-base[k].y>=.025 && f.socket.shift[k]>=.025 &&
          ratios[k][0]<.7 && ratios[k][1]<1.05)) {
      descent.push(f);
    } else finishDown();
  }
  finishReturn();
  finishDown();
  return result;
}
