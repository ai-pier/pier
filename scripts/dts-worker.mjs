import { writeFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { generateDtsBundle } from 'dts-bundle-generator';

const { specs, preferredConfigPath } = workerData;
const bundles = generateDtsBundle(
  specs.map((spec) => spec.entry),
  { preferredConfigPath },
);
await Promise.all(specs.map((spec, index) => writeFile(spec.outPath, bundles[index])));
parentPort?.postMessage({ ok: true, count: specs.length });
