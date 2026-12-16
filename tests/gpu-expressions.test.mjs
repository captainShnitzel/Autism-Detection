import assert from "node:assert/strict";
import {copyFileSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {pathToFileURL} from "node:url";

test("browser reports named channels from primary and fresh face fits, including crop retries", async t => {
  const directory = mkdtempSync(join(tmpdir(), "gaze-worker-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const worker = join(directory, "worker.mjs");
  copyFileSync(new URL("../gpu_worker.mjs", import.meta.url), worker);
  writeFileSync(join(directory, "vision_bundle.mjs"), `
    export const FilesetResolver = {forVisionTasks: () => ({})};
    export const PoseLandmarker = {createFromOptions: () => ({})};
    export const FaceLandmarker = {createFromOptions(_, options) {
      const channels = ["eyeBlinkLeft","mouthSmileRight","jawOpen","cheekSquintLeft",
        "mouthSmileLeft","eyeBlinkRight","cheekSquintRight"];
      const categories = channels.map((categoryName,i) => ({categoryName,score:i/10}));
      const detect = image => ({faceLandmarks:[image.width>=3 ?
        Array.from({length:478},(_,i)=>({x:i,y:image.data[0],z:-i})) : [{x:0,y:0,z:0}]],
        facialTransformationMatrixes:[{data:Array.from({length:16},(_,i)=>i)}],
        faceBlendshapes:options.outputFaceBlendshapes ? [{categories:image.width===4 ? categories.slice(1) : categories}] : []});
      return {detect, detectForVideo:detect};
    }};
  `);
  const replies = [];
  const socket = {readyState: 1, send: message => replies.push(typeof message==="string" ? JSON.parse(message) : message)};
  const browser = {
    location: {href:"http://127.0.0.1/"},
    WebSocket: class { static OPEN = 1; constructor() {return socket;} },
    ImageData: class {constructor(data, width, height) {Object.assign(this,{data,width,height});}},
    document: {
      getElementById: () => ({}),
      createElement: () => ({getContext: () => ({getExtension: () => ({}), getParameter: () => "synthetic"})}),
    },
  };
  for (const [k, v] of Object.entries(browser)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, k);
    t.after(() => before ? Object.defineProperty(globalThis, k, before) : delete globalThis[k]);
    Object.defineProperty(globalThis, k, {configurable: true, value: v});
  }
  await import(pathToFileURL(worker).href);
  await socket.onopen();
  assert.deepEqual(replies.shift(), {renderer: "synthetic"});
  for (const id of [0, 3, 2]) {
    socket.onmessage({data: new Uint32Array([id, 1, 1, 10, 0]).buffer});
    const result = replies.shift();
    assert.equal(result.error, undefined);
    assert.deepEqual(result.blendshapes, [
      ["eyeBlinkLeft",0], ["mouthSmileRight",.1], ["cheekSquintLeft",.3],
      ["mouthSmileLeft",.4], ["eyeBlinkRight",.5], ["cheekSquintRight",.6],
    ]);
  }

  // A sparse channel set must retain its names, with all landmarks intact.
  socket.onmessage({data:new Uint32Array([0,4,1,11,0,0,0,0]).buffer});
  const partial = replies.shift();
  assert.equal(partial.count,478);
  assert.equal(partial.points.length,478);
  assert.deepEqual(partial.blendshapes,[["mouthSmileRight",.1],["cheekSquintLeft",.3],
    ["mouthSmileLeft",.4],["eyeBlinkRight",.5],["cheekSquintRight",.6]]);

  // Exercise the actual encoder, both mirror views, and every landmark index.
  for (const id of [0,3,2,4]) {
    socket.onmessage({data: new Uint32Array([id,3,1,12,21,22,23]).buffer});
    for (const y of id===4 ? [21,23] : [21]) {
      const packet = replies.shift();
      assert.equal(packet.byteLength,5856);
      const view = new DataView(packet);
      assert.deepEqual(Array.from({length:6},(_,i)=>view.getUint32(i*4,true)),
        [0x31465247,id,12,478,16,6]);
      assert.ok(view.getFloat64(24,true)>=0);
      const values = new Float32Array(packet,32);
      for (let i=0;i<478;i++) assert.deepEqual([...values.slice(3*i,3*i+3)],[i,y,-i]);
      assert.deepEqual([...values.slice(1434,1450)],Array.from({length:16},(_,i)=>i));
      assert.deepEqual([...values.slice(-6)],[.4,.1,.3,.6,0,.5].map(Math.fround));
    }
  }
  assert.equal(replies.length,0);
});
