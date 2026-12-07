// Loads a track written by `--engine-track` into the built engine page in headless Chromium and checks
// that the physics, the effects, the HUD and the timeline respond to it: the drum turns with the bass,
// screws let go as stress climbs, fault lines appear, the latch, blast and reassembly happen on the song's
// phases, and a second pass after a reset behaves like the first.
//
//   cd ../engine && npm install && npm run build
//   NODE_PATH=<folder containing node_modules/playwright> node tools/check_engine_page.mjs ../engine engine_track.json
//
// Playwright is resolved the way the engine's own scripts resolve it (it is not a dependency of the repo).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const engine = path.resolve(process.argv[2]);
const { serveDist, launch, openPage } = await import(pathToFileURL(path.join(engine, 'scripts/lib.mjs')).href);
const track = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const fails = []; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails.push(m); };
const server = await serveDist(), browser = await launch();
const { page, errors } = await openPage(browser, server.url, 1280, 720, 1);
const D = (fn, arg) => page.evaluate(fn, arg);
const t0 = Date.now();
await D((t) => { const d = window.__dryer; d.bus.loadTrack(t); d.stepFrame(0); }, track);
const TL = await D(() => window.__dryer.TL);
ok(Math.abs(TL.T_END - track.phases.T_END) < 1e-9 && TL.T_BOOM === track.phases.T_BOOM, `the page's timeline is the song's: T_BOOM ${TL.T_BOOM} s, T_END ${TL.T_END} s`);
const at = (t) => D((t) => window.__dryer.seek(t), t);
const early = TL.T_RUN + Math.min(10, 0.3 * (TL.T_FAIL - TL.T_RUN));

// --- first pass
const s0 = await at(Math.min(2, TL.T_RUN / 2));
ok(Math.abs(s0.drumRpm) > 2, `the drum is already creeping during the self test, so it cannot fall asleep: ${s0.drumRpm.toFixed(1)} rpm at t=${s0.t.toFixed(1)}`);
const s1 = await at(early);
const last = track.frames[s1.frame - 1];                 // seek(t) has stepped frames 0 .. frame-1
ok(s1.chassisActive && s1.jointsAlive >= 30 && Math.abs(s1.drumRpm - last.bass * 10.8 * 60 / (2 * Math.PI)) < 15,
  `running: machine intact (${s1.jointsAlive} joints), drum at ${s1.drumRpm.toFixed(0)} rpm for a bass channel of ${last.bass} (${(last.bass * 103.1).toFixed(0)} rpm asked)`);
ok(Object.keys(last).every((k) => Math.abs(s1.signals[k] - last[k]) < 1e-6), `the bus holds the track's frame ${s1.frame - 1}: ` + Object.keys(last).map((k) => `${k} ${last[k]}`).join(', '));
const s2 = await at(TL.T_FAIL);
const s3 = await at(TL.T_LATCH + Math.min(1.2, 0.8 * (TL.T_BOOM - TL.T_LATCH)));
ok(s3.doorAngle > 0.15, `the latch event broke the door latch at T_LATCH: door at ${s3.doorAngle.toFixed(2)} rad ${(s3.t - TL.T_LATCH).toFixed(1)} s later`);
const s4 = await at(TL.T_BOOM - 0.05);
ok(s1.screwsPopped <= 4 && s4.screwsPopped > s2.screwsPopped && s4.screwsPopped >= 12, `screws let go as stress climbs: ${s1.screwsPopped} early, ${s2.screwsPopped} at T_FAIL, ${s4.screwsPopped} just before the blast`);
const wantSparks = track.events.some((e) => e.type === 'spark');
ok(!wantSparks || s4.sparkCount > 0, `sparks before the blast: ${s4.sparkCount}`);
// the fault log: the lines the track asked for, drawn by the HUD
const faults = track.events.filter((e) => e.type === 'fault' && e.t < TL.T_BOOM - 0.05).sort((a, b) => a.t - b.t).map((e) => e.label);
const logged = await D(() => window.__dryer.bus.faults.map((f) => f.label));
const hud = (await D(() => window.__dryer.text())).join('\n');
const shown = faults.slice(-7).filter((label) => hud.includes(label));
ok(logged.length === faults.length && logged.every((l, i) => l === faults[i]), `the fault log holds the track's ${faults.length} fault lines so far (${logged.length} logged)`);
ok(faults.length === 0 || shown.length >= Math.min(3, faults.length), `the HUD draws them: ${shown.length} of the last ${Math.min(7, faults.length)} on screen, e.g. "${shown.at(-1)}"`);
const s5 = await at(TL.T_BOOM + 0.1);
ok(s4.chassisActive && s5.blastMode === 'explode' && s5.jointsAlive === 1, `the blast event released the machine on T_BOOM: ${s4.jointsAlive} joints -> ${s5.jointsAlive}, mode ${s5.blastMode}`);
const s6 = await at(TL.T_TOUR);
const roomToSettle = TL.T_TOUR - TL.T_BOOM >= 10;
ok(!roomToSettle || s6.settled > 0.9, `parts settle into the exploded view by T_TOUR: ${(s6.settled * 100).toFixed(0)}% in place` + (roomToSettle ? '' : ' (a short track leaves less than the 11 s this takes)'));
const s7 = await at(TL.T_END - 0.05);
const roomToReturn = TL.T_END - TL.T_RE >= 5.5;
ok(s7.blastMode === 'reassemble' && (!roomToReturn || s7.targetError < 0.5), `the reassemble event brings every part home before the loop: worst error ${s7.targetError.toFixed(3)} units`);
ok(s7.phase === 5 && s3.phase === 2 && s5.phase === 3 && s6.phase === 4 && s1.phase === 1, 'HUD phases follow the song: 1 running, 2 failure cascade, 3 disassembly, 4 inspection, 5 reassembly');

// --- second pass: seeking back resets the simulation, exactly as the loop at T_END does
const r1 = await at(early), r2 = await at(TL.T_FAIL), r4 = await at(TL.T_BOOM - 0.05);
ok(r1.screwsPopped === s1.screwsPopped && r2.screwsPopped === s2.screwsPopped && r4.screwsPopped === s4.screwsPopped,
  `after a reset the screws hold as they did the first time: ${r1.screwsPopped} early, ${r2.screwsPopped} at T_FAIL, ${r4.screwsPopped} before the blast (first pass ${s1.screwsPopped}, ${s2.screwsPopped}, ${s4.screwsPopped})`);
ok(r1.digest === s1.digest && r2.digest === s2.digest && r4.digest === s4.digest, 'and every body is where it was on the first pass (same pose digest at three moments)');
const relogged = await D(() => window.__dryer.bus.faults.length);
ok(relogged === faults.length, `the fault log was cleared and refilled, not doubled: ${relogged} lines`);
// --- playing through T_END wraps into a new pass
const endFrame = Math.round(TL.T_END * 60);
await at(TL.T_END - 0.05);
const w = await D((f) => window.__dryer.stepFrame(f), endFrame + Math.round(early * 60));
ok(w.frame === Math.round(early * 60) && w.screwsPopped === s1.screwsPopped && w.chassisActive, `stepping past T_END loops into an intact machine: frame ${w.frame}, ${w.jointsAlive} joints, ${w.screwsPopped} screws popped`);

ok(errors.length === 0, 'no page errors: ' + JSON.stringify(errors.slice(0, 2)));
console.log(`(${((Date.now() - t0) / 1000).toFixed(0)} s to play ${TL.T_END.toFixed(0)} s of simulation three times in headless Chromium)`);
await browser.close(); server.close();
console.log(fails.length ? `\n${fails.length} FAILED` : '\nALL PASSED');
process.exit(fails.length ? 1 : 0);
