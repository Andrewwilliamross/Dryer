// Base pan, cabinet panels, top plate, control panel, front cover, door seal, door and its glass.
import { TAU, PI, hash, sh, I, T, RX, RY, RZ, mul } from '../core/math.js';
import { DIM } from './MeshFactory.js';
const { sin, cos, abs, min, max } = Math;
const { HX, HZ, AX, DR, ML, BELT_Z, MOT } = DIM;

export function buildCabinet(reg) {
function stadium(mb,x,zc,y0,y1,hw,l){const pts=[];
  for(let i=0;i<=10;i++){const a=i/10*PI;pts.push([x,y1-hw+hw*sin(a),zc+hw*cos(a)])}
  for(let i=0;i<=10;i++){const a=PI+i/10*PI;pts.push([x,y0+hw+hw*sin(a),zc+hw*cos(a)])}
  mb.poly(pts,true,l)}

reg.part('base',{home:[0,1,0],ex:[0,0,0],mat:0.42,label:'C-08 BASE PAN / LEVELING LEGS',sl:'BASE PAN'},mb=>{
  mb.box(-13.3,-0.3,-14.8,13.3,0.3,14.8);
  mb.box(-13.3,0.3,-14.8,13.3,1.6,-14.4);mb.box(-13.3,0.3,14.4,13.3,1.6,14.8);
  for(const x of[-9,0,9])mb.line([x,0.36,-14],[x,0.36,14],0.5);
  const fl=(pts,l)=>mb.poly(pts.map(p=>[p[0],0.36,p[1]]),true,l);
  fl([[-8.6,-4.6],[-0.4,-4.6],[-0.4,3.6],[-8.6,3.6]],0.6);fl([[5.6,-12],[10.8,-12],[10.8,11.5],[5.6,11.5]],0.45);
  fl([[-12.6,-13],[-8.8,-13],[-8.8,10],[-12.6,10]],0.4);
  for(const z of[-10,-5,5,10])for(const x of[-2.5,2.5]){mb.line([x-0.5,0.36,z],[x+0.5,0.36,z],0.5);mb.line([x,0.36,z-0.5],[x,0.36,z+0.5],0.5)}
  mb.line([-13,0.36,-14.5],[-9.5,0.36,-11],0.35).line([13,0.36,-14.5],[9.5,0.36,-11],0.35).line([-13,0.36,14.5],[-9.5,0.36,11],0.35).line([13,0.36,14.5],[9.5,0.36,11],0.35);
  for(const x of[-11.5,11.5])for(const z of[-12.5,12.5])mb.at(mul(T(x,-1,z),RX(-PI/2))).lathe([[0,0],[1.0,0],[1.0,0.22],[0.4,0.3],[0.4,0.75]],10);
  mb.at()});
reg.part('sideL',{home:[-HX,19,0],ex:(L,pt)=>pt?[5.5,0,-66]:[-42.5,-18.4,4],exRot:(L,pt)=>pt?[0,PI/2,0]:[0,0,PI/2],out:[-1,0,0],loose:1,mat:0.56,label:'C-03 CABINET SIDE (L)',sl:'CABINET SIDE L'},mb=>{
  mb.box(-0.25,-17.7,-HZ,0.25,17.9,HZ);
  for(const x of[-0.37,0.37])for(const z of[-9.6,0,9.6])stadium(mb,x,z,-13.5,13.5,3.3,0.55)});
reg.part('sideR',{home:[HX,19,0],ex:(L,pt)=>pt?[-5.5,0,-74]:[-49.5,-18.4,34],exRot:(L,pt)=>pt?[0,PI/2,0]:[0,0,PI/2],out:[1,0,0],loose:1,mat:0.56,label:'C-03 CABINET SIDE (R)',sl:'CABINET SIDE R'},mb=>{
  mb.box(-0.25,-17.7,-HZ,0.25,17.9,HZ);
  for(const x of[-0.37,0.37])for(const z of[-9.6,0,9.6])stadium(mb,x,z,-13.5,13.5,3.3,0.55)});
reg.part('back',{home:[0,19,-HZ],ex:[0,0,-35],out:[0,0,-1],loose:1,mat:0.5,label:'C-07 REAR PANEL',sl:'REAR PANEL'},mb=>{
  mb.box(-HX,-17.7,-0.25,HX,17.9,0.25);
  for(const z of[-0.37,0.37]){
    for(let k=0;k<7;k++){mb.line([2.5,3+k*1.1,z],[10.5,3+k*1.1,z],0.6);mb.line([-10.5,3+k*1.1,z],[-2.5,3+k*1.1,z],0.6)}
    mb.circ(-10.7,-15.6,z,2.15,0.8).circ(-10.7,-15.6,z,1.75,0.5).circ(11.9,-16.7,z,0.7,0.7,12);
    mb.rect(-3.5,-9,3.5,-5.5,z,0.55);for(let k=0;k<3;k++)mb.line([-2.8,-6.3-k*0.8,z],[2.8-k,-6.3-k*0.8,z],0.35);
    mb.rect(-12.5,-3,12.5,14.5,z,0.3)}
  mb.poly([[6,-12,-0.4],[6,-13.2,-2.2],[6.4,-17.4,-3.6],[8,-18.7,-6.5],[11,-18.8,-10],[12.5,-18.8,-10.6]],false,0.75);
  mb.rect(12.5,-18.9,13.6,-18.5,-10.6,0.75)});
reg.part('top',{home:[0,37.35,0],ex:(L,pt)=>pt?[0,4,-98]:[0,L+9,0],out:[0,1,0],loose:1,mat:0.6,label:'C-01 TOP PLATE',sl:'TOP PLATE'},mb=>{
  mb.box(-13.7,-0.35,-15.2,13.7,0.35,15.2);
  mb.poly([[-12.3,0.46,-13.8],[12.3,0.46,-13.8],[12.3,0.46,13.8],[-12.3,0.46,13.8]],true,0.4);
  mb.poly([[-12.3,-0.46,-13.8],[12.3,-0.46,-13.8],[12.3,-0.46,13.8],[-12.3,-0.46,13.8]],true,0.4)});
reg.part('panel',{home:[0,34,15.7],ex:[0,12,40],exRot:[-0.3,0,0],out:[0,0.25,1],loose:0.8,mat:0.5,label:'C-02 CONTROL PANEL',sl:'CONTROL PANEL'},mb=>{
  mb.box(-HX,-3,-0.7,HX,3,0.7);
  mb.at(T(0,0,0.7)).lathe([[0,0.9],[1.5,0.9],[1.9,0.6],[2.0,0]],20);mb.at();
  for(let k=0;k<16;k++){const a=k/16*TAU;mb.line([2.4*cos(a),2.4*sin(a),0.8],[2.85*cos(a),2.85*sin(a),0.8],0.6)}
  mb.rect(4.6,-0.1,10.8,1.9,0.8,0.85);
  for(let k=0;k<4;k++)mb.rect(5.2+k*1.35+(k>1?0.4:0),0.3,6.1+k*1.35+(k>1?0.4:0),1.5,0.8,0.5);
  for(let k=0;k<5;k++)mb.circ(5.2+k*1.3,-1.7,0.8,0.42,0.6,8);
  for(let k=0;k<4;k++){mb.circ(-10.6+k*1.7,0.9,0.8,0.45,0.6,8);mb.line([-11+k*1.7,-0.4,0.8],[-10.2+k*1.7,-0.4,0.8],0.4)}
  mb.circ(-11.2,-1.8,0.8,0.7,0.75,10)});
reg.part('cover',{home:[0,AX,15.25],ex:[0,2,40],out:[0,0,1],loose:1,mat:0.58,label:'C-04 FRONT COVER',sl:'FRONT COVER'},mb=>{
  mb.holePlate(-HX,-18.5,HX,11.5,8.2,0.25,-0.25);
  mb.circ(0,0,0.37,10.7,0.5,48).circ(0,0,-0.37,9.3,0.4,40);
  mb.line([-HX,-15.6,0.37],[HX,-15.6,0.37],0.5);mb.rect(10.2,-1,11.6,1,-0.37,0.5)});
reg.part('gasket',{home:[0,AX,14.3],ex:[0,2,48],mat:0.2,edge:0.85,label:'C-06 DOOR SEAL',sl:'DOOR SEAL'},mb=>{
  mb.lathe([[8.2,0.5],[8.9,0.7],[9.4,0.2],[8.9,-0.3],[8.2,-0.3]],48)});
reg.part('door',{home:[9.6,AX,15.5],ex:[0,2,58],out:[0,0,1],loose:0.3,mat:0.6,hinge:true,exRot:[0,0.8,0],label:'C-05 DOOR ASSY / GLASS',sl:'DOOR ASSY'},mb=>{
  mb.at(T(-9.6,0,0.6)).lathe([[6.7,0.2],[6.9,1.3],[8.3,1.8],[9.7,1.4],[10.2,0.3],[9.8,0],[6.7,0]],48);mb.at();
  mb.box(-20.1,-2.2,0.9,-19.1,2.2,2.3);
  mb.box(-0.9,3.5,-0.2,0.4,5.5,0.9);mb.box(-0.9,-5.5,-0.2,0.4,-3.5,0.9)});
reg.part('glass',{follow:'door',glass:true,mat:0.5},mb=>{
  mb.at(T(-9.6,0,0.6)).lathe([[6.8,0.9],[6.2,-0.4],[4.8,-2.0],[2.5,-2.8],[0,-3.0]],32,0,TAU,9)});
}
