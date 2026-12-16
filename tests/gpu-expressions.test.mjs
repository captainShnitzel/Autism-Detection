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
      const detect = () => ({faceLandmarks:[[{x:0,y:0,z:0}]],facialTransformationMatrixes:[],
        faceBlendshapes:options.outputFaceBlendshapes ? [{categories}] : []});
      return {detect, detectForVideo:detect};
    }};
  `);
  const replies = [];
  const socket = {readyState: 1, send: message => replies.push(JSON.parse(message))};
  const browser = {
    location: {href:"http://127.0.0.1/"},
    WebSocket: class { static OPEN = 1; constructor() {return socket;} },
    ImageData: class {constructor(_, width, height) {Object.assign(this,{width,height});}},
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
});
