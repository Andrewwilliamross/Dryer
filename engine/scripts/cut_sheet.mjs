// A timestamped cut sheet of a show, for reviewing it second by second: the acts, the lifecycle events, where
// gravity and the time scale change, where the character grid goes coarse, and when the callout labels are up.
//
//   node scripts/cut_sheet.mjs --audio-data audio_data.json --script public/demo/mv_script.json [--out cut_sheet.md]
//
// Everything is read from the compiled director, so it is what will be drawn, not what the script meant.
import fs from 'node:fs';
import path from 'node:path';
import { serveDist, launch, openPage, args, ROOT } from './lib.mjs';

const a = args({ script: 'public/demo/mv_script.json' });
const file = (p) => path.resolve(ROOT, String(p)), json = (p) => JSON.parse(fs.readFileSync(file(p), 'utf8'));
const src = { audioData: a.audioData ? json(a.audioData) : undefined, script: json(a.script) };
const server = await serveDist(), browser = await launch(), { page } = await openPage(browser, server.url, 1280, 720, 1);
const d = await page.evaluate((src) => {
  const D = window.__dryer; D.setMode('show'); const sum = D.loadShow(src), dir = D.director, N = dir.frames, T = (i) => i / 60;
  // stretches over which a per-frame value holds still (within eps), at least `min` seconds long
  const holds = (arr, eps, min) => { const out = []; let i0 = 0; for (let i = 1; i <= N; i++) if (i === N || Math.abs(arr[i] - arr[i0]) > eps) { if (T(i - i0) >= min) out.push({ a: T(i0), b: T(i), v: arr[i0] }); i0 = i; } return out; };
  const steps = (arr, eps) => { const out = [{ t: 0, v: arr[0] }]; for (let i = 1; i < N; i++) if (Math.abs(arr[i] - arr[i - 1]) > eps) { const l = out[out.length - 1]; if (T(i) - l.t < 0.05) l.v = arr[i]; else out.push({ t: T(i), v: arr[i] }); } return out; };
  // stretches under a level, with the lowest value reached
  const below = (arr, lvl) => { const out = []; let i0 = -1, lo = 9; for (let i = 0; i <= N; i++) { const u = i < N && arr[i] < lvl; if (u) { if (i0 < 0) { i0 = i; lo = 9; } lo = Math.min(lo, arr[i]); } else if (i0 >= 0) { out.push({ a: T(i0), b: T(i), v: lo }); i0 = -1; } } return out; };
  return { title: sum.title, duration: sum.duration, bpm: sum.bpm, markers: dir.markers, sections: dir.sections, cycles: sum.cycles, rules: sum.rules.length, pulses: sum.pulses, counts: sum.events,
    events: dir.events.filter((e) => ['blast', 'form', 'drop', 'reassemble', 'rearm', 'latch', 'sock'].includes(e.type)).map((e) => ({ t: e.t, type: e.type, free: !!e.free, delay: e.springDelay || 0, rule: e.rule !== undefined })),
    gravity: steps(dir.grav, 1e-4), ts: holds(dir.ts, 0.004, 0.2), tsAt: Array.from({ length: Math.ceil(N / 6) }, (_, i) => dir.ts[i * 6]), slow: below(dir.ts, 0.5), fast: below(dir.ts.map((x) => -x), -1.3).map((s) => ({ ...s, v: -s.v })), coarse: below(dir.dens, 0.6), dens: [dir.minDensity, dir.maxDensity],
    labels: dir.labelWindows.map((w) => ({ a: w.a, b: w.b, parts: w.only ? [...w.only] : null })), hud: dir.hudOnly ? 'labels_only' : 'full', cues: dir.cues.map((c) => ({ a: c.start, b: c.end, to: typeof c.to === 'string' ? c.to : c.to.preset || 'pose' })), cuts: dir.cuts.length, kicks: dir.kicks.length, warnings: sum.warnings };
}, src);
await browser.close(); server.close();

const ts = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`, span = (s) => `${ts(s.a)} - ${ts(s.b)}`, L = [];
const merge = (list, gap) => list.reduce((o, s) => { const l = o[o.length - 1]; if (l && s.a - l.b < gap) { l.b = s.b; l.v = Math.min(l.v, s.v); l.n++; } else o.push({ ...s, n: 1 }); return o; }, []);
L.push(`# Cut sheet: ${d.title || 'untitled'}`, '', `${d.duration.toFixed(2)} s at ${d.bpm} BPM. HUD: ${d.hud}. ${d.rules} rules, ${d.cues.length} camera cues, ${d.cuts} rule cuts, ${d.kicks} camera kicks. Character density ${d.dens[0].toFixed(2)} to ${d.dens[1].toFixed(2)}.`, '');
L.push('## Acts', '', '| time | section | markers that fall in it |', '| --- | --- | --- |');
for (const s of d.sections) L.push(`| ${ts(s.start)} - ${ts(s.end)} | ${s.label} | ${Object.entries(d.markers).filter(([, t]) => t >= s.start - 1e-6 && t < s.end - 1e-6).sort((x, y) => x[1] - y[1]).map(([k, t]) => `${k} ${ts(t)}`).join(', ')} |`);
L.push('', '## Blasts and the machine\'s state', '', '| time | event | |', '| --- | --- | --- |');
const what = { blast: 'BLAST', form: 'form (exploded view)', drop: 'drop (onto the floor)', reassemble: 'reassemble', rearm: 'REARM (whole again)', latch: 'door latch breaks', sock: 'sock ejected' };
for (const e of d.events) L.push(`| ${ts(e.t)} | ${what[e.type]} | ${e.type === 'blast' ? (e.free ? 'ballistic: no spring until form / reassemble' : e.delay ? `spring after ${e.delay} s of flight` : 'into the exploded view') : ''}${e.rule ? ' (from a rule)' : ''} |`);
L.push('', '## Gravity', '', '| from | gravity |', '| --- | --- |');
for (const g of d.gravity) L.push(`| ${ts(g.t)} | ${g.v.toFixed(2)}${g.v === 0 ? ' (weightless)' : g.v > 1.2 ? ' (slam)' : g.v < 0.9 ? ' (light)' : ''} |`);
L.push('', '## Time scale', '', '| time | scale | |', '| --- | --- | --- |');
// plateaus, and the ramps between them
const kind = (v) => (v < 0.01 ? 'freeze' : v < 0.5 ? 'slow motion' : v > 1.02 ? 'speed-up' : v < 0.98 ? 'slowed' : 'normal');
// (a slow ramp passes through many short near-plateaus: only a real hold counts, a brief one only when it is slow motion)
const held = d.ts.filter((s) => s.b - s.a >= (s.v < 0.5 ? 0.2 : 1.0));
held.forEach((s, i) => {
  const prev = held[i - 1];
  if (prev && s.a - prev.b > 0.12 && Math.abs(s.v - prev.v) > 0.05) L.push(`| ${ts(prev.b)} - ${ts(s.a)} | x${prev.v.toFixed(2)} -> x${s.v.toFixed(2)} | ramp |`);
  if (Math.abs(s.v - 1) > 0.02 || (prev && Math.abs(prev.v - 1) > 0.02)) L.push(`| ${span(s)} | x${s.v.toFixed(2)} | ${kind(s.v)} |`);
});
L.push('', 'Stretches under x0.5 (ramps and rule dips included): ' + merge(d.slow, 0.3).map((s) => `${span(s)} (down to x${s.v.toFixed(2)})`).join('; ') + '.');
L.push('', 'Stretches over x1.3: ' + merge(d.fast.map((s) => ({ ...s, v: -s.v })), 0.3).map((s) => `${span(s)} (up to x${(-s.v).toFixed(2)})`).join('; ') + '.');
L.push('', '## Character grid going coarse (density under 0.6)', '', '| time | lowest | dips |', '| --- | --- | --- |');
for (const s of merge(d.coarse, 1.0)) L.push(`| ${span(s)} | ${s.v.toFixed(2)} | ${s.n} |`);
L.push('', '## Diagram label windows', '');
if (d.labels.length) for (const w of d.labels) L.push(`- ${span(w)}: ${w.parts ? w.parts.join(', ') : 'every callout'}`); else L.push('- none');
L.push('', '## Camera cues', '', '| time | to |', '| --- | --- |');
for (const c of d.cues) L.push(`| ${c.b > c.a ? span(c) : ts(c.a) + ' (cut)'} | ${c.to} |`);
if (d.warnings.length) L.push('', '## Warnings', '', ...d.warnings.map((w) => '- ' + w));
const text = L.join('\n') + '\n';
if (a.out) { fs.writeFileSync(file(a.out), text); console.log('wrote ' + file(a.out)); } else process.stdout.write(text);
