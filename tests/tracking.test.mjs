import test from "node:test";
import assert from "node:assert/strict";
import {drawEyeOverlay} from "../web/charts.mjs";
import {frameText, frameCsv, trackingState} from "../web/diagnostics.mjs";
import {detectGaze} from "../web/gaze.mjs";
import {coordinates} from "../web/regions.mjs";

test("area entry accepts normalized boxes and refuses omitted coordinates",()=>{
  assert.deepEqual(coordinates(" 0, 0.1, .9, 1 "),[0,.1,.9,1]);
  assert.deepEqual(coordinates(".1 .2 .6 .8"),[.1,.2,.6,.8]);
  for (const value of [", .1,.9,1","0,,.9,1","1, 0, .8, 1","0 0 .01 .1","0, .5, 1, 2"]) {
    assert.equal(coordinates(value),null);
  }
});

function review(o) {
  const track = {gaze:[[100]], observations:[{timestamp_ms:100, passes:"missing", ...o}]};
  const result = detectGaze(track.gaze, 133, "camera", track.observations);
  const [headers, [row]] = frameCsv(track, result, "camera");
  assert.equal(headers.length, row.length);
  assert.equal(new Set(headers).size, headers.length);
  return {frame:result.frames[0], csv:Object.fromEntries(headers.map((k,i) => [k,row[i]]))};
}

test("a redetected head stays separate from rejected eyes and missing gaze", () => {
  const {frame,csv} = review({
    reason:"eyes_unusable", head:{source:"face_mesh",yaw_deg:-45,pitch_deg:0},
    right:{status:"geometry"}, left:{status:"narrow"},
    tracking:{full_frame:"accepted",head:"redetected",right:"geometry",left:"narrow",gaze:"unavailable"},
  });
  const [, , status, retry] = frameText(frame);
  assert.match(status,/Head redetected.*Right eye .*geometry rejected.*Left eye opening too narrow.*Gaze unavailable/);
  assert.match(retry,/Full-frame retry accepted/);
  assert.equal(csv.full_frame_retry,"accepted");
  assert.equal(csv.tracking_head,"redetected");
  assert.equal(csv.head_yaw_deg,-45);
  assert.equal(csv.tracking_gaze,"unavailable");
  assert.equal(csv.gaze_x,null);
});

test("crop failures identify the actual reason, and old tracks avoid guessing", () => {
  const o = {reason:"no_profile_consensus",body:{center_x:.5,center_y:.5}};
  const [evidence,,,retry] = frameText(review(o).frame);
  assert.doesNotMatch(evidence,/disagree|no agreement/i);
  assert.equal(retry,"");
  const crop = {status:"rejected",reason:"single_view",attempts:6,usable:1,
    yaws:[-38],pitches:[-18],no_face:4,invalid_transform:0,off_center:1};
  const {frame, csv} = review({...o,tracking:{full_frame:"no_face",head:"located",crop}});
  const [, , status, detail] = frameText(frame);
  assert.match(status,/located without an angle/);
  assert.match(detail,/no face.*one usable view.*1\/6.*Yaw -38.0°.*1 off center/);
  assert.equal(csv.crop_reason,"single_view");
  assert.deepEqual(JSON.parse(csv.crop_yaws_deg),[-38]);
  assert.equal(csv.crop_attempts,6);
  assert.equal(csv.crop_off_center,1);
  assert.equal(trackingState({reason:"eyes_disagree",head:{source:"face_mesh"}}).gaze,"conflict");
});

test("interpolated head angles export separately and never provide measured vectors", () => {
  const {frame,csv} = review({reason:"no_profile_consensus",head:{
    source:"temporal_3d",yaw_deg:36,pitch_deg:12,roll_deg:3},
    temporal:{before_ms:67,after_ms:133,anchor_source:"mesh",angle_deg:3},
    tracking:{head:"inferred",gaze:"unavailable"}});
  const [,angles,status,detail] = frameText(frame);
  assert.match(status,/Head inferred in 3D.*Gaze unavailable/);
  assert.match(angles,/yaw 36.0°/);
  assert.match(detail,/00:00.067.*00:00.133.*display only/);
  assert.equal(csv.tracking_head,"inferred");
  assert.equal(csv.temporal_yaw_deg,36);
  assert.equal(csv.temporal_before_ms,67);
  assert.equal(csv.head_yaw_deg,undefined);
  assert.equal(csv.head_x,null);
  assert.equal(csv.gaze_x,null);
});

test("mouth dots follow the contained video and can be inspected independently of the eyes", () => {
  const dots = [];
  const context = new Proxy({
    arc(x,y,r) { this.dot = [x,y,r]; },
    fill() { dots.push([...this.dot,this.fillStyle]); },
  }, {get:(obj,key) => obj[key] ?? (() => {})});
  const surface = {context,width:800,height:400,include(){}};
  const track = {samples:[[0,.5,.5],[40],[80]],indices:[1],lipIndices:[61,146,291],
    lipSamples:[[[.25,.75],[.35,.8],[.75,.75]],[[.3,.8],null,[1.2,.5]],null]};
  const draw = (ms, flags={}) => {
    dots.length=0;
    drawEyeOverlay(null,{videoWidth:200,videoHeight:400},track,ms/1000,"toward",
      {surface,radius:1,...flags});
    return dots;
  };
  assert.deepEqual(draw(0).map(d=>d.slice(0,2)), [[400,200],[350,300],[370,320],[450,300]]);
  assert.deepEqual(draw(0,{showEyes:false}).map(d=>d[3]), ["#ffda34","#ff9e58","#ffda34"]);
  assert.equal(draw(0,{showMouth:false}).length, 1);
  assert.deepEqual(draw(40).map(d=>d.slice(0,2)), [[360,320]]);
  assert.equal(draw(80).length,0);
  assert.equal(draw(500).length,0);
  delete track.lipSamples;
  assert.equal(draw(0).length,1);
});

test("only the inferred head receives a dashed blue arrow, without a gaze arrow", t => {
  const original = globalThis.window;
  t.after(() => { if (original === undefined) delete globalThis.window; else globalThis.window=original; });
  globalThis.window = {devicePixelRatio:1};
  const lines = [];
  const context = new Proxy({
    setLineDash() { lines.push("dash"); },
    stroke() { lines.push(this.strokeStyle); },
  }, {get:(obj,key) => obj[key] ?? (() => {})});
  const canvas = {clientWidth:500,clientHeight:300,getContext:()=>context};
  const track = {samples:[[100]],headCenters:[[.5,.5]],indices:[]};
  const render = frame => drawEyeOverlay(canvas,{videoWidth:500,videoHeight:300},track,.1,
    "uncertain",{showHead:true,showGaze:true,frames:[frame]});
  render(review({head:{source:"temporal_3d",yaw_deg:40,pitch_deg:0}}).frame);
  assert.deepEqual(lines, ["#fff0a0","dash","#122034","#48caff"]);
  lines.length=0;
  render(review({head:{source:"profile_retry",yaw_deg:40,pitch_deg:0}}).frame);
  assert.deepEqual(lines, ["#fff0a0","#122034","#48caff"]);
});

test("raw sensor support remains identifiable when a blink withholds the gaze vector", () => {
  const {frame} = review({reason:"monocular", tracking:{head:"measured",gaze:"monocular"}});
  frame.reason = frame.decision = "blink";
  assert.match(frameText(frame)[2], /Gaze monocular \(vector withheld\)/);
});

test("arm segments use display coordinates and the source PTS even with missing face data",()=>{
  const dots=[], paths=[], bounds=[];
  const context=new Proxy({
    moveTo(x,y){paths.push([x,y]);},lineTo(x,y){paths.push([x,y]);},
    arc(x,y){dots.push([x,y]);},
  }, {get:(obj,key)=>obj[key]??(()=>{})});
  const surface={context,width:800,height:400,include(x,y){bounds.push([x,y]);}};
  const track={samples:[[0],[37],[70],[250]],indices:[]};
  const arms={0:[[[0,.5],[.5,.25],[1,.1]],null],
    70:[null,[null,[.3,.25],[.35,.4]]],250:[[[.4,.3],null,[.3,.1]],null]};
  function draw(ms,armJoints=arms) {
    dots.length=paths.length=bounds.length=0;
    drawEyeOverlay(null,{videoWidth:200,videoHeight:400},track,ms/1000,"uncertain",
      {surface,armJoints,showEyes:false,showMouth:false});
    assert.deepEqual(bounds,dots);
    return dots.slice();
  }
  assert.deepEqual(draw(0),[[300,200],[400,100],[500,40]]);
  assert.deepEqual(paths,dots);
  assert.deepEqual(draw(36),draw(0));
  assert.deepEqual(draw(37),[]);
  assert.deepEqual(draw(70),[[360,100],[370,160]]);
  assert.deepEqual(draw(170),[]);
  assert.deepEqual(draw(250),[]);
  assert.deepEqual(draw(0,null),[]);
  assert.deepEqual(draw(0,{0:[[[.1,.2],[NaN,.5],[.3,.5]],null]}),[]);
});
