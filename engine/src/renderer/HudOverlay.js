// 2D canvas laid over the WebGL picture, on a character grid: telemetry, fault log, phase and timeline, margin
// callouts with leader lines for the exploded view, tags that ride on the parts during the inspection pass, and
// the operator's controls (a row of buttons, the name of the part under the cursor, a help panel).
// Everything is plain text in a monospace cell. That cell is k picture cells on a side: 1 at the stock density,
// more when the picture is drawn in smaller characters, so the read-outs stay legible.
import { TL, PHASE_NAMES } from '../core/timeline.js';
import { clamp, sm, hash } from '../core/math.js';

const pad = (v, n) => String(v).padStart(n, '0');
const bar = (v, n) => { const k = Math.round(clamp(v, 0, 1) * n); return '[' + '#'.repeat(k) + '.'.repeat(n - k) + ']'; };

export class HudOverlay {
  constructor(canvas) { this.canvas = canvas; this.ctx = canvas.getContext('2d'); this.slots = []; this.tags = []; this.hit = []; this.k = 1; }

  // grid: the picture's { cols, rows, k }; font: { cwPx, chPx, font, baseline } of one HUD cell (k picture cells)
  resize(grid, font) {
    const k = this.k = grid.k || 1;
    this.grid = { cols: grid.cols / k, rows: grid.rows / k, topRows: 3, botRows: 3 }; this.atlas = font;
    this.canvas.width = this.grid.cols * font.cwPx; this.canvas.height = this.grid.rows * font.chPx;
    this.ch = new Uint8Array(this.grid.cols * this.grid.rows); this.g = new Uint8Array(this.ch.length); this.bands = [];
  }

  // --- cell buffer ---
  put(x, y, s, g) { const { cols, rows } = this.grid; if (y < 0 || y >= rows) return; for (let i = 0; i < s.length; i++) { const xx = x + i, c = s.charCodeAt(i); if (xx < 0 || xx >= cols || c < 32 || c > 126) continue; this.ch[y * cols + xx] = c; this.g[y * cols + xx] = g; } }
  putR(x, y, s, g) { this.put(x - s.length + 1, y, s, g); }
  band(y) { this.bands.push(y); }

  // margin callouts are laid out once per resize, against the nominal exploded-view camera
  layout(machine, rig) {
    const { cols, rows, topRows, botRows } = this.grid, k = this.k, pose = rig.explodedPose(), short = cols < 200, L = [], R = [];
    const list = machine.parts.filter((p) => p.label && !p.follow);
    this.tags = list.filter((p) => p.name !== 'base').map((p) => ({ p, text: p.label.slice(0, 5) + p.sl }));
    const keep = cols >= 100 ? list : list.filter((p) => /DRUM$|MOTOR|BLOWER W|VALVE|BELT|DOOR|SOCK|TOP|FUNNEL|REAR P/.test(p.sl));
    for (const p of keep) {
      const s = rig.project([p.tg[0] + p.c[0], p.tg[1] + p.c[1], p.tg[2] + p.c[2]], pose);
      (s.x / (3 * k) < cols / 2 ? L : R).push({ p, sy: s.y / (6 * k), text: short ? p.sl : p.label });
    }
    this.slots = [];
    const place = (A, left) => {
      A.sort((a, b) => a.sy - b.sy); const top = topRows + 1, bot = rows - botRows - 2, gap = A.length * 2 > bot - top ? 1 : 2; let prev = top - gap;
      for (const s of A) { s.row = Math.max(prev + gap, Math.round(s.sy)); prev = s.row; }
      for (let i = A.length - 1; i >= 0 && prev > bot; i--) A[i].row = Math.min(A[i].row, bot - (A.length - 1 - i) * gap);
      A.forEach((s) => { s.left = left; this.slots.push(s); });
    };
    place(L, true); place(R, false);
    this.slots.sort((a, b) => a.row - b.row).forEach((s, i) => { s.order = i; });
  }

  // picture samples -> HUD cell
  cell(s) { return { x: Math.round(s.x / (3 * this.k)), y: Math.round(s.y / (6 * this.k)) }; }
  anchor(p, rig) { const v = p.group.localToWorld(p.group.position.clone().set(p.c[0], p.c[1], p.c[2])), s = rig.project([v.x, v.y, v.z]); return s.z < 4 ? null : this.cell(s); }

  labels(t, rig) {
    const { cols, rows, topRows } = this.grid;
    if (t > TL.T_TOUR + 0.9 && t < TL.T_RE + 1.2) {            // inspection pass: tags ride with the parts
      const fd = sm(TL.T_TOUR + 0.9, TL.T_TOUR + 1.6, t) * (1 - sm(TL.T_RE + 0.4, TL.T_RE + 1.2, t)), used = [];
      for (const s of this.tags) {
        const a = this.anchor(s.p, rig); if (!a) continue; const tx = a.x + 3, ty = a.y - 2;
        if (a.x < 4 || tx + s.text.length > cols - 2 || ty < topRows + 1 || a.y > rows - 4) continue;
        if (used.some((u) => Math.abs(u[1] - ty) < 3 && tx < u[2] + 5 && tx + s.text.length > u[0] - 5)) continue; used.push([tx, ty, tx + s.text.length]);
        this.put(tx - 1, ty, ' ' + s.text + ' ', Math.floor(235 * fd)); this.put(a.x + 1, a.y - 1, '/', Math.floor(160 * fd)); this.put(a.x, a.y, 'o', Math.floor(255 * fd));
      }
      return;
    }
    if (t < TL.T_LAB - 0.6 || t > TL.T_TOUR + 0.9) return;
    this.callouts(t - (TL.T_LAB - 0.6), 1 - sm(TL.T_TOUR, TL.T_TOUR + 0.9, t), rig);
  }
  // The margin callouts: each label typed out in turn from `age` seconds on, with a leader line to its part where
  // the part is now. only: a Set of part names to keep (a sparse diagram), or nothing for all of them.
  callouts(age, fade, rig, only = null) {
    const { cols, rows } = this.grid; let order = 0;
    for (const s of this.slots) {
      if (only && !only.has(s.p.name)) continue;
      const a = age - (only ? order++ : s.order) * 0.11; if (a <= 0) continue;
      const n = Math.min(s.text.length, Math.floor(a * 60)), g = Math.floor((cols < 100 ? 170 : 215) * fade), lx = s.left ? 1 : cols - 2;
      this.put(s.left ? lx : lx - s.text.length + 1, s.row, s.text.slice(0, n), g);
      if (n < s.text.length || cols < 100) continue;
      const an = this.anchor(s.p, rig); if (!an) continue;
      let x = s.left ? lx + s.text.length + 1 : lx - s.text.length - 1, y = s.row; const dir = s.left ? 1 : -1;
      if ((an.x - x) * dir < 2) continue;
      const dy = an.y - y, diag = Math.min(Math.abs(dy), Math.abs(an.x - x)), hl = Math.abs(an.x - x) - diag, sy = dy > 0 ? 1 : -1, lg = Math.floor(95 * fade);
      const dot = (xx, yy, c) => { if (xx >= 0 && yy >= 0 && xx < cols && yy < rows && !this.ch[yy * cols + xx]) this.put(xx, yy, c, lg); };
      for (let i = 0; i < hl; i++) { if (i % 2 === 0) dot(x, y, '.'); x += dir; }
      for (let i = 0; i < diag; i++) { y += sy; dot(x, y, dir * sy > 0 ? '\\' : '/'); x += dir; }
      while (y !== an.y) { y += sy; dot(x - dir, y, '|'); }
      this.put(an.x, an.y, 'o', Math.floor(255 * fade));
    }
  }

  // --- the operator's controls ---
  // An item is a run of segments, { t: text, id?: clickable, on?: lit, off?: unavailable }, that stays on one row.
  // Items are packed left to right into as many rows as they need.
  pack(items) {
    const { cols } = this.grid, lines = [[]]; let x = 1;
    for (const it of items) {
      const w = it.reduce((n, s) => n + s.t.length, 0);
      if (x > 1 && x + w > cols - 1) { lines.push([]); x = 1; }
      lines[lines.length - 1].push(it); x += w + 2;
    }
    return lines;
  }
  row(items, x, y, over) {
    for (const it of items) {
      for (const s of it) {
        this.put(x, y, s.t, s.off ? 62 : s.id && s.id === over ? 255 : s.on ? 255 : s.id ? 178 : 105);
        if (s.id && !s.off) this.hit.push({ id: s.id, x0: x, x1: x + s.t.length, y });
        x += s.t.length;
      }
      x += 2;
    }
  }
  // the button at a HUD cell, with a cell of slack all round so it can be hit with a finger
  buttonAt(cx, cy) {
    let best = null, bd = 9;
    for (const h of this.hit) {
      const dx = cx < h.x0 ? h.x0 - cx : cx >= h.x1 ? cx - h.x1 + 1 : 0, dy = Math.abs(cy - h.y), d = dx + dy * 1.5;
      if (dx <= 1 && dy <= 1 && d < bd) { bd = d; best = h; }
    }
    return best && { id: best.id, frac: clamp((cx - best.x0 + 0.5) / (best.x1 - best.x0), 0, 1) };
  }
  zone(id) { return this.hit.find((h) => h.id === id) || null; }

  // name tag on a point of the picture: { x, y (HUD cells), text, held }
  tag(s) {
    const { cols, topRows } = this.grid, w = s.text.length, left = s.x + 4 + w > cols - 1, up = s.y - 2 >= topRows + 1;
    const tx = left ? s.x - 3 - w : s.x + 3, ty = up ? s.y - 2 : s.y + 2;
    this.put(tx - 1, ty, ' ' + s.text + ' ', s.held ? 255 : 235);
    this.put(s.x + (left ? -1 : 1), s.y + (up ? -1 : 1), left === up ? '\\' : '/', 160);
    this.put(s.x, s.y, s.held ? '@' : 'o', 255);
  }
  box(lines) {
    const { cols, rows } = this.grid, w = Math.min(cols - 2, Math.max(...lines.map((l) => l.length)) + 4), h = lines.length + 2;
    const x0 = Math.floor((cols - w) / 2), y0 = Math.max(2, Math.floor((rows - h) / 2)), edge = '+' + '-'.repeat(w - 2) + '+';
    this.put(x0, y0, edge, 200); this.put(x0, y0 + h - 1, edge, 200);
    lines.forEach((l, i) => this.put(x0, y0 + 1 + i, '| ' + l.slice(0, w - 4).padEnd(w - 4) + ' |', i === 0 ? 255 : 190));
  }

  // state: { t, paused, bus, rig, physics, screwCount, run?, ui? }
  //   run: 0..1 progress of the life test, when it is not read off the clock
  //   song: with a music video loaded, { dur, marks, scale, audio, behind, act, acts, formed, minimal }: which build-up ->
  //        blast -> reassembly cycle the song is in and how many it has, whether this one is taken apart on purpose
  //        rather than blown up, and whether the script asked for the telemetry lines to be left out
  //   ui:  { play, labels, bar: [items], over: id, tip, status, tag, hint, help: [lines] } when the page is interactive
  //   only: 'labels' leaves out everything but the callouts (no header, act, telemetry, fault log, timeline, keys or
  //        hints), and those are drawn only while `callouts` says so: { age, fade, only } as callouts() takes them
  draw(state) {
    const { t, bus, rig, physics, ui } = state, { cols, rows } = this.grid, v = bus.values, big = cols >= 120, ph = v.phase, G = 200, D = 120;
    this.ch.fill(0); this.g.fill(0); this.bands = []; this.hit = [];
    if (state.only === 'labels' && !(ui && ui.play)) {
      const c = state.callouts; if (c && c.fade > 0) this.callouts(c.age, c.fade, rig, c.only || null);
      if (state.tag) this.tag(state.tag);                       // the name of the part a labelled shot is of
      if (ui && ui.help) this.box(ui.help);                     // asked for by hand; never in an export
      this.paint(); return;
    }
    const pre = physics.chassis.active, s = v.stress, play = !!ui && ui.play;
    // A song can take the machine through several cycles. The copy says which one this is, and does not tell the
    // first one's story again: a rebuilt machine has a history, and one opened up on purpose has not failed.
    const sg = state.song || null, act = sg && sg.acts > 1 ? sg.act : 0, acts = sg ? sg.acts : 1, formed = !!sg && sg.formed, lean = !!sg && sg.minimal;
    // the operator's buttons take the bottom rows; the timeline of the scripted run takes one
    const lines = play ? this.pack(ui.bar) : null, nb = play ? Math.max(2, lines.length) : 1, base = rows - nb;
    // percussion and the last moments before the blast scramble the read-outs
    const pr = (pre ? 0.3 * sm(0.86, 1, s) + 0.3 * v.snare * Math.max(v.other_perc, 0.4) : 0) + (state.glitch || 0), fr = Math.floor(t * 20);
    const glitch = (str) => { if (pr <= 0) return str; let o = ''; for (let i = 0; i < str.length; i++) o += hash(fr * 3.1 + i * 7.7 + str.length) < pr && str[i] !== ' ' ? String.fromCharCode(33 + Math.floor(hash(fr + i * 3.3) * 93)) : str[i]; return o; };
    this.band(0); this.band(1); for (let y = base; y < rows; y++) this.band(y); if (pre && t >= TL.T_RUN) this.band(2);
    this.put(1, 0, big ? 'TUMBLE DRYER / GAS / 7.4 CU.FT / FRONT LOAD' : 'GAS TUMBLE DRYER', G);
    const name = formed && ph === 3 ? 'SCHEDULED DISASSEMBLY' : formed && ph === 2 ? 'SERVICE INSPECTION' : PHASE_NAMES[ph];
    this.putR(cols - 2, 0, (act ? (big ? 'ACT ' : 'A') + act + '/' + acts + '  ' : '') + (big ? 'PHASE ' : '') + (ph + 1) + '/6 ' + name, ph === 2 && !formed && Math.floor(t * 4) % 2 ? 255 : G);
    const run = state.run !== undefined ? state.run : clamp((t - TL.T_RUN) / (TL.T_BOOM - TL.T_RUN), 0, 1), cyc = Math.floor(14212 * Math.pow(run, 3.2)), rpm = Math.abs(physics.drumRpm());
    if (pre) {
      if (!lean) {
      const g = 0.2 * clamp(v.bass * 2.5, 0, 1) + 8.4 * s * s * s + 2 * v.kick, tmp = 21 + 37 * sm(1, 5, t) + 140 * s * s;
      if (t < TL.T_RUN && act <= 1) {
        const steps = ['ROM', 'DRUM MOTOR', 'GAS VALVE', 'IGNITER', 'THERMISTOR', 'DOOR SWITCH'], k = Math.min(steps.length, Math.floor((t / TL.T_RUN) * (steps.length + 1)));
        this.put(1, 1, ('SELF TEST ' + steps.slice(0, k).map((x) => x + ' OK').join('  ')).slice(0, cols - 3), D);
      } else {
        this.put(1, 1, glitch((act > 1 ? 'REBUILD ' + (act - 1) + '   ' : '') + 'CYCLE ' + pad(cyc, 5) + '   YEARS ' + (cyc / 1250).toFixed(1).padStart(4) + '   DRUM ' + rpm.toFixed(0).padStart(3) + ' RPM'), G);
        this.put(1, 2, glitch('EXH ' + tmp.toFixed(0).padStart(3) + ' C   VIB ' + g.toFixed(1) + ' G ' + (big ? bar(g / 8.6, 12) + '   BELT WEAR ' + bar(Math.pow(s, 0.7), 12) : '')), D + 30);
      }
      }
      const nmax = cols >= 100 ? 7 : 3;
      bus.faults.slice(-nmax).forEach((f, i, a) => { const fresh = t - f.t < 0.6 && Math.floor(t * 10) % 2; this.putR(cols - 2, 2 + i, ' ' + f.label, fresh ? 255 : i === a.length - 1 ? 210 : 110); });
    } else if (lean) { /* the script asked for the picture without the telemetry */ }
    else if (t < TL.T_LAB) { if (formed) this.put(1, 1, 'SERVICE MODE   PANELS RELEASED   DRUM ' + rpm.toFixed(0).padStart(3) + ' RPM', G); else this.put(1, 1, 'CYCLE ' + pad(cyc, 5) + '   DRUM ' + rpm.toFixed(0).padStart(3) + ' RPM   CONTAINMENT LOST' + (act > 1 ? ' (' + act + ')' : ''), Math.floor(t * 6) % 2 ? 255 : G); }
    else if (t < TL.T_RE) {
      this.put(1, 1, (big ? 'FIG.1  ' : '') + 'CABINET, DRUM, DRIVE AND BURNER ASSEMBLIES', D + 30);
      const a = t - TL.T_LAB - 2.2;
      if (a > 0 && big) {
        const s1 = formed ? 'SERVICE INSPECTION   NO FAULT FOUND / REASSEMBLE AND RETURN TO TEST' : act > 1 ? 'CAUSE OF FAILURE   SEE ACT 1 / REBUILT ' + (act - 1) + (act > 2 ? ' TIMES' : ' TIME') + ' / LESSONS LEARNED: 0' : 'CAUSE OF FAILURE   14,212 CYCLES / 11.4 YEARS / LINT SERVICE: NEVER';
        const s2 = 'ASSEMBLIES 26   FASTENERS ' + state.screwCount + '   SERVICEABLE ' + (formed ? 26 : 0);
        this.band(base - 2); this.band(base - 1); this.put(1, base - 2, s1.slice(0, Math.floor(a * 45)), D + 20); this.put(1, base - 1, s2.slice(0, Math.max(0, Math.floor((a - 1.6) * 45))), D + 20);
      }
    } else { const d = t > TL.T_RE + 3.9; this.put(1, 1, d ? 'REASSEMBLED.  RETURNED TO SERVICE.  ' + (act ? 'REBUILD ' + act : 'CYCLE 00000') : 'REASSEMBLING...  TORQUE ' + state.screwCount + ' FASTENERS', d && Math.floor(t * 4) % 2 ? 255 : G); }
    if (play) {
      // buttons, and under them a line of mouse hints and live counts when there is a row to spare
      lines.forEach((ln, i) => this.row(ln, 1, base + i, ui.over));
      if (lines.length < nb) { this.put(1, rows - 1, ui.tip.slice(0, Math.max(0, cols - ui.status.length - 6)), 84); this.putR(cols - 2, rows - 1, ui.status, 150); }
    } else {
      // timeline, with the keys beside it
      const keys = ui ? ui.bar : null, kw = keys ? keys.reduce((n, it) => n + it.reduce((m, sg) => m + sg.t.length, 0) + 2, 0) : 0;
      // with a song loaded the bar is the song, ticked where the machine blows and where it is whole again
      const song = state.song, end = song ? song.dur : TL.T_END, clock = (x) => Math.floor(x / 60) + ':' + pad(Math.floor(x % 60), 2);
      const side = state.clean ? (song ? clock(t) + ' / ' + clock(end) : '') : (state.paused ? 'PAUSED  ' : '') + (song ? clock(t) + ' / ' + clock(end) + (song.scale !== 1 ? '  TIME x' + song.scale.toFixed(2) : '') + (song.behind > 30 ? '  SYNCING' : '') + '  SPACE ' + (song.audio ? 'PLAY' : 'PAUSE') + '  </> SCRUB' : 'SPACE PAUSE  </> SCRUB');
      const room = big ? side.length + kw + (state.paused ? 4 : 12) : 4;
      const n = cols - room, pos = Math.floor((t / end) * n), marks = (song ? song.marks : [TL.T_RUN, TL.T_FAIL, TL.T_BOOM, TL.T_LAB, TL.T_TOUR, TL.T_RE]).map((x) => Math.floor((x / end) * n));
      let tl = ''; for (let i = 0; i < n; i++) tl += i === pos ? '>' : marks.includes(i) ? '|' : i < pos ? '=' : '.';
      this.put(1, rows - 1, '[' + tl + ']', D);
      if (big) { this.putR(cols - 2 - kw, rows - 1, side, 90); if (keys) this.row(keys, cols - kw, rows - 1, ui.over); }
    }
    if (!ui || ui.labels) this.labels(t, rig);
    if (ui) {
      if (ui.hint) { const h = ui.hint.slice(0, cols - 4); this.put(Math.floor((cols - h.length) / 2) - 1, 4, ' ' + h + ' ', 235); }
      if (ui.tag) this.tag(ui.tag);
      if (ui.help) this.box(ui.help);
    }
    this.paint();
  }

  paint() {
    const { cols, rows } = this.grid, { cwPx, chPx, font, baseline } = this.atlas, c = this.ctx;
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    c.fillStyle = '#000'; for (const y of this.bands) c.fillRect(0, y * chPx, this.canvas.width, chPx);
    // text sits on its own black cell so the picture never shows through a letter
    for (let i = 0; i < this.ch.length; i++) if (this.ch[i]) c.fillRect((i % cols) * cwPx, Math.floor(i / cols) * chPx, cwPx, chPx);
    c.font = font; c.textBaseline = 'alphabetic';
    let last = -1;
    for (let i = 0; i < this.ch.length; i++) {
      const ch = this.ch[i]; if (!ch || ch === 32) continue;
      const g = this.g[i]; if (g !== last) { c.fillStyle = `rgb(${g},${g},${g})`; last = g; }
      const s = String.fromCharCode(ch); c.fillText(s, (i % cols) * cwPx + (cwPx - c.measureText(s).width) / 2, Math.floor(i / cols) * chPx + baseline);
    }
  }
}
