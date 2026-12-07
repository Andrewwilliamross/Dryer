import { sm } from './math.js';

// Phase timestamps of the default 50-second lifecycle, in seconds. An external driver may replace them
// through SignalBus.setTimeline(); everything reads this one object.
export const TL = {
  T_RUN: 2.5,    // self test ends, drum up to speed
  T_FAIL: 13,    // failure cascade begins
  T_LATCH: 17.2, // door latch joint breaks
  T_SOCK: 18.6,  // the sock leaves
  T_BOOM: 21,    // all structural constraints release, blast
  T_LAB: 26.4,   // parts settled, callouts appear
  T_TOUR: 32,    // camera inspection pass
  T_RE: 44,      // reassembly
  T_END: 50,     // loop
};
export const FPS = 60;
export const DT = 1 / FPS;

export const PHASE_NAMES = ['POWER-ON SELF TEST', 'ACCELERATED LIFE TEST', 'FAILURE CASCADE', 'RAPID UNSCHEDULED DISASSEMBLY', 'EXPLODED VIEW / INSPECTION', 'REASSEMBLY'];
export const phaseOf = (t) => (t < TL.T_RUN ? 0 : t < TL.T_FAIL ? 1 : t < TL.T_BOOM ? 2 : t < TL.T_LAB ? 3 : t < TL.T_RE ? 4 : 5);

// Wear of the machine, 0..1, used by the default driver as the `stress` channel, and by the screws as the load
// each one gives way at. It is read off the scripted timeline: a hands-on driver that has moved the live
// timestamps in TL hands the scripted ones over with scriptTimeline(), and takes them back with no argument.
let script = TL;
export const scriptTimeline = (tl) => { script = tl || TL; };
export const wear = (t) => (t < script.T_RUN ? 0 : t < script.T_BOOM
  ? 0.2 * sm(script.T_RUN, script.T_FAIL, t) + 0.8 * Math.pow(sm(script.T_FAIL, script.T_BOOM, t), 1.5) : 1);
