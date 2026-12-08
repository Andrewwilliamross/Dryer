// Assembles the whole machine: one registry, part ids in the reference order.
import { PartRegistry } from './MeshFactory.js';
import { buildCabinet } from './Cabinet.js';
import { buildDrumAssembly } from './DrumAssembly.js';
import { buildDriveAndHeat } from './DriveAndHeat.js';
import { buildLoadAndFasteners } from './LoadAndFasteners.js';
import { tagGroups } from './Groups.js';

export function buildMachine() {
  const reg = new PartRegistry();
  buildCabinet(reg);
  buildDrumAssembly(reg);
  buildDriveAndHeat(reg);
  const screwCount = buildLoadAndFasteners(reg);
  return tagGroups({ parts: reg.parts, byName: reg.byName, screwCount });
}
