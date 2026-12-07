// Plays a track written by `--engine-track` through the engine's own SignalBus, frame by frame, and checks
// that the timeline, the nine channels and every event arrive as the encoder wrote them. Pure Node: no
// build and no browser.
//
//   node tools/check_engine_track.mjs ../engine engine_track.json
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const engine = path.resolve(process.argv[2]);
const { SignalBus, CHANNELS } = await import(pathToFileURL(path.join(engine, 'src/sequencer/SignalBus.js')).href);
const { TL, FPS } = await import(pathToFileURL(path.join(engine, 'src/core/timeline.js')).href);
const track = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const fails = []; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails.push(m); };
const TYPES = ['spark', 'screw', 'latch', 'sock', 'blast', 'reassemble', 'fault'];

const bus = new SignalBus();
let fired = {};
for (const type of TYPES) bus.on(type, (e) => (fired[type] ||= []).push({ t: bus.t, ...e }));
bus.loadTrack(track);
ok(Object.keys(track.phases).every((k) => TL[k] === track.phases[k]), `loadTrack() set the engine timeline from the track: T_BOOM ${TL.T_BOOM}, T_END ${TL.T_END}`);

const end = Math.round(TL.T_END * FPS);
function play() {
  bus.reset(); fired = {};
  let mismatches = 0, outOfRange = 0; const peak = {}, sum = {}, phases = [];
  for (let f = 0; f < end; f++) {
    bus.update(f);
    const want = track.frames[Math.min(track.frames.length - 1, Math.floor((f / FPS) * track.fps))];
    for (const k of CHANNELS) {
      const v = bus.values[k];
      if (Math.abs(v - want[k]) > 1e-9) mismatches++;
      if (!(v >= 0 && v <= 1)) outOfRange++;
      peak[k] = Math.max(peak[k] ?? 0, v); sum[k] = (sum[k] ?? 0) + v;
    }
    if (phases.at(-1)?.phase !== bus.values.phase) phases.push({ phase: bus.values.phase, t: +(f / FPS).toFixed(3) });
  }
  // copies: the stress probes further down move the clock around and fire events of their own
  return { mismatches, outOfRange, peak, sum, phases, fired: Object.fromEntries(Object.entries(fired).map(([k, v]) => [k, v.slice()])), faults: bus.faults.map((f) => ({ ...f })) };
}
const run = play();
ok(Math.abs(end - track.frames.length) <= 1, `engine plays ${end} frames, track has ${track.frames.length}`);
ok(run.mismatches === 0 && run.outOfRange === 0, `all ${CHANNELS.length} channels read back from the track on every frame, inside 0..1`);
ok(CHANNELS.every((k) => run.peak[k] > 0.3), 'every channel is driven: peaks ' + CHANNELS.map((k) => `${k} ${run.peak[k].toFixed(2)}`).join(', '));
console.log('     means: ' + CHANNELS.map((k) => `${k} ${(run.sum[k] / end).toFixed(2)}`).join(', '));
for (const [type, key] of [['latch', 'T_LATCH'], ['sock', 'T_SOCK'], ['blast', 'T_BOOM'], ['reassemble', 'T_RE']]) {
  const got = run.fired[type] || [];
  ok(got.length === 1 && got[0].t >= TL[key] && got[0].t - TL[key] < 1.01 / FPS, `'${type}' fired once, on the frame at ${key} = ${TL[key]} (fired at ${got[0]?.t.toFixed(3)})`);
}
const inTrack = (type) => track.events.filter((e) => e.type === type && e.t < TL.T_END).length;
ok(TYPES.every((type) => (run.fired[type] || []).length === inTrack(type)),
  'every event in the track fired exactly once: ' + TYPES.map((type) => `${type} ${(run.fired[type] || []).length}/${inTrack(type)}`).join(', '));
ok((run.fired.spark || []).every((e) => e.t < TL.T_BOOM + 1 / FPS && e.n >= 8 && e.n <= 32), 'spark bursts all come before the blast, 8..32 sparks each');
// fault lines must reach the log the HUD draws, not just the bus
const wantFaults = track.events.filter((e) => e.type === 'fault').sort((a, b) => a.t - b.t).map((e) => e.label);
ok(run.faults.length === wantFaults.length && run.faults.every((f, i) => f.label === wantFaults[i]),
  `${run.faults.length} of ${wantFaults.length} fault lines are in bus.faults, which the HUD draws` + (run.faults.length ? `: "${run.faults[0].label}" ... "${run.faults.at(-1).label}"` : ''));
ok(run.phases.map((p) => p.phase).join() === '0,1,2,3,4,5', 'lifecycle phases run 0..5 in order: ' + run.phases.map((p) => `${p.phase}@${p.t}s`).join(' '));
const at = (t) => { bus.update(Math.round(t * FPS)); return { ...bus.values }; };
const s0 = at(TL.T_RUN + (TL.T_FAIL - TL.T_RUN) * 0.1).stress, s1 = at(TL.T_FAIL).stress, s2 = at(TL.T_BOOM).stress;
ok(s0 < s1 && s1 < s2 && s2 === 1, `stress climbs to the blast: ${s0.toFixed(2)} early, ${s1.toFixed(2)} at T_FAIL, ${s2.toFixed(2)} at T_BOOM`);
// the loop: a second pass after a reset must be the first pass again
const again = play();
ok(TYPES.every((type) => (again.fired[type] || []).length === (run.fired[type] || []).length) && again.faults.length === run.faults.length && again.mismatches === 0,
  'a second pass after reset() repeats the first: same events, same fault log, same channel values');
console.log(fails.length ? `\n${fails.length} FAILED` : '\nALL PASSED');
process.exit(fails.length ? 1 : 0);
