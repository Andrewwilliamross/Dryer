// A timestamped cut sheet of a show, for reviewing it second by second: the acts, the lifecycle events, where
// gravity and the time scale change, where the character grid goes coarse, and when the callout labels are up.
//
//   node scripts/cut_sheet.mjs --audio-data audio_data.json --script public/demo/mv_script.json [--out cut_sheet.md]
//
// Everything is read from the compiled director, so it is what will be drawn, not what the script meant.
//
// Then the shots, one by one, measured on the page at 1280x720 and again at 720x1280: what the machine is doing, how the
// camera is moving (heading, pitch, distance and lens at the start and the end of the shot), how much of the picture
// the subject spans and how far it stays from the nearest edge, the time scale and its cadence, gravity, and the
// character density. Each shot is measured at its start, twice on the way and at its end.
import fs from 'node:fs';
import path from 'node:path';
import { serveDist, launch, openPage, args, ROOT } from './lib.mjs';
import { auditShow, SIZES } from './checks_v3.mjs';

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
  return { densAt: Array.from({ length: Math.ceil(N / 3) }, (_, i) => dir.dens[i * 3]), baseAt: Array.from({ length: Math.ceil(N / 3) }, (_, i) => dir.tsBase[i * 3]), steps: sum.steps, floor: sum.floor, rate: sum.densityRate, shocks: dir.events.filter((e) => e.type === 'shock').map((e) => ({ t: e.t, power: e.power })), title: sum.title, duration: sum.duration, bpm: sum.bpm, markers: dir.markers, sections: dir.sections, cycles: sum.cycles, rules: sum.rules.length, pulses: sum.pulses, counts: sum.events,
    events: dir.events.filter((e) => ['blast', 'shock', 'form', 'drop', 'reassemble', 'rearm', 'latch', 'sock'].includes(e.type)).map((e) => ({ t: e.t, type: e.type, free: !!e.free, delay: e.springDelay || 0, rule: e.rule !== undefined, power: e.power, contain: e.contain ? e.contain.radius ?? e.contain : 0 })),
    gravity: steps(dir.grav, 1e-4), ts: holds(dir.ts, 0.004, 0.2), tsAt: Array.from({ length: Math.ceil(N / 6) }, (_, i) => dir.ts[i * 6]), slow: below(dir.ts, 0.5), fast: below(dir.ts.map((x) => -x), -1.3).map((s) => ({ ...s, v: -s.v })), coarse: below(dir.dens, 0.6), dens: [dir.minDensity, dir.maxDensity],
    labels: dir.labelWindows.map((w) => ({ a: w.a, b: w.b, parts: w.only ? [...w.only] : null })), hud: dir.hudOnly ? 'labels_only' : 'full', cues: dir.cues.map((c) => ({ a: c.start, b: c.end, to: typeof c.to === 'string' ? c.to : c.to.preset || 'pose' })), cuts: dir.cuts.length, kicks: dir.kicks.length, warnings: sum.warnings };
}, src);
const audits = {};
for (const [w, h] of SIZES) { const pg = w === 1280 ? page : (await openPage(browser, server.url, w, h, 1)).page; audits[w + 'x' + h] = await auditShow(pg, src, { perShot: 3 }); }
await browser.close(); server.close();

const ts = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`, span = (s) => `${ts(s.a)} - ${ts(s.b)}`, L = [];
const merge = (list, gap) => list.reduce((o, s) => { const l = o[o.length - 1]; if (l && s.a - l.b < gap) { l.b = s.b; l.v = Math.min(l.v, s.v); l.n++; } else o.push({ ...s, n: 1 }); return o; }, []);
L.push(`# Cut sheet: ${d.title || 'untitled'}`, '', `${d.duration.toFixed(2)} s at ${d.bpm} BPM. HUD: ${d.hud}. ${d.rules} rules, ${d.cues.length} camera cues, ${d.cuts} rule cuts, ${d.kicks} camera kicks. Character density ${d.dens[0].toFixed(2)} to ${d.dens[1].toFixed(2)}.`, '');
L.push('## Acts', '', '| time | section | markers that fall in it |', '| --- | --- | --- |');
for (const s of d.sections) L.push(`| ${ts(s.start)} - ${ts(s.end)} | ${s.label} | ${Object.entries(d.markers).filter(([, t]) => t >= s.start - 1e-6 && t < s.end - 1e-6).sort((x, y) => x[1] - y[1]).map(([k, t]) => `${k} ${ts(t)}`).join(', ')} |`);
L.push('', '## Blasts and the machine\'s state', '', '| time | event | |', '| --- | --- | --- |');
const what = { blast: 'BLAST', shock: 'shock (a further explosion)', form: 'form (exploded view)', drop: 'drop (onto the floor)', reassemble: 'reassemble', rearm: 'REARM (whole again)', latch: 'door latch breaks', sock: 'sock ejected' };
for (const e of d.events) L.push(`| ${ts(e.t)} | ${what[e.type]} | ${e.type === 'blast' ? (e.free ? 'ballistic: no spring until form / reassemble' : e.delay ? `spring after ${e.delay} s of flight` : 'into the exploded view') + (e.contain ? `; held inside ${e.contain} units` : '') : e.type === 'shock' ? `power ${e.power.toFixed(2)}` : ''}${e.rule ? ' (on a hit of the chart)' : ''} |`);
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
// --- the shots
const A = audits['1280x720'], B = audits['720x1280'], pc = (x) => (x * 100).toFixed(0), n2 = (x) => (+x).toFixed(2), arrow = (a, b, f = n2, eps = 0.015) => (Math.abs(a - b) > eps ? `${f(a)} -> ${f(b)}` : f(a));
const state = (rows) => { const r = rows[Math.floor(rows.length / 2)], shocked = rows.some((x, i) => i && x.shocks > rows[0].shocks) || (r.contain && r.shocks > 0 && rows[0].shocks !== undefined && r.state === 'explode' && r.springs < 0.5 && d.shocks.some((s) => s.t >= rows[0].t - 4 && s.t <= rows[rows.length - 1].t + 0.5));
  return r.state === 'idle' ? 'assembled' : r.state === 'reassemble' ? 'reassemble' : r.springs >= 0.5 ? 'expanded' : shocked ? 'chained_blast' : 'ballistic'; };
// the lowest and the highest a per-frame value gets inside a shot, when that is beyond both of its ends
const range = (arr, t0, t1, a, b, pre) => { const sl = arr.slice(Math.floor(t0 * 20), Math.max(Math.floor(t0 * 20) + 1, Math.ceil(t1 * 20))), lo = Math.min(...sl), hi = Math.max(...sl), out = []; if (lo < Math.min(a, b) - 0.03) out.push('low ' + pre + n2(lo)); if (hi > Math.max(a, b) + 0.03) out.push('high ' + pre + n2(hi)); return out.length ? ` (${out.join(', ')})` : ''; };
const cadence = (t0, t1) => { const w = d.steps.find((s) => s.a < t1 - 0.05 && s.b > t0 + 0.05); return w ? ` stepped on ${w.on}` : ''; };
L.push('', '## Shots', '', `Framing is measured on the drawn frame: the share of the picture's width and height the subject spans, and its clearance, the nearest it comes to any edge as a share of the picture (a negative clearance would be clipping). The subject is the whole dryer, every part of it but the screws and the laundry, unless the shot is of a part. A shot marked transit is travelling between two parts and is of neither.`, '',
  '| # | time | dur | state | camera | yaw | pitch | D | fov | 16:9 span w x h, clearance | 9:16 span w x h, clearance | time scale | gravity | density |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
const worst = { '1280x720': { clip: -9, t: 0 }, '720x1280': { clip: -9, t: 0 } }, counts = {};
A.shots.forEach((sh, i) => {
  const ra = A.rows.filter((r) => r.shot === i && !/^(blast|shock)/.test(r.why)), rb = B.rows.filter((r) => r.shot === i && !/^(blast|shock)/.test(r.why)); if (!ra.length) return;
  const end = i + 1 < A.shots.length ? A.shots[i + 1].start : d.duration, f = ra[0], l = ra[ra.length - 1], st = state(ra); counts[st] = (counts[st] || 0) + (end - sh.start);
  const fr = (rows, key) => { const judged = rows.filter((r) => r.kind !== 'transit'); if (!judged.length) return 'transit'; const c = Math.max(...judged.map((r) => r.clip)), m = judged[Math.floor(judged.length / 2)];
    if (c > worst[key].clip) worst[key] = { clip: c, t: judged.find((r) => r.clip === c).t, shot: i + 1 }; return `${pc(m.cover[0])} x ${pc(m.cover[1])}%, ${(-c * 100).toFixed(1)}%${m.kind === 'detail' ? ' (' + m.subject + ')' : ''}`; };
  const mode = sh.mode.startsWith('trackPart') ? sh.mode : sh.frames === 'debris' && sh.mode === 'fixed' ? 'fixed' : sh.mode;
  L.push(`| ${i + 1} | ${ts(sh.start)} | ${(end - sh.start).toFixed(2)} | ${st} | ${mode}${sh.frames ? ` [${sh.frames.replace(/"/g, '')}]` : ''}${sh.note ? '<br>' + sh.note : ''} | ${arrow(f.yaw, l.yaw)} | ${arrow(f.pitch, l.pitch)} | ${arrow(f.D, l.D, (x) => x.toFixed(0), 2)} | ${arrow(f.fov, l.fov)} | ${fr(ra, '1280x720')} | ${fr(rb, '720x1280')} | x${arrow(f.base, l.base)}${range(d.baseAt, sh.start, end, f.base, l.base, 'x')}${cadence(sh.start, end)} | ${arrow(f.gravity, l.gravity)} | ${arrow(f.density, l.density)}${range(d.densAt, sh.start, end, f.density, l.density, '')} |`);
});
const judged = (r) => r.rows.filter((x) => x.kind !== 'transit' && !x.crop);
L.push('', '## Framing audit', '', '| picture | frames measured | of the whole dryer | of a detail | in transit | clipped | least clearance |', '| --- | --- | --- | --- | --- | --- | --- |');
for (const [k, r] of Object.entries(audits)) { const j = judged(r), bad = j.filter((x) => x.clip > 0.003), w = j.reduce((m, x) => (x.clip > m.clip ? x : m), j[0]);
  L.push(`| ${k.replace('x', ' x ')} | ${r.rows.length} | ${j.filter((x) => x.kind === 'whole').length} | ${j.filter((x) => x.kind === 'detail').length} | ${r.rows.length - j.length} | ${bad.length}${bad.length ? ' (' + bad.slice(0, 5).map((x) => ts(x.t)).join(', ') + ')' : ''} | ${(-w.clip * 100).toFixed(1)}% at ${ts(w.t)} (${w.subject}) |`); }
L.push('', 'Measured at the start, twice on the way and at the end of every shot, and 0.1, 0.4, 1 and 2 s after every blast and shock.');
L.push('', `Time by state: ${Object.entries(counts).map(([k, v]) => `${k} ${v.toFixed(0)} s`).join(', ')}. Floor: grid ${d.floor.grid ? 'on' : 'off'}, scorch ${d.floor.scorch ? 'on' : 'off'}, shock ring ${d.floor.ring ? 'on' : 'off'}. The character density never changes faster than ${d.rate.toFixed(2)} octaves a second.`);
if (d.steps.length) L.push('', '## Beat-stepped stretches', '', ...d.steps.map((s) => `- ${ts(s.a)} - ${ts(s.b)}: the simulation moves on ${s.steps} frames, one per ${s.on} note of the grid, and stands still between them`.replace('per 8th note', 'eighth note').replace('per 16th note', 'sixteenth note')));
if (d.warnings.length) L.push('', '## Warnings', '', ...d.warnings.map((w) => '- ' + w));
const text = L.join('\n') + '\n';
if (a.out) { fs.writeFileSync(file(a.out), text); console.log('wrote ' + file(a.out)); } else process.stdout.write(text);
