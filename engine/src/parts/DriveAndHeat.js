// Drive motor and rotor, blower wheel and housing, exhaust duct, idler, gas valve, burner, combustion funnel,
// gas pipe and the wire harness.
import { TAU, PI, hash, sh, I, T, RX, RY, RZ, mul } from '../core/math.js';
import { DIM } from './MeshFactory.js';
const { sin, cos, abs, min, max } = Math;
const { HX, HZ, AX, DR, ML, BELT_Z, MOT } = DIM;

export function buildDriveAndHeat(reg) {
reg.part('motor',{home:[MOT[0],MOT[1],-0.5],ex:[0,ML,0],mat:0.4,label:'M-16 DRIVE MOTOR 1/3 HP',sl:'DRIVE MOTOR'},mb=>{
  mb.lathe([[0.5,3.3],[1.3,3.3],[2.3,2.7],[2.6,2.5],[2.6,1.3],[2.78,1.3],[2.78,-1.3],[2.6,-1.3],[2.6,-2.5],[2.3,-2.7],[1.3,-3.3],[0.5,-3.3]],24,0,TAU,0.4);
  mb.box(-2.9,-3.3,-2.2,2.9,-2.3,2.2);mb.box(1.3,1.9,-1.2,3.2,3.3,1.2);
  for(let k=0;k<9;k++)mb.circ(0,0,-1.2+k*0.3,2.84,0.42,20);
  mb.at(mul(T(-1.9,2.6,0),RX(0))).lathe([[0,-1.5],[0.75,-1.5],[0.75,1.5],[0,1.5]],10);mb.at();
  for(const z of[-2.6,2.6]){mb.circ(0,0,z,2.66,0.6,20);for(let k=0;k<4;k++){const a=k*TAU/4+0.78;mb.line([2.7*cos(a),2.7*sin(a),z-0.25],[2.7*cos(a),2.7*sin(a),z+0.25],0.9)}}
  mb.rect(1.5,2.2,3.0,3.1,1.25,0.6);for(let k=0;k<3;k++)mb.line([1.7+k*0.45,2.4,1.25],[1.7+k*0.45,2.9,1.25],0.7);
  for(const x of[-2.4,2.4])for(const z of[-1.6,1.6])mb.circ(x,-2.28,z,0.22,0.7,6);
  for(let k=0;k<8;k++){const a=k/8*TAU;mb.line([1.5*cos(a),1.5*sin(a),3.25],[2.2*cos(a),2.2*sin(a),2.82],0.55);mb.line([1.5*cos(a),1.5*sin(a),-3.25],[2.2*cos(a),2.2*sin(a),-2.82],0.55)}});
reg.part('rotor',{home:[MOT[0],MOT[1],-0.5],ex:[0,ML,0],axleTo:'motor',mat:0.55,spin:'motor',round:true},mb=>{
  mb.lathe([[0.32,6.6],[0.32,-5.2]],8);
  mb.lathe([[0.32,-3.5],[0.85,-3.5],[0.6,-3.8],[0.6,-4.2],[0.85,-4.5],[0.32,-4.5]],12);
  mb.fins(7,0.5,1.9,3.6,4.3,0.5);
  mb.line([0.34,0,6.6],[0.34,0,4.4],0.9)});
reg.part('blower',{home:[MOT[0],MOT[1],8.6],ex:[0,ML,10],mat:0.44,spin:'motor',round:true,label:'M-17 BLOWER WHEEL',sl:'BLOWER WHEEL'},mb=>{
  mb.fins(26,2.5,3.6,-1.2,1.2,0.22);
  mb.lathe([[0.3,-0.2],[0.9,-0.6],[0.9,-1.2],[3.6,-1.2]],26);mb.lathe([[2.5,1.2],[3.6,1.2]],26)});
reg.part('housing',{home:[MOT[0],MOT[1],8.6],ex:[0,ML,22],mat:0.4,label:'M-18 BLOWER HOUSING',sl:'BLOWER HOUSING'},mb=>{
  mb.lathe([[4.2,-1.7],[4.2,1.7],[2.3,1.7]],30,-0.7,3.7);
  for(const z of[-1.75,1.75]){mb.circ(0,0,z,4.26,0.55,30,-0.7,3.7)}
  for(let k=0;k<7;k++){const a=-0.5+k*0.68;mb.line([4.26*cos(a),4.26*sin(a),-1.7],[4.26*cos(a),4.26*sin(a),1.7],0.5);mb.circ(4.5*cos(a),4.5*sin(a),1.75,0.2,0.7,6)}
  mb.circ(0,0,1.76,3.0,0.45,24);
  mb.box(-7.4,-2.7,-1.7,-3.4,0.7,1.7);
  mb.at(mul(T(1.5,3.9,1.75),I())).lathe([[0.6,0],[0.6,0.35],[0,0.35]],10);mb.at()});
reg.part('exhaust',{home:[-10.7,3.4,-2],ex:[-8,ML,-16],mat:0.5,label:'M-19 EXHAUST DUCT 4 IN',sl:'EXHAUST DUCT'},mb=>{
  mb.lathe([[1.9,10.5],[1.9,-13.2]],20);
  for(let z=10.4;z>-13.3;z-=1.18)mb.circ(0,0,z,1.97,0.5,18);
  mb.line([1.97,0,10.5],[1.97,0,-13.2],0.6)});
reg.part('idler',{home:[-1.2,3.4,BELT_Z],ex:[4,ML,-12],mat:0.4,label:'M-20 IDLER PULLEY + SPRING',sl:'IDLER PULLEY'},mb=>{
  mb.lathe([[0.25,0.32],[0.9,0.32],[0.75,0],[0.9,-0.32],[0.25,-0.32]],14);
  mb.at(RZ(-0.45)).box(0,-0.25,-0.15,3.8,0.25,0.15);mb.at();
  const pts=[];for(let i=0;i<=12;i++)pts.push([3.2+i*0.16,-1.5-i*0.07+(i%2?0.28:-0.28),0]);
  mb.poly(pts,false,0.85)});
reg.part('valve',{home:[8.2,3.4,9.4],ex:[7,ML,16],mat:0.44,label:'G-21 GAS VALVE / DUAL COIL',sl:'GAS VALVE'},mb=>{
  mb.box(-1.7,-1.2,-1.5,1.7,0.9,1.5);mb.box(-2.0,-2.1,-1.0,2.0,-1.2,1.0);
  for(const x of[-0.8,0.8]){mb.at(mul(T(x,0.9,0),RX(-PI/2))).lathe([[0,1.7],[0.7,1.7],[0.7,0]],12)}
  mb.at(mul(T(1.7,0,0),RY(PI/2))).lathe([[0.6,0],[0.6,0.5],[0,0.5]],10);mb.at();
  mb.line([-0.8,2.62,0],[-0.8,3.3,-0.6],0.8).line([0.8,2.62,0],[0.8,3.3,-0.6],0.8);
  mb.rect(-1.3,-0.8,1.3,0.5,1.52,0.55);for(let k=0;k<3;k++)mb.line([-1.0,0.2-k*0.35,1.52],[1.0-k*0.4,0.2-k*0.35,1.52],0.4);
  mb.circ(0,-0.2,-1.52,0.6,0.7,10);for(const x of[-1.4,1.4])for(const y of[-0.9,0.6])mb.circ(x,y,1.52,0.14,0.7,5);
  for(const x of[-0.8,0.8])for(let k=0;k<4;k++){const y=1.2+k*0.36;mb.poly([[x-0.72,y,0],[x,y,0.72],[x+0.72,y,0],[x,y,-0.72]],true,0.45)}});
reg.part('burner',{home:[8.2,4.2,5.5],ex:[7,ML,5],mat:0.46,label:'G-22 BURNER / IGNITER',sl:'BURNER'},mb=>{
  mb.lathe([[0.55,2.4],[0.45,0.8],[0.85,-1.4],[0.85,-2.6]],12);
  mb.box(1.0,-0.5,-3.6,1.5,0.5,-1.4);mb.box(-1.5,-0.4,-3.4,-1.1,0.4,-2.2);mb.box(-1.6,-1.7,-2.8,1.6,-1.4,1.5);
  mb.poly([[1.25,0.5,-1.6],[1.6,1.4,-0.6],[2.2,1.6,0.8]],false,0.8)});
reg.part('funnel',{home:[8.2,4.2,-3.2],ex:[7,ML,-8],mat:0.48,label:'G-23 COMBUSTION FUNNEL',sl:'FUNNEL'},mb=>{
  mb.lathe([[1.5,6.2],[1.75,5.9],[2.7,-7.6],[2.7,-8.2]],24);
  mb.at(mul(T(0,2.35,-3),RX(-PI/2))).lathe([[0.8,0],[0.8,0.4],[0,0.4]],12);mb.at();
  mb.circ(0,0,5.9,1.8,0.55,18).circ(0,0,-7.6,2.76,0.55,18);
  for(let k=0;k<4;k++){const z=3.5-k*3,r=1.75+(5.9-z)*0.0704+0.05;mb.circ(0,0,z,r,0.4,18)}
  for(let k=0;k<8;k++){const a=k*TAU/8;mb.line([1.8*cos(a),1.8*sin(a),5.6],[1.95*cos(a),1.95*sin(a),4.0],0.5)}
  for(let k=0;k<6;k++){const a=k*TAU/6;mb.line([0,0,6.1],[1.4*cos(a),1.4*sin(a),6.1],0.6)}});
reg.part('pipe',{home:[11.9,2.2,0],ex:[14,ML-1,-4],mat:0.5,label:'G-24 GAS SUPPLY PIPE',sl:'GAS PIPE'},mb=>{
  mb.tube([[-2.2,1.0,9.4],[-0.5,1.0,9.4],[0,0.8,9.0],[0,0.2,8.2],[0,0,7],[0,0,-15.2]],0.38,8);
  mb.at(T(0,0,-13)).lathe([[0.66,0.6],[0.66,-0.6]],6);mb.at()});
reg.part('harness',{home:[11,20,6],ex:(L,pt)=>pt?[22,10,30]:[-34,2,34],exRot:[0,0.5,0],mat:0.5,label:'E-25 WIRE HARNESS',sl:'WIRE HARNESS'},mb=>{
  mb.at(T(-11,-20,-6));
  const W=[[[5,33.5,14.6],[11,33,13.5],[12.6,31,11],[12.7,24,10.5],[12.7,12,9],[12.4,7,9.5],[9.6,5.6,9.6]],
    [[12.7,12,9],[12.6,8,4],[10.5,6.3,3],[9.4,4.4,3.2]],[[12.7,24,10.5],[12.2,23,14.3],[10.8,22.5,14.8]],
    [[12.6,8,4],[11,2,0],[4,1.8,-1],[-1.5,6.2,-0.5]],[[12.6,8,4],[12.5,7,-6],[8.2,6.6,-6.2]],[[5,33.5,14.6],[0,33.2,14],[-8,33,13.5]]];
  for(const w of W){mb.poly(w,false,0.9);mb.poly(w.map(p=>[p[0]+0.18,p[1]+0.15,p[2]-0.18]),false,0.6);
    const e=w[w.length-1];mb.box(e[0]-0.4,e[1]-0.3,e[2]-0.4,e[0]+0.4,e[1]+0.3,e[2]+0.4)}
  for(const y of[28,20,14])mb.box(12.4,y-0.25,10.1-(28-y)*0.06,13.1,y+0.25,10.9-(28-y)*0.06)});
}
