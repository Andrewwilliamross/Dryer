// Named groups of parts, so a rule can address "the fasteners" or "the burner" instead of the whole machine.
//
//   cabinet    the shell: base pan, sides, back, top plate, control panel, front cover, door seal, door
//   drum       the drum and what carries it: bulkheads, belt, rollers, lint filter, heater duct
//   motor      the drive motor, its rotor and the idler
//   blower     the blower wheel, its housing and the exhaust duct
//   burner     burner, gas valve, combustion funnel, gas pipe
//   fasteners  the 24 cabinet screws, in the order a chase runs round them
//   laundry    four towels and the sock
//   harness    the wire harness
//
// A group spec is a group name, a part name ("top", "screw7"), "all", or a list of any of those. The names are
// fixed, so a script can be checked against them before there is a machine to look at.
const seq = (prefix, n) => Array.from({ length: n }, (_, i) => prefix + i);

export const GROUPS = {
  cabinet: ['base', 'sideL', 'sideR', 'back', 'top', 'panel', 'cover', 'gasket', 'door'],
  drum: ['drum', 'bulkF', 'bulkR', 'belt', 'lint', 'ductR', 'rollFL', 'rollFR', 'rollRL', 'rollRR'],
  motor: ['motor', 'rotor', 'idler'],
  blower: ['blower', 'housing', 'exhaust'],
  burner: ['burner', 'valve', 'funnel', 'pipe'],
  fasteners: seq('screw', 24),
  laundry: seq('cloth', 5),
  harness: ['harness'],
};
export const GROUP_NAMES = Object.keys(GROUPS);
const GROUP_OF = {};
for (const g in GROUPS) for (const n of GROUPS[g]) GROUP_OF[n] = g;
export const PART_NAMES = Object.keys(GROUP_OF);

// part names for a spec, in order, without repeats; null when the spec names nothing that exists
export function groupParts(spec) {
  const out = [], add = (n) => { if (!out.includes(n)) out.push(n); };
  for (const s of Array.isArray(spec) ? spec : [spec]) {
    if (s === 'all' || s === '*') PART_NAMES.forEach(add);
    else if (GROUPS[s]) GROUPS[s].forEach(add);
    else if (GROUP_OF[s]) add(s);
    else return null;
  }
  return out;
}
export const groupOf = (name) => GROUP_OF[name] || null;
// the same, for a list that is meant part by part: where a name is both a part and a group ("drum", "motor",
// "blower", "burner", "harness"), it is the one part
export function partNames(spec) {
  const out = [];
  for (const s of Array.isArray(spec) ? spec : [spec]) { const l = GROUP_OF[s] ? [s] : groupParts(s); if (!l) return null; for (const n of l) if (!out.includes(n)) out.push(n); }
  return out;
}

// stamp every part with its group, and index the machine by group
export function tagGroups(machine) {
  machine.groups = {};
  for (const g of GROUP_NAMES) machine.groups[g] = GROUPS[g].map((n) => machine.byName[n]).filter(Boolean);
  for (const p of machine.parts) p.set = GROUP_OF[p.name] || (p.follow ? GROUP_OF[p.follow.name] : null);
  return machine;
}
// the parts (rigid bodies only) a spec names on this machine
export function resolveParts(machine, spec) {
  const names = groupParts(spec);
  return names ? names.map((n) => machine.byName[n]).filter((p) => p && !p.follow) : [];
}
