#!/usr/bin/env python3
"""Writes engine/public/demo/mv_script.json, the fifth cut of the VOGUE video.

    python3 scripts/gen_final_cut_v5.py            (from the engine folder)

The script is easier to tune here than in the JSON: every moment hangs on a marker (in bars of the 129 BPM grid; one
bar is 1.86 s and bar 9 is the first drop), the camera is a list of shots, and the rules are written once per kind of
scene and stamped over every stretch of that kind.
"""
import json, os

M = {  # --- markers
    "verse1": "bar:5", "ready1": "bar:8", "drop1": "bar:9", "re1": "bar:13", "arm1": "bar:14.25",
    "blast2": "bar:15", "voice2": "bar:16", "form2": "bar:18.5", "parts2": "bar:19.5", "re2": "bar:22", "arm2": "bar:24",
    "blast3": "bar:26", "slam3": "bar:27", "re3": "bar:28", "arm3": "bar:30",
    "drop2": "bar:33", "ready4": "bar:34.5", "chain1": "bar:35", "chain1_orbit": "bar:37", "slam4": "bar:39", "lift4": "bar:40", "re4": "bar:42", "arm4": "bar:44",
    "break2": "bar:48", "verse2": "bar:51", "drop3": "bar:55", "verse3": "bar:62", "blast5": "bar:63", "re5": "bar:65", "arm5": "bar:67", "latch": "bar:67.5", "ready6": "bar:69.5",
    "climax": "T_BOOM", "climax_orbit": "climax + 2bar", "keys6": "climax + 2.25bar", "step6": "climax + 4bar", "warp": "climax + 6bar", "form6": "climax + 14bar",
    "labels": "climax + 15bar", "fall": "bar:91", "re6": "bar:92.5", "arm6": "bar:94", "barrage": "bar:95", "re7": "bar:97", "arm7": "end - 0.35", "dim": "end - 0.5"}

HOLD = lambda r, y=30, drag=1.5: {"radius": r, "centre": [0, y, 0], "drag": drag}
events = [
    # 1. the first explosion: held in the air, low gravity, for a whole turn of the camera
    {"at": "drop1", "type": "blast", "free": True, "contain": HOLD(48, 30, 1.1)}, {"at": "re1", "type": "reassemble"}, {"at": "arm1", "type": "rearm"},
    # 2. where the voice drops out: a tenth of the speed, stepped on the eighth notes, a colour to a step
    {"at": "blast2", "type": "blast", "free": True, "contain": HOLD(46)}, {"at": "voice2", "type": "shock", "power": 1.0},
    {"at": "form2", "type": "form"}, {"at": "re2", "type": "reassemble"}, {"at": "arm2", "type": "rearm"},
    # 3. at full speed, thrown up and slammed down
    {"at": "blast3", "type": "blast", "free": True, "contain": HOLD(52, 30, 0.6)}, {"at": "re3", "type": "reassemble"}, {"at": "arm3", "type": "rearm"},
    # 4. the first chain, then down on the floor and up again
    {"at": "chain1", "type": "blast", "free": True, "contain": HOLD(46)}, {"at": "re4", "type": "reassemble"}, {"at": "arm4", "type": "rearm"},
    # 5. where the beat comes back in the last verse
    {"at": "blast5", "type": "blast", "free": True, "contain": HOLD(46)}, {"at": "re5", "type": "reassemble"}, {"at": "arm5", "type": "rearm"},
    {"at": "latch", "type": "latch"}, {"at": "T_SOCK", "type": "sock"},
    # 6. the climax: chained, stepped, then eight bars of gravity and speed pulled about
    {"at": "climax", "type": "blast", "free": True, "contain": HOLD(50, 32)}, {"at": "form6", "type": "form"},
    # the diagram, every label; then it is let fall, put back in a hurry, and blown to bits one more time
    {"at": "fall", "type": "drop"}, {"at": "re6", "type": "reassemble"}, {"at": "arm6", "type": "rearm"},
    {"at": "barrage", "type": "blast", "free": True, "contain": HOLD(48, 30, 1.2)},
    {"at": "re7", "type": "reassemble"}, {"at": "arm7", "type": "rearm"}]

# --- camera. Every shot frames a subject (so it fits a 16:9 picture and a 9:16 one) or rides on a part.
DOOR = ["door", "gasket"]
DRUM = {"sphere": [0, 19.5, 12, 12.5]}        # the drum through the door
PANEL = ["panel", "top"]
def shot(start, to, end=None, frm=None, orbit=None, ease=None, **more):
    c = {"start": start}
    if end is not None: c["end"] = end
    if frm is not None: c["from"] = frm
    c["to"] = to
    if orbit is not None: c["orbitSpeed"] = orbit
    if ease: c["ease"] = ease
    c.update(more); return c
def F(subject, yaw, pitch, **k): return dict(frame=subject, yaw=yaw, pitch=pitch, **k)
def T(part, yaw, pitch, **k): return dict(trackPart=part, yaw=yaw, pitch=pitch, **k)
TALL = {"margin": 0.04}                         # in a 9:16 picture the cloud is as wide as the picture: give it more of it
TALLB = {"margin": 0.04, "pitch": 0.46}       # and look down on it a little more, so it fills more of the height
def blast_shots(x, yaw, pitch, note):           # stood back at a three-quarter view as it goes; the cloud is then held whole
    return [shot(x, F("debris", yaw, pitch), x + " + 0.7", F("debris", yaw, pitch, fill=0.8), ease="out", note=note, portrait=TALLB)]
def zigzag(start, parts, every="2b"):           # a cut to a part on the beat, its name beside it; then the next
    out = []
    for i, (part, yaw, pitch) in enumerate(parts):
        out.append(shot(f"{start} + {i * float(every[:-1]):g}b", T(part, yaw, pitch, slab=9), orbit=0.25 if i % 2 else -0.25, label=True, note=f"cut to the {part}, labelled"))
    return out

camera = [
    # --- the machine, whole, at full detail
    shot("start", F("machine", -0.62, 0.2), "bar:2.5", F("machine", -0.95, 0.24, fill=0.82), ease="inout", note="opening: the whole dryer, a slow push in"),
    shot("bar:2.5", F(DOOR, 0.28, 0.08), "verse1", F(DOOR, 0.5, 0.1, fill=0.85), ease="inout", note="the door"),
    shot("verse1", F("machine", 0.35, 0.02, fill=0.95), "bar:7", F("machine", 0.75, 0.06, fill=0.95), ease="inout", note="low, from the hinge side"),
    shot("bar:7", F(PANEL, -0.15, 0.42, fill=0.9), "ready1", F(PANEL, -0.4, 0.35, fill=0.9), ease="inout", note="the control panel and the top screws"),
    shot("ready1", F("debris", -0.8, 0.26, fill=0.8), "drop1", F("debris", -0.5, 0.2, fill=1), ease="inout", note="pulled back to a three-quarter view for the blast", portrait=TALLB),
    # --- 1. the first explosion: one whole turn round it while it hangs in the air
    *blast_shots("drop1", -0.8, 0.26, "FIRST EXPLOSION, three-quarter and stood back"),
    shot("drop1 + 0.7", F("debris", "+6.2832", 0.42), "re1", ease="inout", note="A FULL CIRCLE round the cloud, rising, the parts still in the air", portrait=TALL),
    shot("re1", F("debris", "+0.9", 0.24, fill=0.9), "arm1", ease="inout", note="absorbed back, the camera still travelling", portrait=TALL),
    shot("arm1", F("debris", "+0.12", 0.24, fill=0.8), "blast2", ease="inout", note="whole for three beats", portrait=TALLB),
    # --- 2. the colour-stepped blast, where the voice drops out
    *blast_shots("blast2", "+0.0", 0.24, "COLOUR-STEPPED 1/10x EXPLOSION on the vocal drop-out"),
    shot("blast2 + 0.7", F("debris", "+0.0", 0.24), orbit=0.11, note="a tenth of the speed, a step and a colour every eighth note; the camera glides", portrait=TALL),
    shot("form2", F("debris", "+0.3", 0.34), "parts2", ease="inout", note="the cloud gathers (in passing)", portrait=TALL),
    *zigzag("parts2", [("drum", -0.85, 0.24), ("motor", -1.2, 0.2), ("door", -0.4, 0.2), ("burner", -0.7, 0.3), ("panel", -0.6, 0.3)]),
    shot("re2", F("debris", -0.5, 0.3, fill=0.9), "re2 + 1bar", T("panel", "+0.0", 0.3), ease="out", note="back out as it is absorbed"),
    shot("re2 + 1bar", F("debris", -0.75, 0.22, fill=0.9), "arm2", ease="inout", note="absorbed back", portrait=TALL),
    # --- whole: a density sweep from a fixed angle
    shot("arm2", F("debris", -0.75, 0.22, fill=0.8), note="FIXED ANGLE: detail 1.3 -> 0.45 -> 1.3", portrait=TALLB),
    # --- 3. full speed: up, and slammed down
    *blast_shots("blast3", "+0.0", 0.22, "THIRD EXPLOSION at full speed, thrown up"),
    shot("blast3 + 0.7", F("debris", "+0.9", 0.12), "slam3 + 2b", ease="inout", note="round and low as gravity doubles and it all comes down", portrait=TALL),
    shot("slam3 + 2b", F("debris", "+0.4", 0.2, fill=0.9), "arm3", ease="inout", note="absorbed back off the floor", portrait=TALL),
    # --- breakdown, drop 2: sweeps on the whole dryer, fixed and orbiting
    shot("arm3", F("machine", -0.4, 0.14, fill=0.95), note="FIXED ANGLE: detail 1.3 -> 0.38 -> 1.3"),
    shot("drop2", F("machine", -0.4, 0.14, fill=0.88), orbit=0.42, note="ORBIT: detail 1.3 -> 0.5 -> 1.3"),
    shot("ready4", F("debris", -0.85, 0.28, fill=0.8), "chain1", ease="inout", note="settling to the three-quarter view", portrait=TALLB),
    # --- 4. the first chain, then the floor
    *blast_shots("chain1", -0.85, 0.28, "CHAINED EXPLOSIONS 1: fixed angle, held weightless"),
    shot("chain1_orbit", F("debris", "+0.9", 0.5), "slam4", ease="inout", note="CHAINED EXPLOSIONS 1: rising orbit", portrait=TALL),
    shot("slam4", F("debris", "+0.7", 0.1), "lift4", ease="inout", note="gravity x1.8: down on the floor, the camera dropping with it", portrait=TALL),
    shot("lift4", F("debris", "+1.2", 0.36), "re4", ease="inout", note="weightless again, a shock on every beat lifting it off the floor", portrait=TALL),
    shot("re4", F("debris", -0.9, 0.2, fill=0.9), "arm4", ease="inout", note="absorbed back", portrait=TALL),
    # --- whole again: two long moves and no cuts between them
    shot("arm4", F("machine", 0.6, 0.12, fill=0.9), "verse2", F("machine", -0.9, 0.2, fill=0.9), ease="inout", note="one slow turn round the dryer"),
    shot("verse2", F(DRUM, -0.12, 0.05, fill=1), "drop3", ease="inout", note="one slow push in on the turning load"),
    shot("drop3", F("machine", -0.9, 0.16, fill=0.88), orbit=0.32, note="ORBIT: detail sweeps 1.3 <-> 0.45"),
    shot("bar:57", F(DOOR, 0.45, 0.08, fill=0.9), note="FIXED on the door: detail sweeps 1.3 <-> 0.45"),
    shot("bar:59", F("machine", 0.9, 0.2, fill=0.88), orbit=-0.3, note="ORBIT the other way: detail sweeps"),
    shot("bar:61", F("debris", -0.8, 0.26, fill=0.8), "blast5", F("machine", 0.3, 0.2, fill=0.88), ease="inout", note="the beat drops out: a long pull back, the detail thinning", portrait=TALLB),
    # --- 5. the beat comes back
    *blast_shots("blast5", -0.8, 0.26, "EXPLOSION where the beat comes back in"),
    shot("blast5 + 0.7", F("debris", "-1.3", 0.44), "re5", ease="inout", note="round it, shocks on the kicks", portrait=TALL),
    shot("re5", F("debris", "-0.6", 0.2, fill=0.9), "arm5", ease="inout", note="absorbed back", portrait=TALL),
    shot("arm5", F(DOOR, 0.5, 0.1, fill=0.9), "latch", F("debris", "+0.0", 0.2, fill=0.9), ease="inout", note="in to the door as the latch goes"),
    shot("latch", F(DOOR, 0.5, 0.1, fill=0.9), orbit=-0.06, note="the latch breaks"),
    shot("T_SOCK - 0.5", F(DRUM, -0.35, 0.1, fill=0.6), note="the sock is thrown out"),
    shot("ready6", F("debris", 0.8, 0.28, fill=0.8), "climax", F("debris", -0.2, 0.12, fill=0.95), ease="inout", note="pulled back to the three-quarter view", portrait=TALLB),
    # --- 6. the climax
    *blast_shots("climax", 0.8, 0.28, "CHAINED EXPLOSIONS 2: fixed angle, held weightless"),
    shot("climax_orbit", F("debris", "-1.6", 0.55), "step6", ease="inout", note="CHAINED EXPLOSIONS 2: rising orbit", portrait=TALL),
    shot("step6", F("debris", "+0.0", 0.55), orbit=-0.11, note="stepped 1/5x: the hover glides, the frames step", portrait=TALL),
    shot("warp", F("debris", "-0.8", 0.08), "warp + 2bar", ease="inout", note="WARP: slammed to the floor, the camera down with it", portrait=TALL),
    shot("warp + 2bar", F("debris", "-1.4", 0.5), "warp + 4bar", ease="inout", note="WARP: weightless, shocks on the kicks, up and round", portrait=TALL),
    shot("warp + 4bar", F("debris", "-1.0", 0.15), "warp + 6bar", ease="inout", note="WARP: down again and fast", portrait=TALL),
    shot("warp + 6bar", F("debris", "-1.4", 0.4), "form6", ease="inout", note="WARP: the last lift", portrait=TALL),
    # --- the diagram: every label, nothing bouncing
    shot("form6", "exp", "labels", ease="inout", note="gathered into the exploded diagram"),
    shot("labels", "exp", orbit=0.02, note="THE DIAGRAM: every callout and its leader, still"),
    shot("fall", F("debris", "-0.5", 0.14), "re6", ease="inout", note="let go: every part falls to the floor", portrait=TALL),
    shot("re6", F("debris", "+0.7", 0.24, fill=0.85), "arm6", ease="inout", note="RAPID REASSEMBLY at three times the speed", portrait=TALL),
    shot("arm6", F("debris", "+0.2", 0.26, fill=0.8), "barrage", ease="inout", note="whole for one bar", portrait=TALLB),
    # --- the barrage, then home in slow motion from the air
    *blast_shots("barrage", "+0.0", 0.26, "BARRAGE: a blast and a shock on every kick"),
    shot("barrage + 0.7", F("debris", "+1.3", 0.46), "re7", ease="inout", note="BARRAGE: round it as it goes off again and again", portrait=TALL),
    shot("re7", F("debris", "+0.9", 0.95), "re7 + 1.25bar", ease="inout", note="SLOW REASSEMBLY: from high above, turning", portrait=TALL),
    shot("re7 + 1.25bar", F("debris", "+1.6", 0.3, fill=0.7), "re7 + 2.5bar", F("debris", "+1.2", 0.7), ease="inout", note="SLOW REASSEMBLY: a second aerial pass, sweeping down", portrait=TALL),
    shot("re7 + 2.5bar", F("debris", "+0.5", 0.16, fill=1), "end", F("debris", "+1.0", 0.5, fill=0.6), ease="inout", note="SLOW REASSEMBLY: pushing in as the last parts go home", portrait=TALL)]

K = lambda t, v, e=None: {"t": t, "v": v, **({"ease": e} if e else {})}
S = lambda t, v: K(t, v, "step")
def chain_ts(x, shocks, slow=0.15, fast=1.7):          # slow, with a burst of speed on every shock
    out = [K(x + " - 0.05", 1), K(x + " + 0.1", 1), K(x + " + 0.4", slow, "out")]
    for s in shocks: out += [K(s + " - 0.08", slow), K(s + " + 0.05", fast, "out"), K(s + " + 0.3", fast), K(s + " + 0.62", slow)]
    return out
def re_ts(a, b, v=2.0): return [K(a + " - 0.05", 1), K(a + " + 0.3", v), K(b + " - 0.2", v), K(b, 1)]
SH1 = ["chain1 + 2b", "chain1 + 1bar", "chain1 + 6b", "chain1 + 2bar"]
SH5 = ["blast5 + 2b", "blast5 + 1bar", "blast5 + 6b"]
SH6 = ["climax + 2b", "climax + 1bar", "climax + 6b", "climax + 2bar"]
ts = [K("start", 1),
      # 1: a beat at speed, then slow, a held breath half-way round, slow again
      K("drop1 - 0.05", 1), K("drop1 + 0.18", 1), K("drop1 + 0.55", 0.12, "out"), K("bar:10.75", 0.12), K("bar:10.9", 0), K("bar:11.55", 0), K("bar:11.75", 0.3, "in"), K("re1 - 0.1", 0.3)] + re_ts("re1", "arm1", 3.2) + [
      # 2: a tenth of the speed, stepped (below)
      K("blast2 - 0.03", 1), K("blast2 + 0.1", 1), K("blast2 + 1b", 0.1, "out"), K("form2 - 1b", 0.1), K("form2", 1.6, "in"), K("parts2", 1)] + re_ts("re2", "arm2") + [
      # 3: all of it at speed, with a breath at the top
      K("blast3 - 0.05", 1), K("blast3 + 2b", 1.2), K("blast3 + 3b", 0.2), K("slam3 - 0.1", 0.2), K("slam3 + 0.1", 1.5), K("re3 - 0.1", 1.5)] + re_ts("re3", "arm3") \
    + chain_ts("chain1", SH1) + [K("chain1 + 3bar", 0.15), K("chain1 + 3.3bar", 1.5, "in"), K("slam4 + 2b", 1.5), K("slam4 + 3b", 0.3), K("lift4 + 0.2", 0.3), K("lift4 + 2b", 1.8), K("lift4 + 1bar", 0.25), K("lift4 + 6b", 1.8), K("re4 - 0.1", 1.2)] + re_ts("re4", "arm4") \
    + [K("verse3", 1), K("blast5 - 2b", 0.6), K("blast5 - 0.06", 0.6)] + chain_ts("blast5", SH5) + [K("re5 - 0.3", 0.15)] + re_ts("re5", "arm5") + [K("latch", 1.3), K("climax - 1bar", 1.6), K("climax - 0.3", 1.6)] \
    + chain_ts("climax", SH6, 0.12, 1.8) + [K("keys6 + 2b", 0.12), K("keys6 + 1bar", 0.5), K("step6 - 0.1", 0.5), K("step6", 0.2), K("warp - 0.1", 0.2),
      # the warp: fast and slow by the bar, gravity (below) on and off against it
      K("warp + 0.1", 1.8, "in"), K("warp + 3b", 1.8), K("warp + 1bar", 0.25), K("warp + 2bar - 0.1", 0.25), K("warp + 2bar + 0.1", 1.7), K("warp + 2.75bar", 1.7), K("warp + 3bar", 0.2), K("warp + 4bar - 0.1", 0.2),
      K("warp + 4bar + 0.1", 2.2), K("warp + 5bar", 2.2), K("warp + 5.25bar", 0.3), K("warp + 6bar", 0.3), K("warp + 6.25bar", 1.6), K("warp + 7.5bar", 1.6), K("form6", 1.4), K("labels", 1),
      K("fall - 0.05", 1), K("fall + 0.2", 1.3), K("re6 - 0.1", 1.3)] + re_ts("re6", "arm6", 3.0) \
    + [K("barrage - 0.05", 1), K("barrage + 2b", 1.4), K("barrage + 3b", 0.3), K("barrage + 1bar", 1.6), K("barrage + 6b", 0.3), K("barrage + 7b", 1.6), K("re7 - 0.1", 1.2),
       # home in slow motion, gathering pace
       K("re7 + 0.1", 0.4), K("re7 + 3b", 0.45), K("re7 + 1.5bar", 1.1), K("re7 + 2.5bar", 1.7), K("arm7", 1.5), K("end", 1)]
steps = [{"range": ["blast2 + 1b", "form2 - 1b"], "on": "8th"}, {"range": ["step6", "warp - 0.1"], "on": "8th"}]
grav = [K("start", 1), S("drop1", 0.08), S("arm1", 1), S("blast2", 0.1), S("arm2", 1), S("blast3", 0.7), S("slam3", 2.0), S("arm3", 1), S("chain1", 0), S("slam4", 1.8), S("lift4", 0), S("arm4", 1),
        S("blast5", 0), S("arm5", 1), S("climax", 0), S("warp", 2.0), S("warp + 1bar", 0), S("warp + 2bar", 1.6), S("warp + 3bar", 0), S("warp + 4bar", 2.2), S("warp + 5bar", 0), S("warp + 6bar", 1.2), S("warp + 6.5bar", 0),
        S("fall", 1.4), S("arm6", 1), S("barrage", 0), S("arm7", 1)]
dens = [K("start", 1.3),
        # 1: full detail for a second and a half of the blast, then down through every size in between over five seconds
        K("drop1 + 1.5", 1.3, "linear"), K("drop1 + 6.5", 0.42, "linear"), K("re1", 0.42), K("re1 + 1bar", 1.3),
        # 2: stays fine while it steps, coarsening slowly
        K("blast2 + 1b", 1.3), K("form2 - 1b", 0.6, "linear"), K("parts2 - 1b", 1.3),
        K("arm2 + 1b", 1.3), K("bar:25", 0.45), K("blast3 - 1b", 1.3),
        K("blast3 + 2b", 1.3), K("slam3 + 2b", 0.5), K("re3 + 2b", 1.3),
        K("arm3 + 1b", 1.3), K("bar:31.5", 0.38), K("drop2 - 1b", 1.3),
        K("drop2 + 1b", 1.3), K("bar:34", 0.5), K("ready4 + 1b", 1.3),
        K("chain1 + 0.45", 1.3), K("chain1 + 1.25bar", 0.35), K("chain1 + 2.25bar", 1.3), K("chain1 + 3.2bar", 0.4), K("slam4 + 1b", 1.3), K("lift4", 1.3), K("lift4 + 1bar", 0.5), K("re4", 1.3),
        K("drop3", 1.3), K("bar:56", 0.45), K("bar:57", 1.3), K("bar:58", 0.45), K("bar:59", 1.3), K("bar:60", 0.5), K("bar:61", 1.3),
        # the beat drops out: thinning; back to full detail for the blast it comes back on
        K("verse3 - 1b", 1.3), K("verse3 + 1b", 0.6), K("blast5 - 0.1", 1.3), K("blast5 + 0.5", 1.3), K("blast5 + 1bar", 0.4), K("re5", 1.3),
        K("climax + 0.5", 1.3), K("climax + 1.25bar", 0.35), K("climax + 2.5bar", 1.3), K("climax + 3.75bar", 0.35), K("climax + 5bar", 1.3), K("climax + 5.6bar", 0.5), K("warp + 2b", 1.3),
        K("warp + 2bar", 1.3), K("warp + 3bar", 0.45), K("warp + 4bar", 1.3), K("warp + 5bar", 0.45), K("warp + 6bar", 1.3),
        K("barrage + 0.4", 1.3), K("barrage + 1bar", 0.45), K("re7 + 2b", 1.3), K("end", 1.3)]

# --- the rules: what each lane of the hit chart plays, by the state the machine is in
INTACT = [("start", "drop1 - 0.05"), ("arm2", "blast3 - 0.03"), ("arm3", "chain1 - 0.03"), ("arm4", "blast5 - 0.03"), ("arm5", "climax - 0.05"), ("arm6", "barrage - 0.03")]
FLIGHT = [("drop1 + 0.05", "re1"), ("blast2 + 0.05", "form2"), ("blast3 + 0.05", "re3"), ("chain1 + 0.05", "re4"), ("blast5 + 0.05", "re5"), ("climax + 0.05", "form6"), ("barrage + 0.05", "re7")]
SPRUNG = [("form2 + 2b", "re2"), ("form6 + 2b", "fall")]          # the exploded view: lit, never shaken
BLASTS = ["drop1", "blast2", "blast3", "chain1", "blast5", "climax", "barrage"]
rules = []
A = lambda type, **k: dict(type=type, **k)
def R(windows, lane, trig, *actions):
    for w in windows:
        for act in actions: rules.append({"range": [w[0], w[1]], "trigger": {"source": "hit_chart." + lane, **trig}, "action": act})
def G(windows, src, trig, *actions):
    for a, b in windows:
        for act in actions: rules.append({"range": [a, b], "trigger": {"source": src, **trig}, "action": act})
kick = {"min_vel": 0.3, "cooldown": 0.05}; snare = {"min_vel": 0.5, "cooldown": 0.1}; hat = {"min_vel": 0.25, "cooldown": 0.05}
bass = {"min_vel": 0.35, "cooldown": 0.08}; vox = {"min_vel": 0.4, "cooldown": 0.1}; stab = {"min_vel": 0.6, "cooldown": 0.12}
# whole: it dances part by part, and the camera is left alone
R(INTACT, "kick", kick, A("group_impulse", group=["sideL", "sideR", "back", "cover"], kind="jolt", amount=0.6), A("group_impulse", group="drum", kind="jolt", dir="up", amount=0.35),
  A("light_pulse", light="core", amount=1.0, decay=0.2))
R(INTACT, "snare", snare, A("light_pulse", light="strobe", amount=0.7, decay=0.09), A("highlight_group", group=["top", "panel", "burner"], amount=0.7, decay=0.18),
  A("group_impulse", group=["top", "panel"], kind="jolt", dir="up", amount=1.2))
R(INTACT, "hihat", hat, A("highlight_group", group="fasteners", chase=3, width=4, decay=0.28), A("group_impulse", group="fasteners", kind="rattle", amount=0.35), A("group_impulse", group="laundry", kind="rattle", amount=0.5))
R(INTACT[1:], "bass_note", bass, A("group_impulse", group=["drum", "motor", "blower"], kind="spin", amount=4), A("light_pulse", light="core", amount=0.5, decay=0.25))
R(INTACT, "vocal_chop", vox, A("highlight_group", group=["harness", "drum"], amount=0.6, decay=0.26), A("light_pulse", light="azimuth", amount=0.5, alternate=True, attack=0.05, decay=0.6))
R(INTACT, "perc_stab", {"min_vel": 0.6, "cooldown": 0.25}, A("spark", n=8))
R(INTACT, "perc_stab", stab, A("highlight_group", group=["burner", "blower"], amount=0.9, decay=0.2))
R([("arm5", "climax - 1")], "snare", {"min_vel": 0.8, "cooldown": "1bar"}, A("screw"))
# in the air: lights and glows on the hits; the camera's move is its own
R(FLIGHT, "kick", kick, A("light_pulse", light="core", amount=1.4, decay=0.25))
R(FLIGHT, "snare", snare, A("light_pulse", light="strobe", amount=0.8, decay=0.1), A("highlight_group", group="cabinet", amount=0.5, decay=0.18))
R(FLIGHT, "hihat", hat, A("highlight_group", group="fasteners", chase=4, width=6, decay=0.3))
R(FLIGHT, "perc_stab", stab, A("highlight_group", group=["burner", "blower", "motor"], amount=0.9, decay=0.2))
R(FLIGHT, "vocal_chop", vox, A("highlight_group", group=["harness", "drum"], amount=0.7, decay=0.26))
# further explosions. Chains: every other kick. On the floor and in the barrage: every kick.
SHOCK = (A("light_pulse", light="strobe", amount=0.6, decay=0.14), A("fov_kick", amount=1.08, attack=0, decay=0.35))
R([("chain1 + 2b - 0.06", "chain1 + 2bar + 0.1"), ("blast5 + 2b - 0.06", "blast5 + 6b + 0.1"), ("climax + 2b - 0.06", "climax + 2bar + 0.1")], "kick", {"min_vel": 0.3, "cooldown": "1.9b"}, A("shock", power=1.0, sensitivity=0), *SHOCK)
R([("keys6", "step6 - 1b")], "perc_stab", {"min_vel": 0.45, "cooldown": "1b"}, A("shock", power=0.4, sensitivity=0, spin=0.3), A("light_pulse", light="core", amount=1.6, decay=0.3))
R([("chain1 + 2.5bar", "slam4 - 2b")], "snare", {"min_vel": 0.5, "cooldown": "1.9b"}, A("shock", power=0.45, sensitivity=0, spin=0.3))
R([("lift4 - 0.06", "re4 - 1b")], "kick", {"min_vel": 0.3, "cooldown": "0.9b"}, A("shock", power=0.8, sensitivity=0), *SHOCK)
R([("warp + 1bar - 0.06", "warp + 2bar - 1b"), ("warp + 3bar - 0.06", "warp + 4bar - 1b"), ("warp + 5bar - 0.06", "warp + 6bar - 1b"), ("warp + 6.5bar - 0.06", "form6 - 2b")], "kick", {"min_vel": 0.3, "cooldown": "0.9b"}, A("shock", power=0.9, sensitivity=0), *SHOCK)
R([("barrage + 0.3", "re7 - 0.2")], "kick", {"min_vel": 0.5, "cooldown": "0.9b"}, A("shock", power=0.85, sensitivity=0), *SHOCK)
# the stepped stretches: a colour to a step
COLOURS = ["aqua", "magenta", "yellow", "lime", "red", "violet", "white", "amber"]
G([("blast2 + 1b", "form2 - 1b"), ("step6", "warp - 0.1")], "grid.8th", {}, A("tint_flash", colors=COLOURS, amount=0.92, hold=0.2, decay=0.04))
G([("blast2 + 1b", "form2 - 1b")], "grid.beats", {"every": 4, "offset": 2}, A("invert_flash", frames=2))
# the exploded view: lit by the music, and still
R(SPRUNG, "kick", kick, A("light_pulse", light="core", amount=1.3, decay=0.2))
R(SPRUNG, "snare", snare, A("light_pulse", light="strobe", amount=0.6, decay=0.1), A("highlight_group", group=["cabinet", "burner"], amount=0.55, decay=0.16))
R(SPRUNG, "hihat", hat, A("highlight_group", group="fasteners", chase=4, width=6, decay=0.3))
R(SPRUNG, "vocal_chop", vox, A("highlight_group", group=["harness", "drum"], amount=0.8, decay=0.26), A("light_pulse", light="azimuth", amount=0.6, alternate=True, attack=0.05, decay=0.6))
R(SPRUNG, "perc_stab", stab, A("highlight_group", group=["burner", "blower"], amount=1, decay=0.2))
# a cut to a part: it lights as the camera lands on it
for i, part in enumerate(["drum", "motor", "door", "burner", "panel"]):
    G([(f"parts2 + {i * 2}b - 0.02", f"parts2 + {i * 2}b + 0.02")], "grid.beats", {}, A("highlight_part", part=part, amount=1, hold=0.2, decay=0.6))
for x in BLASTS:
    G([(x + " - 0.02", x + " + 0.02")], "grid.beats", {}, A("invert_flash", frames=3 if x in ("climax", "barrage") else 2), A("glitch_pulse", amount=0.8, hold=0.06, decay=0.25))

script = {
    "version": 5, "title": "VOGUE / dryer, final cut v5",
    "notes": "Generated by scripts/gen_final_cut_v5.py for Dryer_Vogue-audiosample (129 BPM, 188 s, one bar = 1.86 s) and its hit chart. Every shot frames a subject or tracks a part, so the same script fits 1280x720 and 720x1280. A reassemble needs about 7 seconds of the parts' own time before the rearm that follows it (two bars at timeScale 2).",
    "phases": {"T_RUN": 3.0}, "markers": M,
    "hud": {"mode": "labels_only", "scale": 2, "labels": [{"range": ["labels", "fall"], "fade": 0.6}]},
    "floor": {"grid": False, "scorch": False, "ring": False}, "framing": {"margin": 0.08},
    "events": events, "camera": camera,
    "tracks": {"timeScale": {"keys": ts, "step": steps}, "gravity": {"keys": grav}, "asciiDensity": {"interp": "log", "keys": dens},
        "contrast": {"pivot": 0.2, "keys": [K("start", 1.08), K("drop1", 1.2), K("arm1", 1.1), K("chain1", 1.25), K("arm4", 1.12), K("break2", 1.3), K("drop3", 1.15), K("climax - 0.1", 1.2), K("climax + 0.1", 1.4), K("form6", 1.1), K("barrage", 1.3), K("re7", 1.08), K("end", 1.05)]},
        "tintAmount": {"keys": [K("start", 0), K("climax - 2bar", 0), K("climax - 0.1", 0.4, "in"), K("climax + 2bar", 0.45), K("step6", 0), K("form6", 0), K("labels", 0.2), K("fall", 0.2), K("re6", 0), K("end", 0)]},
        "fade": {"keys": [K("dim", 1), K("end - 0.1", 0, "in")]}},
    "tint": {"keys": [{"t": "start", "color": "amber"}, {"t": "climax + 0.5", "color": "red"}, {"t": "warp", "color": "red"}, {"t": "form6", "color": "cyan"}]},
    "lights": {
        "key": {"intensity": {"keys": [K("start", 1.15), K("dim", 1.15), K("end - 0.1", 0.3)]},
                "orbit": [{"range": ["start", "drop1"], "speed": 0.35}, {"range": ["arm3", "chain1"], "speed": 0.6}, {"range": ["arm4", "drop3"], "speed": 0.45}, {"range": ["drop3", "climax"], "speed": 0.6}, {"range": ["form6", "fall"], "speed": 0.4}]},
        "rim": {"intensity": {"keys": [K("start", 0.9), K("drop1", 0.6), K("arm3", 1.0), K("chain1", 0.7), K("break2", 1.6), K("drop3", 1.0), K("climax", 0.6), K("form6", 1.2), K("barrage", 0.7), K("re7", 1.1), K("end", 0.9)]}},
        "core": {"at": "drum", "radius": 16, "bass": 0.45, "vocals": 0.25, "blast": 2.0, "glow": 0.28}, "strobe": {"ambient": 0.4}},
    "rules": rules, "mods": {"sway": False, "shimmer": False, "faults": False}}

def dump(o, ind=0):   # compact: one rule, cue or key list per line
    sp = "  " * ind
    if isinstance(o, dict) and ind < 2 and any(isinstance(v, (dict, list)) for v in o.values()):
        return "{\n" + ",\n".join(f'{sp}  {json.dumps(k)}: {dump(v, ind + 1)}' for k, v in o.items()) + f"\n{sp}}}"
    if isinstance(o, list) and o and isinstance(o[0], dict):
        return "[\n" + ",\n".join(f"{sp}  {json.dumps(x)}" for x in o) + f"\n{sp}]"
    return json.dumps(o)

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "demo", "mv_script.json")
txt = dump(script); json.loads(txt); open(out, "w").write(txt + "\n")
print(len(rules), "rules,", len(camera), "shots,", len(txt), "bytes ->", os.path.normpath(out))
