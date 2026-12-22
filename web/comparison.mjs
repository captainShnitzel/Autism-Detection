import {cellAt, copy, eventTime} from "./annotations.mjs";
import {timecode} from "./metrics.mjs";

const paper="#f4f7fb", ink="#162e45", muted="#52677b", navy="#142130";
const styles = {
  A:{main:"#075f59", pale:"#d2f1e8", strong:"#04534b"},
  P:{main:"#304c95", pale:"#e0e8ff", strong:"#223f82"},
};

// Paint a separate, opaque panel. Neither face nor hands can be covered by text.
// The encoder retains the panel between frames, so only changed rows travel.
export function comparisonRenderer(layout, review, png) {
  if (!layout) throw new Error("Restart the annotation review server, then try again.");
  const {width,height,videoWidth:left,videoHeight:bottom} = layout;
  const w=width-left, t=copy[review.language], rtl=review.language==="he";
  const canvas=document.createElement("canvas");
  const ctx=canvas.getContext("2d");
  function fill(x,y,width,height,color,radius=0) {
    ctx.fillStyle=color;
    ctx.beginPath();
    ctx.roundRect(x,y,width,height,radius);
    ctx.fill();
  }
  function text(value,x,y,size,color,maxWidth,weight=500,ltr=false,align="center") {
    ctx.direction=ltr || !rtl ? "ltr" : "rtl";
    ctx.textAlign=align;
    ctx.textBaseline="middle";
    ctx.font=weight+' '+size+'px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle=color;
    ctx.fillText(value,x,y,maxWidth);
  }
  function patch(x,y,width,height,background,draw) {
    canvas.width=width;
    canvas.height=height;
    fill(0,0,width,height,background);
    draw();
    return [x,y,png(canvas)];
  }
  const margin=18, gap=12, middle=Math.round(w*.225);
  const col=Math.floor((w-2*margin-2*gap-middle)/2);
  const second=w-margin-col, clockWidth=245;
  const top=172, foot=94;
  const edges=review.lanes.map((_,i)=>top+Math.round(i*(height-top-foot)/review.lanes.length));
  edges.push(height-foot);
  const staticPatches=[
    patch(left,0,w,top,navy,()=>{
      text(t.title,28,51,37,"#fff",w-clockWidth-255,700,false,"left");
      text("V-"+review.projectId.slice(0,8),w-clockWidth-26,52,23,"#c4d2df",178,600,true,"right");
      fill(0,100,w,top-100,paper);
      for (const [source,x] of [["A",margin],["P",second]]) {
        fill(x,110,col,55,styles[source].main,12);
        text(source,x+30,138,26,"#fff",40,700,true);
        text(t[source],x+col/2+19,138,25,"#fff",col-65,700);
      }
      text(t.behavior,w/2,138,25,ink,middle,700);
    }),
    patch(left,height-foot,w,foot,paper,()=>{
      fill(18,10,w-36,foot-22,"#e2eaf3",14);
      text(t.footer,w/2,foot/2,25,ink,w-74,600);
    }),
  ];
  if (bottom < height-50) {
    // Wide recordings leave useful space for simple instructions under the video.
    const h=height-bottom;
    staticPatches.push(patch(0,bottom,left,h,navy,()=>{
      if (h<250) {
        text(t.timing,left/2,h/2,26,"#c4d2df",left-60);
        return;
      }
      const step=Math.min(h/5,78), offset=(h-step*5)/2;
      const align=rtl?"right":"left", edge=rtl?left-66:66;
      text(t.guide,edge,offset+step*.55,34,"#fff",left-130,700,false,align);
      for (const [i,s] of t.steps.entries()) {
        const y=offset+step*(1.65+i);
        const x=rtl ? edge-21 : edge+21;
        fill(x-21,y-21,42,42,"#2e485c",21);
        text(String(i+1),x,y,24,"#d6f5ed",40,700,true);
        text(s,edge+(rtl?-64:64),y,27,"#fff",left-200,500,false,align);
      }
      text(t.timing,edge,offset+step*4.65,23,"#b8ccdc",left-130,500,false,align);
    }));
  }

  function cell(items,source,x,h) {
    const palette=styles[source];
    const step=(h-10)/items.length;
    for (const [i,item] of items.entries()) {
      const {event:e,status,recent,instant}=item;
      const y=5+i*step, mid=y+step/2;
      const active=e && !recent && !["Gap","Absent","Unclear","Estimate"].includes(status);
      const unsure=e && !recent && ["Unclear","Estimate","Gap"].includes(status);
      const bg=active?palette.pale:unsure?"#fff0cf":"#e9eef4";
      const fg=active?palette.strong:unsure?"#774706":muted;
      fill(x,y,col,step-2,bg,10);
      if (!e) {
        text(t[status],x+col/2,mid,23,muted,col-16,500);
        continue;
      }
      const label=instant ? (recent?t.earlier:t.instant)+" · "+t[status] :
        recent ? t.Ended+" · "+t[e.status] : t[status];
      const compact=step<66, labelY=mid-step*.17;
      const tagWidth=compact?63:76;
      fill(x+12,labelY-(compact?10:16),tagWidth,compact?20:32,
        active?palette.main:unsure?"#875500":"#56697b",6);
      text(e.id,x+12+tagWidth/2,labelY,compact?17:22,"#fff",tagWidth-8,700,true);
      text(label,x+(col+tagWidth+10)/2,labelY,compact?17:24,fg,col-tagWidth-38,700);
      text(eventTime(e),x+col/2,mid+step*.21,compact?16:22,fg,col-18,500,true);
    }
  }

  const previous=[];
  let first=true;
  return (ms,nextMs)=>{
    const row=[ms];
    if (first) row.push(...staticPatches);
    first=false;
    row.push(patch(width-clockWidth,0,clockWidth,100,navy,()=>{
      text(timecode(ms),clockWidth/2,52,36,"#fff",clockWidth-24,700,true);
    }));
    for (const [i,lane] of review.lanes.entries()) {
      const a=cellAt(lane.ai,lane.aiScored,ms,nextMs);
      const p=cellAt(lane.program,lane.programScored,ms,nextMs);
      const signature=[...a,...p].map(c=>(c.event?.id??"")+c.status+(c.recent?"*":"")).join("/");
      if (previous[i]===signature) continue;
      previous[i]=signature;
      const y=edges[i], h=edges[i+1]-y;
      row.push(patch(left,y,w,h,paper,()=>{
        cell(a,"A",margin,h);
        cell(p,"P",second,h);
        text(t[lane.key],w/2,h/2,26,ink,middle-5,650);
      }));
    }
    return row;
  };
}
