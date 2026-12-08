#!/usr/bin/env python3
"""Writes engine/public/demo/mv_script.json, the third cut of the VOGUE video.

    python3 scripts/gen_final_cut_v3.py            (from the engine folder)

The script is easier to tune here than in the JSON: every moment hangs on a marker (in bars of the 129 BPM grid; one
bar is 1.86 s and bar 9 is the first drop), the camera is a list of shots, and the rules are written once per kind of
scene and stamped over every stretch of that kind.
"""
import json, os

M = {  # --- markers
    "verse1": "bar:5", "ready1": "bar:8", "drop1": "bar:9", "hover1": "bar:9.75", "re1": "bar:13", "arm1": "bar:15",
    "blast2": "bar:16", "step2": "bar:16.25", "step2_end": "bar:19.5", "form2": "bar:20", "tour2": "bar:21.5", "tour2_end": "bar:27.25", "re2": "bar:28", "arm2": "bar:30",
    "drop2": "bar:33", "ready3": "bar:34.5", "chain1": "bar:35", "chain1_orbit": "bar:37", "form3": "bar:39", "tour3": "bar:40", "tour3_end": "bar:43.25", "re3": "bar:44", "arm3": "bar:46",
    "break2": "bar:48", "verse2": "bar:51", "drop3": "bar:55", "verse3": "bar:62", "ready4": "bar:69.5",
    "climax": "T_BOOM", "climax_orbit": "climax + 2bar", "keys4": "climax + 2.25bar", "step4": "climax + 4bar", "form4": "climax + 6bar", "tour4": "climax + 7.5bar", "tour4_end": "climax + 14.25bar",
    "break3": "bar:87", "labels": "bar:88.25", "labels_end": "bar:92.5", "outro": "bar:93", "arm5": "bar:97.5", "dim": "end - 2.2"}

events = [
    # 1. the first explosion, as the first cut had it: a plain blast that the exploded view gathers up
    {"at": "drop1", "type": "blast", "contain": {"radius": 52, "centre": [0, 30, 0], "drag": 0.8}}, {"at": "re1", "type": "reassemble"}, {"at": "arm1", "type": "rearm"},
    # 2. one bar whole, then the blast again at a tenth of the speed, stepped on the eighth notes, and held
    {"at": "blast2", "type": "blast", "free": True, "contain": {"radius": 46, "centre": [0, 30, 0], "drag": 1.5}}, {"at": "form2", "type": "form"},
    {"at": "re2", "type": "reassemble"}, {"at": "arm2", "type": "rearm"},
    # 3. the first chain: held weightless, four more explosions on the kicks (rules, below)
    {"at": "chain1", "type": "blast", "free": True, "contain": {"radius": 46, "centre": [0, 30, 0], "drag": 1.5}}, {"at": "form3", "type": "form"},
    {"at": "re3", "type": "reassemble"}, {"at": "arm3", "type": "rearm"},
    {"at": "T_LATCH", "type": "latch"}, {"at": "T_SOCK", "type": "sock"},
    # 4. the climax: the same, longer, with the keys joining in, then stepped
    {"at": "climax", "type": "blast", "free": True, "contain": {"radius": 50, "centre": [0, 32, 0], "drag": 1.5}}, {"at": "form4", "type": "form"},
    {"at": "outro", "type": "reassemble"}, {"at": "arm5", "type": "rearm"}]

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
TALL = {"margin": 0.04}
TALLB = {"margin": 0.04, "pitch": 0.46}       # and look down on it a little more, so it fills more of the height                         # in a 9:16 picture the cloud is as wide as the picture: give it more of it

camera = [
    # --- the machine, whole, at full detail
    shot("start", F("machine", -0.62, 0.2), "bar:2.5", F("machine", -0.95, 0.24, fill=0.82), ease="inout", note="opening: the whole dryer, a slow push in"),
    shot("bar:2.5", F(DOOR, 0.28, 0.08), "verse1", F(DOOR, 0.5, 0.1, fill=0.85), ease="inout", note="the door"),
    shot("verse1", F("machine", 0.35, 0.02, fill=0.95), "bar:7", F("machine", 0.75, 0.06, fill=0.95), note="low, from the hinge side"),
    shot("bar:7", F(PANEL, -0.15, 0.42, fill=0.9), "ready1", F(PANEL, -0.4, 0.35, fill=0.9), note="the control panel and the top screws"),
    # --- 1. the first explosion: three-quarter view, stood back, then up and round it
    shot("ready1", F("machine", -0.8, 0.26, fill=0.78), "drop1", F("machine", -0.5, 0.2, fill=1), ease="inout", note="pulled back to a three-quarter view for the blast", portrait=TALLB),
    shot("drop1", F("debris", -0.8, 0.26), "drop1 + 0.7", F("machine", -0.8, 0.26, fill=0.78), ease="out", note="FIRST EXPLOSION, three-quarter and stood back", portrait=TALLB),
    shot("drop1 + 0.7", F("debris", "+0.0", 0.26), orbit=0.05, note="the cloud opens, the camera barely moving", portrait=TALLB),
    shot("hover1", F("debris", "+0.95", 0.6), "bar:12", ease="inout", note="hover: up and round the cloud, unhurried", portrait=TALL),
    shot("bar:12", F("debris", "+0.0", 0.6), orbit=0.07, note="hover holds over the exploded view", portrait=TALL),
    shot("re1", F("machine", -0.55, 0.22, fill=0.9), "arm1", F("debris", "+0.0", 0.6), ease="inout", note="absorbed back: down to the machine as it closes", subject="dryer"),
    shot("arm1", F("machine", 0.62, 0.2, fill=0.78), "blast2", F("machine", -0.55, 0.22, fill=0.9), ease="inout", note="whole again; round to the other three-quarter", portrait=TALLB),
    # --- 2. the stepped blast: the camera glides while the frames step
    shot("blast2", F("debris", 0.62, 0.2), "blast2 + 0.7", F("machine", 0.62, 0.2, fill=0.78), ease="out", note="STEPPED 1/10x EXPLOSION", portrait=TALLB),
    shot("blast2 + 0.7", F("debris", "+0.0", 0.2), orbit=0.085, note="STEPPED 1/10x EXPLOSION, camera gliding", portrait=TALLB),
    shot("step2_end", F("debris", "+0.25", 0.32), "tour2", ease="inout", note="the cloud gathers into the exploded view", portrait=TALL),
    # --- the first tour: from the whole exploded view in to a part, along to the next, and out again
    shot("tour2", T("drum", -0.85, 0.24), "bar:23", ease="inout", note="dolly in to the drum"),
    shot("bar:23", T("drum", "+0.0", 0.24), orbit=0.1, note="riding on the drum"),
    shot("bar:24", T("motor", -1.1, 0.2), "bar:25.25", ease="inout", note="along to the motor"),
    shot("bar:25.25", T("motor", "+0.0", 0.2), orbit=0.1, note="riding on the motor"),
    shot("bar:26", T("burner", -0.75, 0.24), "tour2_end", ease="inout", note="along to the burner"),
    shot("tour2_end", F("debris", -0.6, 0.3), "re2", ease="inout", note="back out to the whole exploded view", subject="burner"),
    shot("re2", F("machine", -0.4, 0.14, fill=0.95), "arm2", F("debris", -0.6, 0.3), ease="inout", note="absorbed back", subject="dryer"),
    # --- breakdown: one fixed angle, the detail falling away and coming back
    shot("arm2", F("machine", -0.4, 0.14, fill=0.95), note="FIXED ANGLE: detail 1.3 -> 0.38 -> 1.3"),
    # --- drop 2: the same sweep from a moving camera, then the first chain
    shot("drop2", F("machine", -0.4, 0.14, fill=0.88), orbit=0.42, note="ORBIT: detail 1.3 -> 0.5 -> 1.3"),
    shot("ready3", F("machine", -0.85, 0.28, fill=0.78), "chain1", ease="inout", note="settling to the three-quarter view", portrait=TALLB),
    shot("chain1", F("debris", -0.85, 0.28), "chain1 + 0.7", F("machine", -0.85, 0.28, fill=0.78), ease="out", note="CHAINED EXPLOSIONS 1: fixed angle, held weightless", portrait=TALLB),
    shot("chain1_orbit", F("debris", "+0.9", 0.5), "form3", ease="inout", note="CHAINED EXPLOSIONS 1: rising orbit", portrait=TALL),
    shot("form3", F("debris", "+0.0", 0.5), orbit=0.09, note="the cloud gathers into the exploded view", portrait=TALL),
    shot("tour3", T("blower", 0.25, 0.26), "bar:41.25", ease="inout", note="dolly in to the blower"),
    shot("bar:41.25", T("blower", "+0.0", 0.26), orbit=-0.1, note="riding on the blower"),
    shot("bar:42", T("sock", -0.1, 0.3, fit=7), "tour3_end", ease="inout", note="along to the sock"),
    shot("tour3_end", F("debris", -0.5, 0.3), "re3", ease="inout", note="back out", subject="sock"),
    shot("re3", F("machine", -0.7, 0.2, fill=0.9), "arm3", F("debris", -0.5, 0.3), ease="inout", note="absorbed back", subject="dryer"),
    # --- whole again: breakdown, verse, drop 3
    shot("arm3", F("machine", -0.7, 0.2, fill=0.9), "break2", F("machine", -0.3, 0.12, fill=0.9), ease="inout", note="the dryer, drifting"),
    shot("break2", F(PANEL, 0.2, 0.4, fill=0.9), "bar:49.5", F(PANEL, -0.2, 0.34, fill=0.9), note="the control panel"),
    shot("bar:49.5", F("machine", -1.45, 0.12, fill=0.95), "verse2", F("machine", -1.15, 0.1, fill=0.95), note="side on"),
    shot("verse2", F(DRUM, -0.12, 0.05, fill=1), "bar:53", F(DRUM, -0.28, 0.08, fill=0.75), ease="in", note="push in on the turning load"),
    shot("bar:53", F("machine", -0.3, 0.0, fill=0.95), "drop3", F("machine", -0.9, 0.04, fill=0.95), note="low, coming round"),
    shot("drop3", F("machine", -0.9, 0.16, fill=0.88), orbit=0.32, note="ORBIT: detail sweeps 1.3 <-> 0.45"),
    shot("bar:57", F(DOOR, 0.45, 0.08, fill=0.9), note="FIXED on the door: detail sweeps 1.3 <-> 0.45"),
    shot("bar:59", F("machine", 0.9, 0.2, fill=0.88), orbit=-0.3, note="ORBIT the other way: detail sweeps"),
    shot("bar:61", F(PANEL, 0.1, 0.4, fill=0.9), "verse3", F("machine", 0.35, 0.2, fill=0.88), ease="inout", note="in to the panel"),
    shot("verse3", F("machine", -0.25, 0.14, fill=1), "T_LATCH - 1bar", F("machine", -0.6, 0.18, fill=0.8), ease="inout", note="the build: a slow push on the whole machine"),
    shot("T_LATCH - 1bar", F(DOOR, 0.5, 0.1, fill=0.9), "T_LATCH - 0.3", F("machine", -0.25, 0.14, fill=1), ease="inout", note="in to the door as the latch goes"),
    shot("T_LATCH - 0.3", F(DOOR, 0.5, 0.1, fill=0.9), orbit=-0.06, note="the latch breaks"),
    shot("T_SOCK - 0.5", F(DRUM, -0.35, 0.1, fill=0.6), note="the sock is thrown out"),
    shot("ready4", F("debris", 0.8, 0.28, fill=0.8), "climax", F("debris", -0.2, 0.12, fill=0.95), ease="inout", note="pulled back to the three-quarter view", portrait=TALLB),
    # --- 4. the climax
    shot("climax", F("debris", 0.8, 0.28), "climax + 0.7", F("debris", 0.8, 0.28, fill=0.8), ease="out", note="CHAINED EXPLOSIONS 2: fixed angle, held weightless", portrait=TALLB),
    shot("climax_orbit", F("debris", "-1.6", 0.55), "step4", ease="inout", note="CHAINED EXPLOSIONS 2: rising orbit", portrait=TALL),
    shot("step4", F("debris", "+0.0", 0.55), orbit=-0.11, note="stepped 1/5x: the hover glides, the frames step", portrait=TALL),
    shot("form4", F("debris", "-0.3", 0.36), "tour4", ease="inout", note="the cloud gathers into the exploded view", portrait=TALL),
    shot("tour4", T("drum", -0.8, 0.24), "climax + 9bar", ease="inout", note="dolly in to the drum"),
    shot("climax + 9bar", T("drum", "+0.0", 0.24), orbit=0.1, note="riding on the drum"),
    shot("climax + 9.75bar", T("blower", -0.35, 0.24), "climax + 11bar", ease="inout", note="along to the blower"),
    shot("climax + 11bar", T("blower", "+0.0", 0.24), orbit=0.1, note="riding on the blower"),
    shot("climax + 11.75bar", T("motor", -1.05, 0.2), "climax + 13bar", ease="inout", note="along to the motor"),
    shot("climax + 13bar", T("motor", "+0.0", 0.2), orbit=0.1, note="riding on the motor"),
    shot("climax + 13.5bar", T("burner", -0.7, 0.24), "tour4_end", ease="inout", note="along to the burner"),
    shot("tour4_end", "exp", "labels - 1b", ease="inout", note="back out to the exploded diagram", subject="burner"),
    shot("labels - 1b", {"preset": "exp", "yaw": "+0.18"}, "labels_end", ease="inout", note="THE DIAGRAM: callouts up, a slow drift"),
    shot("labels_end", {"preset": "exp", "yaw": "-0.18", "zoom": 0.95}, "outro", ease="inout", note="the diagram, drifting back"),
    shot("outro", F("machine", -0.7, 0.22, fill=0.9), "arm5 - 1bar", "exp", ease="inout", note="absorbed back, for good", subject="dryer"),
    shot("arm5 - 1bar", F("machine", -0.55, 0.18, fill=1), "end", ease="inout", note="the dryer, whole, at full detail")]

K = lambda t, v, e=None: {"t": t, "v": v, **({"ease": e} if e else {})}
S = lambda t, v: K(t, v, "step")
def chain_ts(x, shocks, slow=0.15, fast=1.7):          # slow, with a burst of speed on every shock
    out = [K(x + " - 0.05", 1), K(x + " + 0.1", 1), K(x + " + 0.4", slow, "out")]
    for s in shocks: out += [K(s + " - 0.08", slow), K(s + " + 0.05", fast, "out"), K(s + " + 0.3", fast), K(s + " + 0.62", slow)]
    return out
SH1 = ["chain1 + 2b", "chain1 + 1bar", "chain1 + 6b", "chain1 + 2bar"]
SH4 = ["climax + 2b", "climax + 1bar", "climax + 6b", "climax + 2bar"]
ts = [K("start", 1),
      # 1: a beat at speed, slow motion, a held breath while the camera keeps moving, and away
      K("drop1 - 0.05", 1), K("drop1 + 0.18", 1), K("drop1 + 0.55", 0.12, "out"), K("drop1 + 2.3", 0.12), K("drop1 + 2.7", 0), K("drop1 + 3.9", 0), K("drop1 + 4.7", 1, "in"),
      K("re1 - 0.05", 1), K("re1 + 0.3", 2.0), K("arm1 - 0.2", 2.0), K("arm1", 1),
      # 2: a tenth of the speed, stepped (below)
      K("blast2 - 0.05", 1), K("blast2 + 0.12", 1), K("step2", 0.1, "out"), K("step2_end", 0.1), K("step2_end + 0.5", 1.3, "in"), K("tour2", 1),
      K("re2 - 0.05", 1), K("re2 + 0.3", 2.0), K("arm2 - 0.2", 2.0), K("arm2", 1)] \
    + chain_ts("chain1", SH1) + [K("chain1 + 3bar", 0.15), K("chain1 + 3.3bar", 1.5, "in"), K("form3", 1.5), K("tour3", 1),
      K("re3 - 0.05", 1), K("re3 + 0.3", 2.0), K("arm3 - 0.2", 2.0), K("arm3", 1),
      K("verse3", 1), K("verse3 + 4bar", 1.35), K("climax - 1bar", 1.6), K("climax - 0.3", 1.6)] \
    + chain_ts("climax", SH4, 0.12, 1.8) + [K("keys4 + 2b", 0.12), K("keys4 + 1bar", 0.5), K("step4 - 0.1", 0.5), K("step4", 0.2), K("form4 - 0.1", 0.2), K("form4 + 0.3", 1.3, "in"), K("tour4", 1),
      K("outro - 0.05", 1), K("outro + 0.4", 1.2), K("arm5 - 0.2", 1.2), K("arm5", 1)]
steps = [{"range": ["step2", "step2_end"], "on": "8th"}, {"range": ["step4", "form4 - 0.1"], "on": "8th"}]
grav = [K("start", 1), S("blast2", 0.12), S("arm2", 1), S("chain1", 0), S("arm3", 1), S("climax", 0), S("arm5", 1)]
dens = [K("start", 1.3),
        # 1: the blast starts at full detail and loses it slowly, mid-explosion; back by the top of the hover
        K("drop1 + 0.45", 1.3), K("drop1 + 3.7", 0.4), K("drop1 + 4.9", 0.4), K("bar:12.5", 1.3),
        # 2: the same over the stepped blast
        K("blast2 + 0.5", 1.3), K("bar:17.75", 0.42), K("bar:18.5", 0.42), K("bar:19.75", 1.3),
        # the breakdown, from one fixed angle; then drop 2, from an orbit
        K("arm2 + 1b", 1.3), K("bar:31.5", 0.38), K("drop2 - 1b", 1.3),
        K("drop2 + 1b", 1.3), K("bar:34", 0.5), K("ready3 + 1b", 1.3),
        # chain 1: high, low, high, low, high, across the fixed angle and the orbit
        K("chain1 + 0.45", 1.3), K("chain1 + 1.25bar", 0.35), K("chain1 + 2.25bar", 1.3), K("chain1 + 3.2bar", 0.4), K("form3 + 1b", 1.3),
        # drop 3: sweeps on the whole machine, orbiting and fixed
        K("drop3", 1.3), K("bar:56", 0.45), K("bar:57", 1.3), K("bar:58", 0.45), K("bar:59", 1.3), K("bar:60", 0.5), K("bar:61", 1.3),
        # the climax
        K("climax + 0.5", 1.3), K("climax + 1.25bar", 0.35), K("climax + 2.5bar", 1.3), K("climax + 3.75bar", 0.35), K("climax + 5bar", 1.3), K("climax + 5.6bar", 0.5), K("form4 + 2b", 1.3),
        K("end", 1.3)]

# --- the rules: what each lane of the hit chart plays, by the state the machine is in
INTACT = [("start", "drop1 - 0.05"), ("arm1", "blast2 - 0.03"), ("arm2", "chain1 - 0.03"), ("arm3", "climax - 0.05"), ("arm5", "dim")]
FLIGHT = [("drop1 + 0.05", "bar:12"), ("blast2 + 0.05", "form2"), ("chain1 + 0.05", "form3"), ("climax + 0.05", "form4")]
SPRUNG = [("bar:12", "re1"), ("form2 + 2b", "re2"), ("form3 + 2b", "re3"), ("form4 + 2b", "outro")]
TOURS = [("tour2", "bar:24", "drum"), ("bar:24", "bar:26", "motor"), ("bar:26", "tour2_end", "burner"), ("tour3", "bar:42", "blower"), ("bar:42", "tour3_end", "cloth0"),
         ("tour4", "climax + 9.75bar", "drum"), ("climax + 9.75bar", "climax + 11.75bar", "blower"), ("climax + 11.75bar", "climax + 13.5bar", "motor"), ("climax + 13.5bar", "tour4_end", "burner")]
rules = []
A = lambda type, **k: dict(type=type, **k)
def R(windows, lane, trig, *actions):
    for w in windows:
        for act in actions: rules.append({"range": [w[0], w[1]], "trigger": {"source": "hit_chart." + lane, **trig}, "action": act})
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
R([("verse3", "climax - 1")], "snare", {"min_vel": 0.8, "cooldown": "1bar"}, A("screw"))
# in the air: lights and glows on the hits; the camera's move is its own
R(FLIGHT, "kick", kick, A("light_pulse", light="core", amount=1.4, decay=0.25))
R(FLIGHT, "snare", snare, A("light_pulse", light="strobe", amount=0.8, decay=0.1), A("highlight_group", group="cabinet", amount=0.5, decay=0.18))
R(FLIGHT, "hihat", hat, A("highlight_group", group="fasteners", chase=4, width=6, decay=0.3))
R(FLIGHT, "perc_stab", stab, A("highlight_group", group=["burner", "blower", "motor"], amount=0.9, decay=0.2))
R(FLIGHT, "vocal_chop", vox, A("highlight_group", group=["harness", "drum"], amount=0.7, decay=0.26))
# the chains: a further explosion on every other kick (kick, clap, kick, clap), then lighter ones on the keys
R([("chain1 + 2b - 0.06", "chain1 + 2bar + 0.1"), ("climax + 2b - 0.06", "climax + 2bar + 0.1")], "kick", {"min_vel": 0.3, "cooldown": "1.9b"}, A("shock", power=1.0, sensitivity=0),
  A("light_pulse", light="strobe", amount=0.6, decay=0.14), A("fov_kick", amount=1.08, attack=0, decay=0.35))
R([("keys4", "step4 - 1b")], "perc_stab", {"min_vel": 0.45, "cooldown": "1b"}, A("shock", power=0.4, sensitivity=0, spin=0.3), A("light_pulse", light="core", amount=1.6, decay=0.3))
R([("chain1 + 2.5bar", "form3 - 2b")], "snare", {"min_vel": 0.5, "cooldown": "1.9b"}, A("shock", power=0.45, sensitivity=0, spin=0.3))
# the exploded view, alive: fields, sweeps, glows
R(SPRUNG, "kick", kick, A("force_field_pulse", field="radial_pulse", amount=1.0), A("light_pulse", light="core", amount=1.3, decay=0.2))
R(SPRUNG, "snare", snare, A("light_pulse", light="strobe", amount=0.8, decay=0.1), A("highlight_group", group=["cabinet", "burner"], amount=0.55, decay=0.16))
R(SPRUNG, "hihat", hat, A("highlight_group", group="fasteners", chase=4, width=6, decay=0.3), A("force_field_pulse", field="orbital_swirl", amount=1.2, hold=0.1, decay=0.3), A("group_impulse", group=["fasteners", "laundry"], kind="rattle", amount=0.4))
R(SPRUNG, "bass_note", bass, A("group_impulse", group=["drum", "motor", "blower"], kind="spin", amount=5), A("force_field_pulse", field="vertical_wave", amount=0.6, hold=0.08, decay=0.22), A("light_pulse", light="core", amount=0.5, decay=0.25))
R(SPRUNG, "vocal_chop", vox, A("highlight_group", group=["harness", "drum"], amount=0.8, decay=0.26), A("light_pulse", light="azimuth", amount=0.6, alternate=True, attack=0.05, decay=0.6))
R(SPRUNG, "perc_stab", stab, A("highlight_group", group=["burner", "blower"], amount=1, decay=0.2))
# on a tour the part the camera is riding on lights up with the kick, so there is no doubt what the shot is of
for a, b, part in TOURS: rules.append({"range": [a, b], "trigger": {"source": "hit_chart.kick", **kick}, "action": A("highlight_part", part=part, amount=0.9, decay=0.3)})
def G(windows, src, trig, *actions):
    for a, b in windows:
        for act in actions: rules.append({"range": [a, b], "trigger": {"source": src, **trig}, "action": act})
for x in ["drop1", "blast2", "chain1", "climax"]:
    G([(x + " - 0.02", x + " + 0.02")], "grid.downbeats", {}, A("invert_flash", frames=3 if x == "climax" else 2), A("glitch_pulse", amount=0.8, hold=0.06, decay=0.25))

script = {
    "version": 3, "title": "VOGUE / dryer, final cut v3",
    "notes": "Generated by scripts/gen_final_cut_v3.py for Dryer_Vogue-audiosample (129 BPM, 188 s, one bar = 1.86 s) and its hit chart. Every shot frames a subject or tracks a part, so the same script fits 1280x720 and 720x1280. A reassemble needs about 7 seconds of the parts' own time before the rearm that follows it (two bars at timeScale 2).",
    "phases": {"T_RUN": 3.0}, "markers": M,
    "hud": {"mode": "labels_only", "labels": [{"range": ["labels", "labels_end"], "fade": 0.8, "parts": ["top", "drum", "door", "belt", "motor", "blower", "burner", "valve", "harness", "cloth0"]}]},
    "floor": {"grid": False, "scorch": False, "ring": False}, "framing": {"margin": 0.08},
    "events": events, "camera": camera,
    "tracks": {"timeScale": {"keys": ts, "step": steps}, "gravity": {"keys": grav}, "asciiDensity": {"interp": "log", "keys": dens},
        "contrast": {"pivot": 0.2, "keys": [K("start", 1.08), K("drop1", 1.2), K("re1", 1.1), K("arm2", 1.08), K("chain1", 1.25), K("form3", 1.12), K("break2", 1.3), K("drop3", 1.15), K("climax - 0.1", 1.2), K("climax + 0.1", 1.4), K("form4", 1.15), K("break3", 1.05), K("end", 1.05)]},
        "tintAmount": {"keys": [K("start", 0), K("climax - 2bar", 0), K("climax - 0.1", 0.4, "in"), K("climax + 2bar", 0.45), K("step4", 0.2), K("form4", 0), K("break3", 0), K("labels", 0.22), K("labels_end", 0.22), K("outro", 0)]},
        "fade": {"keys": [K("dim", 1), K("end - 0.15", 0, "in")]}},
    "tint": {"keys": [{"t": "start", "color": "amber"}, {"t": "climax + 0.5", "color": "red"}, {"t": "form4", "color": "red"}, {"t": "break3", "color": "cyan"}]},
    "lights": {
        "key": {"intensity": {"keys": [K("start", 1.15), K("dim", 1.15), K("end - 0.3", 0.1)]},
                "orbit": [{"range": ["start", "drop1"], "speed": 0.35}, {"range": ["form2", "re2"], "speed": 0.9}, {"range": ["arm2", "chain1"], "speed": 0.6}, {"range": ["form3", "re3"], "speed": 0.9},
                          {"range": ["break2", "drop3"], "speed": 0.45}, {"range": ["verse3", "climax"], "speed": 0.7}, {"range": ["form4", "outro"], "speed": 0.6}, {"range": ["outro", "end"], "speed": 0.25}]},
        "rim": {"intensity": {"keys": [K("start", 0.9), K("drop1", 0.6), K("arm2", 1.0), K("chain1", 0.7), K("break2", 1.6), K("drop3", 1.0), K("climax", 0.6), K("form4", 1.0), K("dim", 0.9), K("end - 0.3", 0)],
                              "lfo": [{"range": ["form2 + 1bar", "re2"], "period": "2bar", "min": 0.5, "max": 1.6, "fade": 1.0}, {"range": ["form4 + 1bar", "outro"], "period": "2bar", "min": 0.5, "max": 1.6, "fade": 1.0}]}},
        "core": {"at": "drum", "radius": 16, "bass": 0.45, "vocals": 0.25, "blast": 2.0, "glow": 0.28}, "strobe": {"ambient": 0.4}},
    "fields": {"radial_pulse": {"reach": 13, "gain": 1000},
               "orbital_swirl": {"group": "fasteners", "speed": 0.8, "strength": {"keys": [K("labels - 1b", 0), K("labels + 1b", 0.35), K("labels_end - 1b", 0.35), K("labels_end", 0)]}},
               "vertical_wave": {"amp": 4.5, "wavelength": 64, "speed": 6.75}},
    "rules": rules, "mods": {"sway": {"amount": 0.03}, "shimmer": False, "faults": False}}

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
