// Regenerates public/sounds/alarm-v1.wav, the looping-style alarm tone used
// for reminder notifications on iOS. The file is committed; rerun this script
// only when changing the tone, and bump the file name (alarm-v2.wav, …) so
// devices replace the copy cached in Library/Sounds.
//
//   node scripts/generate-alarm-sound.mjs
//
// iOS truncates notification sounds longer than 30 seconds and silently plays
// the default chime instead, so total duration must stay under that limit.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SAMPLE_RATE = 16_000;
const BEEP_FREQUENCY_HZ = 1_400;
const BEEP_SECONDS = 0.15;
const BEEP_GAP_SECONDS = 0.1;
const BEEPS_PER_GROUP = 4;
const GROUP_PAUSE_SECONDS = 0.35;
const GROUP_COUNT = 21; // ≈ 28.4s total, safely under the 30s iOS limit
const FADE_SECONDS = 0.008;
const AMPLITUDE = 0.8;

const groupSeconds =
  BEEPS_PER_GROUP * (BEEP_SECONDS + BEEP_GAP_SECONDS) + GROUP_PAUSE_SECONDS;
const totalSeconds = GROUP_COUNT * groupSeconds;
const totalSamples = Math.floor(totalSeconds * SAMPLE_RATE);
const samples = new Int16Array(totalSamples);

const beepSamples = Math.floor(BEEP_SECONDS * SAMPLE_RATE);
const fadeSamples = Math.floor(FADE_SECONDS * SAMPLE_RATE);

for (let group = 0; group < GROUP_COUNT; group += 1) {
  for (let beep = 0; beep < BEEPS_PER_GROUP; beep += 1) {
    const beepStartSeconds =
      group * groupSeconds + beep * (BEEP_SECONDS + BEEP_GAP_SECONDS);
    const startSample = Math.floor(beepStartSeconds * SAMPLE_RATE);

    for (let index = 0; index < beepSamples; index += 1) {
      const time = index / SAMPLE_RATE;
      // Fundamental plus a quieter second harmonic reads as "alarm" rather
      // than a soft sine chime.
      let value =
        Math.sin(2 * Math.PI * BEEP_FREQUENCY_HZ * time) * 0.85 +
        Math.sin(2 * Math.PI * BEEP_FREQUENCY_HZ * 2 * time) * 0.15;

      // Short raised-cosine fades kill the clicks at beep edges.
      if (index < fadeSamples) {
        value *= 0.5 - 0.5 * Math.cos((Math.PI * index) / fadeSamples);
      }
      const fromEnd = beepSamples - 1 - index;
      if (fromEnd < fadeSamples) {
        value *= 0.5 - 0.5 * Math.cos((Math.PI * fromEnd) / fadeSamples);
      }

      samples[startSample + index] = Math.round(value * AMPLITUDE * 32767);
    }
  }
}

const dataBytes = samples.length * 2;
const header = Buffer.alloc(44);
header.write("RIFF", 0, "ascii");
header.writeUInt32LE(36 + dataBytes, 4);
header.write("WAVE", 8, "ascii");
header.write("fmt ", 12, "ascii");
header.writeUInt32LE(16, 16); // PCM chunk size
header.writeUInt16LE(1, 20); // PCM format
header.writeUInt16LE(1, 22); // mono
header.writeUInt32LE(SAMPLE_RATE, 24);
header.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
header.writeUInt16LE(2, 32); // block align
header.writeUInt16LE(16, 34); // bits per sample
header.write("data", 36, "ascii");
header.writeUInt32LE(dataBytes, 40);

const outputPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "public",
  "sounds",
  "alarm-v1.wav",
);
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(
  outputPath,
  Buffer.concat([header, Buffer.from(samples.buffer)]),
);

console.log(
  `Wrote ${outputPath} (${totalSeconds.toFixed(1)}s, ${(
    (44 + dataBytes) /
    1024
  ).toFixed(0)} KiB)`,
);
