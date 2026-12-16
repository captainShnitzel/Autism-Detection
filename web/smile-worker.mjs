import {estimateSmiles} from "./smiles.mjs";

self.onmessage = ({data: {observations, durationMs}}) => {
  self.postMessage(estimateSmiles(observations, durationMs));
};
