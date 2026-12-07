// The load (four towels and one sock) and the cabinet screws.
import { TAU, PI, hash, sh, I, T, RX, RY, RZ, mul } from '../core/math.js';
import { DIM } from './MeshFactory.js';
const { sin, cos, abs, min, max } = Math;
const { HX, HZ, AX, DR, ML, BELT_Z, MOT } = DIM;

export function buildLoadAndFasteners(reg) {
// the load: four towels and one sock
for(let i=0;i<5;i++)reg.part('cloth'+i,{home:[0,AX,0],ex:[0,0,0],tgt:(L,pt)=>pt?[-36+i*4,1.7,50+(i%2)*7]:[-20+i*5,1.7,62+(i%2)*6],exRot:[0,i*1.3,0],mat:0.34+0.06*(i%3),edge:0.7,cloth:i,
  label:i===0?'X-26 SOCK (MATE NOT FOUND)':null,sl:'SOCK'},mb=>{
  if(i===0)mb.blob(1.0,2.2,0.9,31);else mb.blob(2.4-0.2*i,1.5+0.15*i,2.0,i*40)});
// fasteners
const SCR = [];
for(const x of[-12.5,12.5])for(const y of[10.5,-4,-17.5])SCR.push(['cover',[x,y,0.3],[0,0,1]]);
for(const x of[-12.5,12.5])for(const z of[-13.5,13.5])SCR.push(['top',[x,0.4,z],[0,1,0]]);
for(const x of[-12.5,0,12.5])for(const y of[-16.5,16.5])SCR.push(['back',[x,y,-0.3],[0,0,-1]]);
for(const y of[-15,15])for(const z of[-13,13]){SCR.push(['sideL',[-0.3,y,z],[-1,0,0]]);SCR.push(['sideR',[0.3,y,z],[1,0,0]])}
SCR.forEach((s,i)=>{const pn=reg.byName[s[0]],o=s[2],h=[pn.home[0]+s[1][0],pn.home[1]+s[1][1],pn.home[2]+s[1][2]];
  const R=o[2]>0?I():o[2]<0?RY(PI):o[1]>0?RX(-PI/2):RY(o[0]>0?PI/2:-PI/2);
  reg.part('screw'+i,{home:h,scl:s[1],out:o,panel:s[0],mat:0.7,edge:0.9,screw:1,
    pop:14.2+6.6*hash(i*3.7+0.4),pv:[o[0]*13+sh(i+50)*4,o[1]*10+7+hash(i+60)*6,o[2]*13+sh(i+70)*4]},mb=>{
    mb.at(R).lathe([[0,0.3],[0.5,0.3],[0.5,0],[0.2,0],[0.2,-1.5]],8)})});

  return SCR.length;
}
