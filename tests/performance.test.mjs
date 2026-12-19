import test from "node:test";
import assert from "node:assert/strict";
import {runCsv} from "../web/diagnostics.mjs";

test("Performance CSV contains counters without individual samples or joints", () => {
  const [, rows] = runCsv({systemLoad:{processTree:{threads:{peak:6}}},
    limbs:{joints:{private:1},backend:"CPU"},sceneRun:{samples:[{private:2}]}});
  assert.deepEqual(Object.fromEntries(rows), {"systemLoad.processTree.threads.peak":6, "arms.backend":"CPU"});
});
