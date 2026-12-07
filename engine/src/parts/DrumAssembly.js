// Front and rear bulkheads, lint filter, drum with baffles, drive belt, heater riser duct and the four drum rollers.
import { TAU, PI, hash, sh, I, T, RX, RY, RZ, mul } from '../core/math.js';
import { DIM } from './MeshFactory.js';
const { sin, cos, abs, min, max } = Math;
const { HX, HZ, AX, DR, ML, BELT_Z, MOT } = DIM;

export function buildDrumAssembly(reg) {
reg.part('bulkF',{home:[0,AX,12.2],ex:L=>[0,L,24],mat:0.5,label:'D-09 FRONT BULKHEAD',sl:'FRONT BULKHEAD'},mb=>{
  mb.lathe([[8.4,1.3],[8.6,0.2],[9.4,0],[11.8,0],[12.2,-0.4],[12.2,-1.4]],56);
  mb.box(-7,-13.4,-2.6,-1,-8.9,1.4);
  mb.circ(0,0,0.32,8.95,0.85,10,4.45,4.95).circ(0,0,0.32,9.2,0.85,10,4.45,4.95);
  mb.box(5.6,6.4,0.05,7.0,7.5,0.9)});
reg.part('lint',{home:[0,11.3,13.5],ex:L=>[0,L+17,26],exRot:[0.5,0,0],mat:0.45,label:'D-10 LINT FILTER',sl:'LINT FILTER'},mb=>{
  mb.box(-4.6,-0.3,-1.1,4.6,0.3,1.1);mb.box(-1.2,0.3,0.4,1.2,0.8,0.9);
  for(const y of[0.4,-0.4]){for(let k=0;k<12;k++)mb.line([-4.2+k*0.76,y,-0.9],[-4.2+k*0.76,y,0.9],0.55);for(const z of[-0.5,0,0.5])mb.line([-4.4,y,z],[4.4,y,z],0.45)}});
reg.part('drum',{home:[0,AX,0],ex:L=>[0,L,0],mat:0.52,spin:'drum',round:true,label:'D-11 DRUM + BAFFLES',sl:'DRUM'},mb=>{
  mb.lathe([[9.3,11.2],[DR,10.9],[DR,7.1],[DR+0.3,6.7],[DR+0.3,6.0],[DR,5.6],[DR,-5.6],[DR+0.3,-6.0],[DR+0.3,-6.7],[DR,-7.1],[DR,-10.9],[10.3,-11.2]],56,0,TAU,0.3);
  for(let k=0;k<3;k++){mb.at(RZ(k*TAU/3+0.4));mb.box(-1.0,8.3,-8.6,1.0,DR-0.1,8.6)}
  mb.at();
  mb.line([(DR+0.12)*cos(1.5),(DR+0.12)*sin(1.5),-10.8],[(DR+0.12)*cos(1.5),(DR+0.12)*sin(1.5),10.8],0.7);
  for(let k=0;k<18;k++){const a=k/18*TAU+0.1;for(const r of[DR+0.12,DR-0.14])for(const z of[-3.2,0,3.2])mb.line([r*cos(a),r*sin(a),z-0.8],[r*cos(a),r*sin(a),z+0.8],r>DR?0.5:0.4)}});
reg.part('belt',{home:[0,AX,BELT_Z],ex:L=>[0,L,-13.5],mat:0.14,edge:0.9,label:'D-12 DRIVE BELT',sl:'DRIVE BELT'},mb=>{
  const cx=MOT[0],cy=MOT[1]-AX,R=DR+0.2,r=0.8,d=Math.hypot(cx,cy),be=Math.atan2(cy,cx),al=Math.acos((R-r)/d),path=[];
  for(let i=0;i<=72;i++){const a=be+al+(TAU-2*al)*i/72;path.push([R*cos(a),R*sin(a)])}
  for(let i=0;i<=8;i++){const a=be-al+2*al*i/8;path.push([cx+r*cos(a),cy+r*sin(a)])}
  mb.ribbon(path,-0.35,0.35)});
reg.part('bulkR',{home:[0,AX,-11.7],ex:L=>[0,L,-18.3],mat:0.46,label:'D-13 REAR BULKHEAD',sl:'REAR BULKHEAD'},mb=>{
  mb.lathe([[0,0],[1.2,0],[1.4,0.35],[2.4,0.35],[2.6,0],[10.8,0],[11.2,0.6],[12.2,0.6],[12.4,-0.7]],56);
  for(const z of[0.13,-0.13])for(let r=4.2;r<9.8;r+=0.9){const st=1.0/r;for(let a=3.55;a<5.9;a+=st)mb.line([r*cos(a),r*sin(a),z],[r*cos(a+st*0.35),r*sin(a+st*0.35),z],0.6)}
  mb.circ(0,0,0.13,3.4,0.45).circ(0,0,0.13,10.2,0.4,40)});
reg.part('ductR',{home:[4.2,12.5,-13.4],ex:L=>[0,L,-26.6],mat:0.42,label:'D-14 HEATER RISER DUCT',sl:'HEATER DUCT'},mb=>{
  mb.box(-4.5,-9.5,-0.9,4.8,5.5,0.9);
  for(const z of[-1.0,1.0])for(let k=0;k<5;k++)mb.line([-4,-7.5+k*3,z],[4.3,-7.5+k*3,z],0.5)});
[['rollFL',-7.5,10.2,1],['rollFR',7.5,10.2,0],['rollRL',-7.5,-10.2,0],['rollRR',7.5,-10.2,0]].forEach(r=>{
  reg.part(r[0],{home:[r[1],9.15,r[2]],ex:L=>[r[1]*0.35,L-5,r[2]>0?9:-12],mat:0.36,spin:'roller',round:true,label:r[3]?'D-15 DRUM ROLLER (x4)':null,sl:'DRUM ROLLER'},mb=>{
    mb.lathe([[0.3,0.5],[0.5,0.45],[1.2,0.45],[1.5,0.35],[1.5,-0.35],[1.2,-0.45],[0.3,-0.5]],16);
    mb.lathe([[0.28,1.3],[0.28,-1.3]],8);
    for(const z of[0.47,-0.47])for(let k=0;k<3;k++){const a=k*TAU/3;mb.line([0.5*cos(a),0.5*sin(a),z],[1.2*cos(a),1.2*sin(a),z],0.75)}})});
}
