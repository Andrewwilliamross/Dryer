/*
  A tumble dryer, rendered as ASCII.
  Pipeline per frame: a real 3D model (about 70 rigid parts) is rasterised with a z-buffer into a
  luminance buffer at 3x6 samples per character cell, outlines are found from part/face ids and depth
  steps, and each cell then picks the ASCII glyph whose measured shape best matches its nine sample
  regions (flat areas use a density ramp instead). Everything is a pure function of time t, so any frame can be seeked and tested.
*/
(()=>{'use strict';
const TAU=Math.PI*2,PI=Math.PI,sin=Math.sin,cos=Math.cos,abs=Math.abs,min=Math.min,max=Math.max,floor=Math.floor,sqrt=Math.sqrt,exp=Math.exp;
const clamp=(v,a,b)=>v<a?a:v>b?b:v;
const sm=(a,b,x)=>{x=clamp((x-a)/(b-a),0,1);return x*x*(3-2*x)};
const lerp=(a,b,t)=>a+(b-a)*t;
const hash=n=>{const s=sin(n*127.1+11.7)*43758.5453;return s-floor(s)};
const sh=n=>hash(n)*2-1;

/* ---------- affine maths: [r00 r01 r02 r10 r11 r12 r20 r21 r22 tx ty tz] ---------- */
const I=()=>[1,0,0,0,1,0,0,0,1,0,0,0];
const T=(x,y,z)=>[1,0,0,0,1,0,0,0,1,x,y,z];
const RX=a=>{const c=cos(a),s=sin(a);return[1,0,0,0,c,-s,0,s,c,0,0,0]};
const RY=a=>{const c=cos(a),s=sin(a);return[c,0,s,0,1,0,-s,0,c,0,0,0]};
const RZ=a=>{const c=cos(a),s=sin(a);return[c,-s,0,s,c,0,0,0,1,0,0,0]};
function mul(A,B){const o=new Array(12);
  for(let r=0;r<3;r++){const a0=A[r*3],a1=A[r*3+1],a2=A[r*3+2];
    o[r*3]=a0*B[0]+a1*B[3]+a2*B[6];o[r*3+1]=a0*B[1]+a1*B[4]+a2*B[7];o[r*3+2]=a0*B[2]+a1*B[5]+a2*B[8];
    o[9+r]=a0*B[9]+a1*B[10]+a2*B[11]+A[9+r]}
  return o}
function rodr(x,y,z){const a=sqrt(x*x+y*y+z*z);if(a<1e-6)return I();x/=a;y/=a;z/=a;const c=cos(a),s=sin(a),k=1-c;
  return[c+x*x*k,x*y*k-z*s,x*z*k+y*s,y*x*k+z*s,c+y*y*k,y*z*k-x*s,z*x*k-y*s,z*y*k+x*s,c+z*z*k,0,0,0]}
const xf=(m,x,y,z)=>[m[0]*x+m[1]*y+m[2]*z+m[9],m[3]*x+m[4]*y+m[5]*z+m[10],m[6]*x+m[7]*y+m[8]*z+m[11]];

/* ---------- mesh builder ---------- */
class MB{
  constructor(){this.p=[];this.n=[];this.t=[];this.g=[];this.L=[];this.gr=0;this.m=I()}
  at(m){this.m=m||I();return this}
  G(){this.gr=this.gr%30+1;return this}
  V(x,y,z,nx,ny,nz){const m=this.m;
    this.p.push(m[0]*x+m[1]*y+m[2]*z+m[9],m[3]*x+m[4]*y+m[5]*z+m[10],m[6]*x+m[7]*y+m[8]*z+m[11]);
    this.n.push(m[0]*nx+m[1]*ny+m[2]*nz,m[3]*nx+m[4]*ny+m[5]*nz,m[6]*nx+m[7]*ny+m[8]*nz);
    return this.p.length/3-1}
  tri(a,b,c){this.t.push(a,b,c);this.g.push(this.gr)}
  quad(a,b,c,d){this.tri(a,b,c);this.tri(a,c,d)}
  box(x0,y0,z0,x1,y1,z1){
    const f=(n,pts)=>{this.G();const i=pts.map(p=>this.V(p[0],p[1],p[2],n[0],n[1],n[2]));this.quad(i[0],i[1],i[2],i[3])};
    f([1,0,0],[[x1,y0,z0],[x1,y1,z0],[x1,y1,z1],[x1,y0,z1]]);
    f([-1,0,0],[[x0,y0,z0],[x0,y1,z0],[x0,y1,z1],[x0,y0,z1]]);
    f([0,1,0],[[x0,y1,z0],[x1,y1,z0],[x1,y1,z1],[x0,y1,z1]]);
    f([0,-1,0],[[x0,y0,z0],[x1,y0,z0],[x1,y0,z1],[x0,y0,z1]]);
    f([0,0,1],[[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]]);
    f([0,0,-1],[[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0]]);
    return this}
  // surface of revolution about local z; prof = [[r,z],...]; a crease in the profile starts a new face group
  lathe(prof,seg=32,a0=0,a1=TAU,crease=0.5){
    let pd=null;this.G();
    for(let k=0;k<prof.length-1;k++){
      const r0=prof[k][0],z0=prof[k][1],r1=prof[k+1][0],z1=prof[k+1][1];
      let dr=r1-r0,dz=z1-z0;const l=Math.hypot(dr,dz);if(l<1e-6)continue;dr/=l;dz/=l;
      if(pd&&Math.acos(clamp(pd[0]*dr+pd[1]*dz,-1,1))>crease)this.G();pd=[dr,dz];
      const nr=dz,nz=-dr;let pa=-1,pb=-1;
      for(let j=0;j<=seg;j++){const a=a0+(a1-a0)*j/seg,c=cos(a),s=sin(a);
        const A=this.V(r0*c,r0*s,z0,nr*c,nr*s,nz),B=this.V(r1*c,r1*s,z1,nr*c,nr*s,nz);
        if(j){this.tri(pa,A,B);this.tri(pa,B,pb)}pa=A;pb=B}}
    return this}
  // flat plate with a round hole at the origin, in the xy plane
  holePlate(x0,y0,x1,y1,r,zf,zb,n=72){
    const an=[];for(let i=0;i<n;i++)an.push(i/n*TAU);
    [[x1,y1],[x0,y1],[x0,y0],[x1,y0]].forEach(c=>an.push((Math.atan2(c[1],c[0])+TAU)%TAU));
    an.sort((a,b)=>a-b);an.push(an[0]+TAU);
    const pt=a=>{const c=cos(a),s=sin(a);let t=1e9;if(c>1e-9)t=min(t,x1/c);if(c<-1e-9)t=min(t,x0/c);if(s>1e-9)t=min(t,y1/s);if(s<-1e-9)t=min(t,y0/s);return[c,s,c*t,s*t]};
    const face=(z,nz)=>{this.G();let p=null;for(const a of an){const q=pt(a),A=this.V(q[0]*r,q[1]*r,z,0,0,nz),B=this.V(q[2],q[3],z,0,0,nz);if(p)this.quad(p[0],A,B,p[1]);p=[A,B]}};
    face(zf,1);face(zb,-1);
    this.G();let p=null;for(const a of an){const q=pt(a),A=this.V(q[0]*r,q[1]*r,zf,-q[0],-q[1],0),B=this.V(q[0]*r,q[1]*r,zb,-q[0],-q[1],0);if(p)this.quad(p[0],A,B,p[1]);p=[A,B]}
    this.G();p=null;for(const a of an){const q=pt(a),A=this.V(q[2],q[3],zf,q[0],q[1],0),B=this.V(q[2],q[3],zb,q[0],q[1],0);if(p)this.quad(p[0],A,B,p[1]);p=[A,B]}
    return this}
  tube(pts,r,seg=10){this.G();let prev=null,n=null;
    for(let i=0;i<pts.length;i++){const a=pts[max(0,i-1)],b=pts[min(pts.length-1,i+1)];
      let tx=b[0]-a[0],ty=b[1]-a[1],tz=b[2]-a[2];const tl=Math.hypot(tx,ty,tz)||1;tx/=tl;ty/=tl;tz/=tl;
      if(!n)n=abs(ty)<0.9?[0,1,0]:[1,0,0];
      const d=n[0]*tx+n[1]*ty+n[2]*tz;let nx=n[0]-tx*d,ny=n[1]-ty*d,nz=n[2]-tz*d;const nl=Math.hypot(nx,ny,nz)||1;nx/=nl;ny/=nl;nz/=nl;n=[nx,ny,nz];
      const bx=ty*nz-tz*ny,by=tz*nx-tx*nz,bz=tx*ny-ty*nx,ring=[];
      for(let j=0;j<=seg;j++){const an=j/seg*TAU,c=cos(an),s=sin(an),dx=nx*c+bx*s,dy=ny*c+by*s,dz=nz*c+bz*s;
        ring.push(this.V(pts[i][0]+dx*r,pts[i][1]+dy*r,pts[i][2]+dz*r,dx,dy,dz))}
      if(prev)for(let j=0;j<seg;j++)this.quad(prev[j],prev[j+1],ring[j+1],ring[j]);
      prev=ring}
    return this}
  ribbon(path,z0,z1){this.G();const N=path.length,v=[];
    for(let i=0;i<N;i++){const a=path[(i+N-1)%N],b=path[(i+1)%N];let tx=b[0]-a[0],ty=b[1]-a[1];const l=Math.hypot(tx,ty)||1;tx/=l;ty/=l;
      v.push([this.V(path[i][0],path[i][1],z0,ty,-tx,0),this.V(path[i][0],path[i][1],z1,ty,-tx,0)])}
    for(let i=0;i<N;i++){const a=v[i],b=v[(i+1)%N];this.quad(a[0],b[0],b[1],a[1])}
    return this}
  fins(n,r0,r1,z0,z1,sweep){
    for(let k=0;k<n;k++){this.G();const a=k/n*TAU,x0=r0*cos(a),y0=r0*sin(a),x1=r1*cos(a+sweep),y1=r1*sin(a+sweep);
      let nx=-(y1-y0),ny=x1-x0;const l=Math.hypot(nx,ny)||1;nx/=l;ny/=l;
      this.quad(this.V(x0,y0,z0,nx,ny,0),this.V(x1,y1,z0,nx,ny,0),this.V(x1,y1,z1,nx,ny,0),this.V(x0,y0,z1,nx,ny,0))}
    return this}
  blob(sx,sy,sz,seed){this.G();const LA=7,LO=11,idx=[];
    for(let i=0;i<=LA;i++){const th=i/LA*PI,row=[];
      for(let j=0;j<=LO;j++){const ph=(j%LO)/LO*TAU,k=1+0.32*sh(seed+i*17.3+(j%LO)*5.1)*sin(th);
        const x=sin(th)*cos(ph),y=cos(th),z=sin(th)*sin(ph);row.push(this.V(x*sx*k,y*sy*k,z*sz*k,x,y,z))}
      idx.push(row)}
    for(let i=0;i<LA;i++)for(let j=0;j<LO;j++)this.quad(idx[i][j],idx[i][j+1],idx[i+1][j+1],idx[i+1][j]);
    return this}
  line(a,b,l=0.6){const p=xf(this.m,a[0],a[1],a[2]),q=xf(this.m,b[0],b[1],b[2]);this.L.push(p[0],p[1],p[2],q[0],q[1],q[2],l);return this}
  poly(pts,closed,l=0.6){for(let i=0;i<pts.length-(closed?0:1);i++)this.line(pts[i],pts[(i+1)%pts.length],l);return this}
  circ(cx,cy,cz,r,l=0.6,n=24,a0=0,a1=TAU){const pts=[];for(let i=0;i<=n;i++){const a=a0+(a1-a0)*i/n;pts.push([cx+r*cos(a),cy+r*sin(a),cz])}return this.poly(pts,false,l)}
  rect(x0,y0,x1,y1,z,l=0.6){return this.poly([[x0,y0,z],[x1,y0,z],[x1,y1,z],[x0,y1,z]],true,l)}
}

/* ---------- timeline ---------- */
const T_RUN=2.5,T_FAIL=13,T_LATCH=17.2,T_SOCK=18.6,T_BOOM=21,T_LAB=26.4,T_TOUR=32,T_RE=46,T_END=52;
const wear=t=>t<T_RUN?0:t<T_BOOM?0.2*sm(T_RUN,T_FAIL,t)+0.8*Math.pow(sm(T_FAIL,T_BOOM,t),1.5):1;
const DT=1/120,NT=Math.ceil(T_END/DT)+3;
const drumW=t=>{if(t<T_BOOM){const w=wear(t);return 5.4*sm(0.8,T_RUN,t)*(1+0.9*w)*(1+0.3*w*w*sin(t*23))}
  return(1.0+12*exp(-(t-T_BOOM)*1.1))*(1-sm(T_RE,T_RE+1.5,t))};
const motW=t=>t<T_BOOM?drumW(t)*4.5:(6+50*exp(-(t-T_BOOM)*0.9))*(1-sm(T_RE,T_RE+1.5,t));
const warpS=a=>a<0.14?1:a<0.3?lerp(1,0.09,(a-0.14)/0.16):a<2.0?0.09:a<3.0?lerp(0.09,1.25,sm(2.0,3.0,a)):1.25;
const drumA=new Float64Array(NT),motA=new Float64Array(NT),warpA=new Float64Array(NT);
for(let i=1;i<NT;i++){const t=(i-0.5)*DT;drumA[i]=drumA[i-1]+drumW(t)*DT;motA[i]=motA[i-1]+motW(t)*DT;warpA[i]=warpA[i-1]+warpS(t)*DT}
const tab=(A,t)=>{const x=clamp(t,0,T_END)/DT,i=min(NT-2,floor(x));return A[i]+(A[i+1]-A[i])*(x-i)};
const warp=a=>tab(warpA,a);
// spins ease onto a whole turn while the machine is put back together, so the loop closes
const settle=f=>{const e=f(T_END),c=e-TAU*Math.round(e/TAU);return t=>t<=T_RE?f(t):f(t)-c*sm(T_RE,T_RE+1.8,t)};

/* ---------- the machine ---------- */
const HX=13.5,HZ=15,AX=19.5,DR=11.2,ML=3;      // half width, half depth, drum axis height, drum radius, how far the exploded view floats
const parts=[],byName={};
function part(name,o,build){const mb=new MB();build(mb);
  const p=Object.assign({name,home:[0,0,0],ex:[0,0,0],exRot:[0,0,0],mat:0.5,edge:1,loose:0,id:parts.length+1},o);
  p.P=new Float32Array(mb.p);p.N=new Float32Array(mb.n);p.Tr=new Uint32Array(mb.t);p.Gr=new Uint8Array(mb.g);p.L=new Float32Array(mb.L);
  let cx=0,cy=0,cz=0,n=0;
  for(let i=0;i<p.P.length;i+=3){cx+=p.P[i];cy+=p.P[i+1];cz+=p.P[i+2];n++}
  for(let i=0;i<p.L.length;i+=7){cx+=p.L[i];cy+=p.L[i+1];cz+=p.L[i+2];n++}
  p.c=n?[cx/n,cy/n,cz/n]:[0,0,0];let r=0;
  for(let i=0;i<p.P.length;i+=3)r=max(r,Math.hypot(p.P[i]-p.c[0],p.P[i+1]-p.c[1],p.P[i+2]-p.c[2]));
  for(let i=0;i<p.L.length;i+=7)r=max(r,Math.hypot(p.L[i]-p.c[0],p.L[i+1]-p.c[1],p.L[i+2]-p.c[2]));
  p.rad=r;const lo=[1e9,1e9,1e9],hi=[-1e9,-1e9,-1e9];
  for(let i=0;i<p.P.length;i++){const k=i%3;lo[k]=min(lo[k],p.P[i]);hi[k]=max(hi[k],p.P[i])}
  for(let i=0;i<p.L.length;i+=7)for(let k=0;k<3;k++){lo[k]=min(lo[k],p.L[i+k],p.L[i+3+k]);hi[k]=max(hi[k],p.L[i+k],p.L[i+3+k])}
  p.lo=lo;p.hi=hi;if(p.follow)p.follow=byName[p.follow];if(p.panel)p.panel=byName[p.panel];
  const s=p.id*9.17;p.seed=s;
  // blast: a kick away from the middle of the machine, then a damped spring to the exploded position
  p.om=1.9+0.5*hash(s+1);p.zeta=0.5+0.12*hash(s+2);
  const big=p.rad>9?0.55:1;
  p.w0=[sh(s+3)*5*big,sh(s+4)*5*big,sh(s+5)*5*big];
  parts.push(p);byName[name]=p;return p}

function stadium(mb,x,zc,y0,y1,hw,l){const pts=[];
  for(let i=0;i<=10;i++){const a=i/10*PI;pts.push([x,y1-hw+hw*sin(a),zc+hw*cos(a)])}
  for(let i=0;i<=10;i++){const a=PI+i/10*PI;pts.push([x,y0+hw+hw*sin(a),zc+hw*cos(a)])}
  mb.poly(pts,true,l)}

part('base',{home:[0,1,0],ex:[0,0,0],mat:0.42,label:'C-08 BASE PAN / LEVELING LEGS',sl:'BASE PAN'},mb=>{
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
part('sideL',{home:[-HX,19,0],ex:(L,pt)=>pt?[5.5,0,-66]:[-42.5,-18.4,4],exRot:(L,pt)=>pt?[0,PI/2,0]:[0,0,PI/2],out:[-1,0,0],loose:1,mat:0.56,label:'C-03 CABINET SIDE (L)',sl:'CABINET SIDE L'},mb=>{
  mb.box(-0.25,-17.7,-HZ,0.25,17.9,HZ);
  for(const x of[-0.37,0.37])for(const z of[-9.6,0,9.6])stadium(mb,x,z,-13.5,13.5,3.3,0.55)});
part('sideR',{home:[HX,19,0],ex:(L,pt)=>pt?[-5.5,0,-74]:[-49.5,-18.4,34],exRot:(L,pt)=>pt?[0,PI/2,0]:[0,0,PI/2],out:[1,0,0],loose:1,mat:0.56,label:'C-03 CABINET SIDE (R)',sl:'CABINET SIDE R'},mb=>{
  mb.box(-0.25,-17.7,-HZ,0.25,17.9,HZ);
  for(const x of[-0.37,0.37])for(const z of[-9.6,0,9.6])stadium(mb,x,z,-13.5,13.5,3.3,0.55)});
part('back',{home:[0,19,-HZ],ex:[0,0,-35],out:[0,0,-1],loose:1,mat:0.5,label:'C-07 REAR PANEL',sl:'REAR PANEL'},mb=>{
  mb.box(-HX,-17.7,-0.25,HX,17.9,0.25);
  for(const z of[-0.37,0.37]){
    for(let k=0;k<7;k++){mb.line([2.5,3+k*1.1,z],[10.5,3+k*1.1,z],0.6);mb.line([-10.5,3+k*1.1,z],[-2.5,3+k*1.1,z],0.6)}
    mb.circ(-10.7,-15.6,z,2.15,0.8).circ(-10.7,-15.6,z,1.75,0.5).circ(11.9,-16.7,z,0.7,0.7,12);
    mb.rect(-3.5,-9,3.5,-5.5,z,0.55);for(let k=0;k<3;k++)mb.line([-2.8,-6.3-k*0.8,z],[2.8-k,-6.3-k*0.8,z],0.35);
    mb.rect(-12.5,-3,12.5,14.5,z,0.3)}
  mb.poly([[6,-12,-0.4],[6,-13.2,-2.2],[6.4,-17.4,-3.6],[8,-18.7,-6.5],[11,-18.8,-10],[12.5,-18.8,-10.6]],false,0.75);
  mb.rect(12.5,-18.9,13.6,-18.5,-10.6,0.75)});
part('top',{home:[0,37.35,0],ex:(L,pt)=>pt?[0,4,-98]:[0,L+9,0],out:[0,1,0],loose:1,mat:0.6,label:'C-01 TOP PLATE',sl:'TOP PLATE'},mb=>{
  mb.box(-13.7,-0.35,-15.2,13.7,0.35,15.2);
  mb.poly([[-12.3,0.46,-13.8],[12.3,0.46,-13.8],[12.3,0.46,13.8],[-12.3,0.46,13.8]],true,0.4);
  mb.poly([[-12.3,-0.46,-13.8],[12.3,-0.46,-13.8],[12.3,-0.46,13.8],[-12.3,-0.46,13.8]],true,0.4)});
part('panel',{home:[0,34,15.7],ex:[0,12,40],exRot:[-0.3,0,0],out:[0,0.25,1],loose:0.8,mat:0.5,label:'C-02 CONTROL PANEL',sl:'CONTROL PANEL'},mb=>{
  mb.box(-HX,-3,-0.7,HX,3,0.7);
  mb.at(T(0,0,0.7)).lathe([[0,0.9],[1.5,0.9],[1.9,0.6],[2.0,0]],20);mb.at();
  for(let k=0;k<16;k++){const a=k/16*TAU;mb.line([2.4*cos(a),2.4*sin(a),0.8],[2.85*cos(a),2.85*sin(a),0.8],0.6)}
  mb.rect(4.6,-0.1,10.8,1.9,0.8,0.85);
  for(let k=0;k<4;k++)mb.rect(5.2+k*1.35+(k>1?0.4:0),0.3,6.1+k*1.35+(k>1?0.4:0),1.5,0.8,0.5);
  for(let k=0;k<5;k++)mb.circ(5.2+k*1.3,-1.7,0.8,0.42,0.6,8);
  for(let k=0;k<4;k++){mb.circ(-10.6+k*1.7,0.9,0.8,0.45,0.6,8);mb.line([-11+k*1.7,-0.4,0.8],[-10.2+k*1.7,-0.4,0.8],0.4)}
  mb.circ(-11.2,-1.8,0.8,0.7,0.75,10)});
part('cover',{home:[0,AX,15.25],ex:[0,2,40],out:[0,0,1],loose:1,mat:0.58,label:'C-04 FRONT COVER',sl:'FRONT COVER'},mb=>{
  mb.holePlate(-HX,-18.5,HX,11.5,8.2,0.25,-0.25);
  mb.circ(0,0,0.37,10.7,0.5,48).circ(0,0,-0.37,9.3,0.4,40);
  mb.line([-HX,-15.6,0.37],[HX,-15.6,0.37],0.5);mb.rect(10.2,-1,11.6,1,-0.37,0.5)});
part('gasket',{home:[0,AX,14.3],ex:[0,2,48],mat:0.2,edge:0.85,label:'C-06 DOOR SEAL',sl:'DOOR SEAL'},mb=>{
  mb.lathe([[8.2,0.5],[8.9,0.7],[9.4,0.2],[8.9,-0.3],[8.2,-0.3]],48)});
part('door',{home:[9.6,AX,15.5],ex:[0,2,58],out:[0,0,1],loose:0.3,mat:0.6,spinAxis:'y',spin:t=>doorAng(t),label:'C-05 DOOR ASSY / GLASS',sl:'DOOR ASSY'},mb=>{
  mb.at(T(-9.6,0,0.6)).lathe([[6.7,0.2],[6.9,1.3],[8.3,1.8],[9.7,1.4],[10.2,0.3],[9.8,0],[6.7,0]],48);mb.at();
  mb.box(-20.1,-2.2,0.9,-19.1,2.2,2.3);
  mb.box(-0.9,3.5,-0.2,0.4,5.5,0.9);mb.box(-0.9,-5.5,-0.2,0.4,-3.5,0.9)});
part('glass',{follow:'door',glass:true,mat:0.5},mb=>{
  mb.at(T(-9.6,0,0.6)).lathe([[6.8,0.9],[6.2,-0.4],[4.8,-2.0],[2.5,-2.8],[0,-3.0]],32,0,TAU,9)});
part('bulkF',{home:[0,AX,12.2],ex:L=>[0,L,24],mat:0.5,label:'D-09 FRONT BULKHEAD',sl:'FRONT BULKHEAD'},mb=>{
  mb.lathe([[8.4,1.3],[8.6,0.2],[9.4,0],[11.8,0],[12.2,-0.4],[12.2,-1.4]],56);
  mb.box(-7,-13.4,-2.6,-1,-8.9,1.4);
  mb.circ(0,0,0.32,8.95,0.85,10,4.45,4.95).circ(0,0,0.32,9.2,0.85,10,4.45,4.95);
  mb.box(5.6,6.4,0.05,7.0,7.5,0.9)});
part('lint',{home:[0,11.3,13.5],ex:L=>[0,L+17,26],exRot:[0.5,0,0],mat:0.45,label:'D-10 LINT FILTER',sl:'LINT FILTER'},mb=>{
  mb.box(-4.6,-0.3,-1.1,4.6,0.3,1.1);mb.box(-1.2,0.3,0.4,1.2,0.8,0.9);
  for(const y of[0.4,-0.4]){for(let k=0;k<12;k++)mb.line([-4.2+k*0.76,y,-0.9],[-4.2+k*0.76,y,0.9],0.55);for(const z of[-0.5,0,0.5])mb.line([-4.4,y,z],[4.4,y,z],0.45)}});
part('drum',{home:[0,AX,0],ex:L=>[0,L,0],mat:0.52,spin:settle(t=>tab(drumA,t)),label:'D-11 DRUM + BAFFLES',sl:'DRUM'},mb=>{
  mb.lathe([[9.3,11.2],[DR,10.9],[DR,7.1],[DR+0.3,6.7],[DR+0.3,6.0],[DR,5.6],[DR,-5.6],[DR+0.3,-6.0],[DR+0.3,-6.7],[DR,-7.1],[DR,-10.9],[10.3,-11.2]],56,0,TAU,0.3);
  for(let k=0;k<3;k++){mb.at(RZ(k*TAU/3+0.4));mb.box(-1.0,8.3,-8.6,1.0,DR-0.1,8.6)}
  mb.at();
  mb.line([(DR+0.12)*cos(1.5),(DR+0.12)*sin(1.5),-10.8],[(DR+0.12)*cos(1.5),(DR+0.12)*sin(1.5),10.8],0.7);
  for(let k=0;k<18;k++){const a=k/18*TAU+0.1;for(const r of[DR+0.12,DR-0.14])for(const z of[-3.2,0,3.2])mb.line([r*cos(a),r*sin(a),z-0.8],[r*cos(a),r*sin(a),z+0.8],r>DR?0.5:0.4)}});
const BELT_Z=-4.5,MOT=[-4.5,4.3];
part('belt',{home:[0,AX,BELT_Z],ex:L=>[0,L,-13.5],mat:0.14,edge:0.9,label:'D-12 DRIVE BELT',sl:'DRIVE BELT'},mb=>{
  const cx=MOT[0],cy=MOT[1]-AX,R=DR+0.2,r=0.8,d=Math.hypot(cx,cy),be=Math.atan2(cy,cx),al=Math.acos((R-r)/d),path=[];
  for(let i=0;i<=72;i++){const a=be+al+(TAU-2*al)*i/72;path.push([R*cos(a),R*sin(a)])}
  for(let i=0;i<=8;i++){const a=be-al+2*al*i/8;path.push([cx+r*cos(a),cy+r*sin(a)])}
  mb.ribbon(path,-0.35,0.35)});
part('bulkR',{home:[0,AX,-11.7],ex:L=>[0,L,-18.3],mat:0.46,label:'D-13 REAR BULKHEAD',sl:'REAR BULKHEAD'},mb=>{
  mb.lathe([[0,0],[1.2,0],[1.4,0.35],[2.4,0.35],[2.6,0],[10.8,0],[11.2,0.6],[12.2,0.6],[12.4,-0.7]],56);
  for(const z of[0.13,-0.13])for(let r=4.2;r<9.8;r+=0.9){const st=1.0/r;for(let a=3.55;a<5.9;a+=st)mb.line([r*cos(a),r*sin(a),z],[r*cos(a+st*0.35),r*sin(a+st*0.35),z],0.6)}
  mb.circ(0,0,0.13,3.4,0.45).circ(0,0,0.13,10.2,0.4,40)});
part('ductR',{home:[4.2,12.5,-13.4],ex:L=>[0,L,-26.6],mat:0.42,label:'D-14 HEATER RISER DUCT',sl:'HEATER DUCT'},mb=>{
  mb.box(-4.5,-9.5,-0.9,4.8,5.5,0.9);
  for(const z of[-1.0,1.0])for(let k=0;k<5;k++)mb.line([-4,-7.5+k*3,z],[4.3,-7.5+k*3,z],0.5)});
const rollerSpin=settle(t=>-tab(drumA,t)*DR/1.5);
[['rollFL',-7.5,10.2,1],['rollFR',7.5,10.2,0],['rollRL',-7.5,-10.2,0],['rollRR',7.5,-10.2,0]].forEach(r=>{
  part(r[0],{home:[r[1],9.15,r[2]],ex:L=>[r[1]*0.35,L-5,r[2]>0?9:-12],mat:0.36,spin:rollerSpin,label:r[3]?'D-15 DRUM ROLLER (x4)':null,sl:'DRUM ROLLER'},mb=>{
    mb.lathe([[0.3,0.5],[0.5,0.45],[1.2,0.45],[1.5,0.35],[1.5,-0.35],[1.2,-0.45],[0.3,-0.5]],16);
    mb.lathe([[0.28,1.3],[0.28,-1.3]],8);
    for(const z of[0.47,-0.47])for(let k=0;k<3;k++){const a=k*TAU/3;mb.line([0.5*cos(a),0.5*sin(a),z],[1.2*cos(a),1.2*sin(a),z],0.75)}})});
part('motor',{home:[MOT[0],MOT[1],-0.5],ex:[0,ML,0],mat:0.4,label:'M-16 DRIVE MOTOR 1/3 HP',sl:'DRIVE MOTOR'},mb=>{
  mb.lathe([[0.5,3.3],[1.3,3.3],[2.3,2.7],[2.6,2.5],[2.6,1.3],[2.78,1.3],[2.78,-1.3],[2.6,-1.3],[2.6,-2.5],[2.3,-2.7],[1.3,-3.3],[0.5,-3.3]],24,0,TAU,0.4);
  mb.box(-2.9,-3.3,-2.2,2.9,-2.3,2.2);mb.box(1.3,1.9,-1.2,3.2,3.3,1.2);
  for(let k=0;k<9;k++)mb.circ(0,0,-1.2+k*0.3,2.84,0.42,20);
  mb.at(mul(T(-1.9,2.6,0),RX(0))).lathe([[0,-1.5],[0.75,-1.5],[0.75,1.5],[0,1.5]],10);mb.at();
  for(const z of[-2.6,2.6]){mb.circ(0,0,z,2.66,0.6,20);for(let k=0;k<4;k++){const a=k*TAU/4+0.78;mb.line([2.7*cos(a),2.7*sin(a),z-0.25],[2.7*cos(a),2.7*sin(a),z+0.25],0.9)}}
  mb.rect(1.5,2.2,3.0,3.1,1.25,0.6);for(let k=0;k<3;k++)mb.line([1.7+k*0.45,2.4,1.25],[1.7+k*0.45,2.9,1.25],0.7);
  for(const x of[-2.4,2.4])for(const z of[-1.6,1.6])mb.circ(x,-2.28,z,0.22,0.7,6);
  for(let k=0;k<8;k++){const a=k/8*TAU;mb.line([1.5*cos(a),1.5*sin(a),3.25],[2.2*cos(a),2.2*sin(a),2.82],0.55);mb.line([1.5*cos(a),1.5*sin(a),-3.25],[2.2*cos(a),2.2*sin(a),-2.82],0.55)}});
part('rotor',{follow:'motor',mat:0.55,spin:settle(t=>tab(motA,t))},mb=>{
  mb.lathe([[0.32,6.6],[0.32,-5.2]],8);
  mb.lathe([[0.32,-3.5],[0.85,-3.5],[0.6,-3.8],[0.6,-4.2],[0.85,-4.5],[0.32,-4.5]],12);
  mb.fins(7,0.5,1.9,3.6,4.3,0.5);
  mb.line([0.34,0,6.6],[0.34,0,4.4],0.9)});
part('blower',{home:[MOT[0],MOT[1],8.6],ex:[0,ML,10],mat:0.44,spin:settle(t=>tab(motA,t)),label:'M-17 BLOWER WHEEL',sl:'BLOWER WHEEL'},mb=>{
  mb.fins(26,2.5,3.6,-1.2,1.2,0.22);
  mb.lathe([[0.3,-0.2],[0.9,-0.6],[0.9,-1.2],[3.6,-1.2]],26);mb.lathe([[2.5,1.2],[3.6,1.2]],26)});
part('housing',{home:[MOT[0],MOT[1],8.6],ex:[0,ML,22],mat:0.4,label:'M-18 BLOWER HOUSING',sl:'BLOWER HOUSING'},mb=>{
  mb.lathe([[4.2,-1.7],[4.2,1.7],[2.3,1.7]],30,-0.7,3.7);
  for(const z of[-1.75,1.75]){mb.circ(0,0,z,4.26,0.55,30,-0.7,3.7)}
  for(let k=0;k<7;k++){const a=-0.5+k*0.68;mb.line([4.26*cos(a),4.26*sin(a),-1.7],[4.26*cos(a),4.26*sin(a),1.7],0.5);mb.circ(4.5*cos(a),4.5*sin(a),1.75,0.2,0.7,6)}
  mb.circ(0,0,1.76,3.0,0.45,24);
  mb.box(-7.4,-2.7,-1.7,-3.4,0.7,1.7);
  mb.at(mul(T(1.5,3.9,1.75),I())).lathe([[0.6,0],[0.6,0.35],[0,0.35]],10);mb.at()});
part('exhaust',{home:[-10.7,3.4,-2],ex:[-8,ML,-16],mat:0.5,label:'M-19 EXHAUST DUCT 4 IN',sl:'EXHAUST DUCT'},mb=>{
  mb.lathe([[1.9,10.5],[1.9,-13.2]],20);
  for(let z=10.4;z>-13.3;z-=1.18)mb.circ(0,0,z,1.97,0.5,18);
  mb.line([1.97,0,10.5],[1.97,0,-13.2],0.6)});
part('idler',{home:[-1.2,3.4,BELT_Z],ex:[4,ML,-12],mat:0.4,label:'M-20 IDLER PULLEY + SPRING',sl:'IDLER PULLEY'},mb=>{
  mb.lathe([[0.25,0.32],[0.9,0.32],[0.75,0],[0.9,-0.32],[0.25,-0.32]],14);
  mb.at(RZ(-0.45)).box(0,-0.25,-0.15,3.8,0.25,0.15);mb.at();
  const pts=[];for(let i=0;i<=12;i++)pts.push([3.2+i*0.16,-1.5-i*0.07+(i%2?0.28:-0.28),0]);
  mb.poly(pts,false,0.85)});
part('valve',{home:[8.2,3.4,9.4],ex:[7,ML,16],mat:0.44,label:'G-21 GAS VALVE / DUAL COIL',sl:'GAS VALVE'},mb=>{
  mb.box(-1.7,-1.2,-1.5,1.7,0.9,1.5);mb.box(-2.0,-2.1,-1.0,2.0,-1.2,1.0);
  for(const x of[-0.8,0.8]){mb.at(mul(T(x,0.9,0),RX(-PI/2))).lathe([[0,1.7],[0.7,1.7],[0.7,0]],12)}
  mb.at(mul(T(1.7,0,0),RY(PI/2))).lathe([[0.6,0],[0.6,0.5],[0,0.5]],10);mb.at();
  mb.line([-0.8,2.62,0],[-0.8,3.3,-0.6],0.8).line([0.8,2.62,0],[0.8,3.3,-0.6],0.8);
  mb.rect(-1.3,-0.8,1.3,0.5,1.52,0.55);for(let k=0;k<3;k++)mb.line([-1.0,0.2-k*0.35,1.52],[1.0-k*0.4,0.2-k*0.35,1.52],0.4);
  mb.circ(0,-0.2,-1.52,0.6,0.7,10);for(const x of[-1.4,1.4])for(const y of[-0.9,0.6])mb.circ(x,y,1.52,0.14,0.7,5);
  for(const x of[-0.8,0.8])for(let k=0;k<4;k++){const y=1.2+k*0.36;mb.poly([[x-0.72,y,0],[x,y,0.72],[x+0.72,y,0],[x,y,-0.72]],true,0.45)}});
part('burner',{home:[8.2,4.2,5.5],ex:[7,ML,5],mat:0.46,label:'G-22 BURNER / IGNITER',sl:'BURNER'},mb=>{
  mb.lathe([[0.55,2.4],[0.45,0.8],[0.85,-1.4],[0.85,-2.6]],12);
  mb.box(1.0,-0.5,-3.6,1.5,0.5,-1.4);mb.box(-1.5,-0.4,-3.4,-1.1,0.4,-2.2);mb.box(-1.6,-1.7,-2.8,1.6,-1.4,1.5);
  mb.poly([[1.25,0.5,-1.6],[1.6,1.4,-0.6],[2.2,1.6,0.8]],false,0.8)});
part('funnel',{home:[8.2,4.2,-3.2],ex:[7,ML,-8],mat:0.48,label:'G-23 COMBUSTION FUNNEL',sl:'FUNNEL'},mb=>{
  mb.lathe([[1.5,6.2],[1.75,5.9],[2.7,-7.6],[2.7,-8.2]],24);
  mb.at(mul(T(0,2.35,-3),RX(-PI/2))).lathe([[0.8,0],[0.8,0.4],[0,0.4]],12);mb.at();
  mb.circ(0,0,5.9,1.8,0.55,18).circ(0,0,-7.6,2.76,0.55,18);
  for(let k=0;k<4;k++){const z=3.5-k*3,r=1.75+(5.9-z)*0.0704+0.05;mb.circ(0,0,z,r,0.4,18)}
  for(let k=0;k<8;k++){const a=k*TAU/8;mb.line([1.8*cos(a),1.8*sin(a),5.6],[1.95*cos(a),1.95*sin(a),4.0],0.5)}
  for(let k=0;k<6;k++){const a=k*TAU/6;mb.line([0,0,6.1],[1.4*cos(a),1.4*sin(a),6.1],0.6)}});
part('pipe',{home:[11.9,2.2,0],ex:[14,ML-1,-4],mat:0.5,label:'G-24 GAS SUPPLY PIPE',sl:'GAS PIPE'},mb=>{
  mb.tube([[-2.2,1.0,9.4],[-0.5,1.0,9.4],[0,0.8,9.0],[0,0.2,8.2],[0,0,7],[0,0,-15.2]],0.38,8);
  mb.at(T(0,0,-13)).lathe([[0.66,0.6],[0.66,-0.6]],6);mb.at()});
part('harness',{home:[11,20,6],ex:(L,pt)=>pt?[22,10,30]:[-34,2,34],exRot:[0,0.5,0],mat:0.5,label:'E-25 WIRE HARNESS',sl:'WIRE HARNESS'},mb=>{
  mb.at(T(-11,-20,-6));
  const W=[[[5,33.5,14.6],[11,33,13.5],[12.6,31,11],[12.7,24,10.5],[12.7,12,9],[12.4,7,9.5],[9.6,5.6,9.6]],
    [[12.7,12,9],[12.6,8,4],[10.5,6.3,3],[9.4,4.4,3.2]],[[12.7,24,10.5],[12.2,23,14.3],[10.8,22.5,14.8]],
    [[12.6,8,4],[11,2,0],[4,1.8,-1],[-1.5,6.2,-0.5]],[[12.6,8,4],[12.5,7,-6],[8.2,6.6,-6.2]],[[5,33.5,14.6],[0,33.2,14],[-8,33,13.5]]];
  for(const w of W){mb.poly(w,false,0.9);mb.poly(w.map(p=>[p[0]+0.18,p[1]+0.15,p[2]-0.18]),false,0.6);
    const e=w[w.length-1];mb.box(e[0]-0.4,e[1]-0.3,e[2]-0.4,e[0]+0.4,e[1]+0.3,e[2]+0.4)}
  for(const y of[28,20,14])mb.box(12.4,y-0.25,10.1-(28-y)*0.06,13.1,y+0.25,10.9-(28-y)*0.06)});
// the load: four towels and one sock
for(let i=0;i<5;i++)part('cloth'+i,{home:[0,AX,0],ex:[0,0,0],tgt:(L,pt)=>pt?[-36+i*4,1.7,50+(i%2)*7]:[-20+i*5,1.7,62+(i%2)*6],exRot:[0,i*1.3,0],mat:0.34+0.06*(i%3),edge:0.7,cloth:i,
  label:i===0?'X-26 SOCK (MATE NOT FOUND)':null,sl:'SOCK'},mb=>{
  if(i===0)mb.blob(1.0,2.2,0.9,31);else mb.blob(2.4-0.2*i,1.5+0.15*i,2.0,i*40)});
// fasteners
const SCR=[];
for(const x of[-12.5,12.5])for(const y of[10.5,-4,-17.5])SCR.push(['cover',[x,y,0.3],[0,0,1]]);
for(const x of[-12.5,12.5])for(const z of[-13.5,13.5])SCR.push(['top',[x,0.4,z],[0,1,0]]);
for(const x of[-12.5,0,12.5])for(const y of[-16.5,16.5])SCR.push(['back',[x,y,-0.3],[0,0,-1]]);
for(const y of[-15,15])for(const z of[-13,13]){SCR.push(['sideL',[-0.3,y,z],[-1,0,0]]);SCR.push(['sideR',[0.3,y,z],[1,0,0]])}
SCR.forEach((s,i)=>{const pn=byName[s[0]],o=s[2],h=[pn.home[0]+s[1][0],pn.home[1]+s[1][1],pn.home[2]+s[1][2]];
  const R=o[2]>0?I():o[2]<0?RY(PI):o[1]>0?RX(-PI/2):RY(o[0]>0?PI/2:-PI/2);
  part('screw'+i,{home:h,scl:s[1],out:o,panel:s[0],mat:0.7,edge:0.9,screw:1,
    pop:14.2+6.6*hash(i*3.7+0.4),pv:[o[0]*13+sh(i+50)*4,o[1]*10+7+hash(i+60)*6,o[2]*13+sh(i+70)*4]},mb=>{
    mb.at(R).lathe([[0,0.3],[0.5,0.3],[0.5,0],[0.2,0],[0.2,-1.5]],8)})});

const NP=parts.length;
let maxV=0;for(const p of parts)maxV=max(maxV,p.P.length/3);
// exploded targets and blast kicks; the layout depends on the screen's orientation
const val=(v,L,pt)=>typeof v==='function'?v(L,pt):v;
function layout(pt){const L=pt?26:8;
  for(const p of parts){if(p.follow)continue;
    if(p.screw){const pn=p.panel,R=rodr(pn.rt[0],pn.rt[1],pn.rt[2]),o=p.out,q=xf(R,p.scl[0]+o[0]*7,p.scl[1]+o[1]*7,p.scl[2]+o[2]*7);
      p.tg=[pn.tg[0]+q[0],pn.tg[1]+q[1],pn.tg[2]+q[2]];p.rt=pn.rt}
    else{const e=val(p.ex,L,pt);p.tg=p.tgt?val(p.tgt,L,pt):[p.home[0]+e[0],p.home[1]+e[1],p.home[2]+e[2]];p.rt=val(p.exRot,L,pt)}
    let dx=p.tg[0]+sh(p.seed+6)*14,dy=p.tg[1]-4+sh(p.seed+7)*10,dz=p.tg[2]+sh(p.seed+8)*14;
    const l=Math.hypot(dx,dy,dz)||1,sp=(p.screw?120:p.cloth!==undefined?70:62)+50*hash(p.seed+9);
    p.v0=[dx/l*sp,dy/l*sp+12,dz/l*sp];
    p.stag=(p.screw?2.2:0)+1.5*hash(p.seed+10)}}

function doorAng(t){
  if(t<T_FAIL)return 0;
  if(t<T_LATCH)return 0.035*wear(t)*abs(sin(t*31));
  if(t<T_BOOM){const a=t-T_LATCH;return 1.2*(1-exp(-3.2*a)*cos(9*a))+0.3*wear(t)*sin(t*13)*sm(0.4,1.4,a)}
  const a=t-T_BOOM,d0=doorAng(T_BOOM-1e-4);
  return(0.8+(d0-0.8)*exp(-1.4*warp(a)))*(1-sm(T_RE,T_RE+2.5,t))}

function shakeM(t){
  if(t>=T_BOOM||t<0.9)return I();
  const w=wear(t),on=sm(0.9,T_RUN,t),ph=tab(drumA,t)*3,A=(0.0025+0.07*w*w*w)*on,fr=floor(t*30),j=(0.015+0.3*w*w)*on;
  const hop=abs(sin(ph))*0.9*w*w*w;
  let m=mul(T(sh(fr*3+1)*j+1.6*w*w*sin(t*0.9),abs(sh(fr*3+2))*j*0.6+hop,sh(fr*3+3)*j),mul(RZ(A*sin(ph)),mul(RX(0.5*A*sin(ph*1.31+1)),RY(0.05*w*w*sin(t*1.7)))));
  const s=1+0.06*sm(T_BOOM-0.8,T_BOOM,t);
  if(s>1)m=mul(m,[s,0,0,0,s,0,0,0,s,0,19*(1-s),0]);
  return m}
function gapOf(p,t,o){const w=wear(t),fr=floor(t*30);
  const g=p.loose*(0.9*Math.pow(w,5)*(0.55+0.45*abs(sh(fr*1.3+p.id*7.3)))+1.7*sm(T_BOOM-0.55,T_BOOM,t)),r=p.loose*0.22*w*w*w;
  o[0]+=p.out[0]*g+sh(fr*1.7+p.id*13.1)*r;o[1]+=p.out[1]*g+sh(fr*1.9+p.id*5.7)*r;o[2]+=p.out[2]*g+sh(fr*2.3+p.id*3.3)*r}
const CL0=-1.95,CL1=0.95;
// world matrix of a part before the explosion (t<T_BOOM)
function preM(p,t,S){
  const o=[p.home[0],p.home[1],p.home[2]];
  if(p.cloth!==undefined){
    const i=p.cloth;
    if(i===0&&t>T_SOCK){const a=t-T_SOCK,vy=9,y0=AX-2,aL=(vy+sqrt(vy*vy+160*(y0-1.0)))/80,b=min(a,aL);
      return mul(T(-2-4*b,y0+vy*b-40*b*b,9+24*b),rodr(b*7,b*3,1))}
    const u0=tab(drumA,t)/TAU*0.83+i*0.21+0.13*sh(i+floor(tab(drumA,t)/TAU*0.83+i*0.21)*3.1),u=u0-floor(u0),r=8.5-0.35*i;
    let x,y;const x0=r*cos(CL0),y0=r*sin(CL0),x1=r*cos(CL1),y1=r*sin(CL1);
    if(u<0.6){const a=lerp(CL0,CL1,u/0.6);x=r*cos(a);y=r*sin(a)}
    else{const v=(u-0.6)/0.4;x=lerp(x1,x0,v);y=y1+(y0-y1)*v*v+2.2*v*(1-v)}
    const on=sm(0.8,T_RUN,t);x=lerp(x0+i*0.8-1.5,x,on);y=lerp(y0+0.4*(i%2),y,on);
    return mul(S,mul(T(x,AX+y,-6.5+3.2*i),rodr(u0*5+i,i*1.1,u0*3)))}
  if(p.panel)gapOf(p.panel,t,o);else if(p.out)gapOf(p,t,o);
  if(p.pop!==undefined&&t>p.pop){const a=t-p.pop,w0=xf(shakeM(p.pop),o[0],o[1],o[2]);
    const aL=(p.pv[1]+sqrt(p.pv[1]*p.pv[1]+120*(w0[1]-0.3)))/60,b=min(a,aL);
    return mul(T(w0[0]+p.pv[0]*b,w0[1]+p.pv[1]*b-30*b*b,w0[2]+p.pv[2]*b),rodr(b*11+p.id,b*7,p.id))}
  return mul(S,T(o[0],o[1],o[2]))}
const S_BOOM=shakeM(T_BOOM-1e-4);
for(const p of parts){if(p.follow)continue;const m=preM(p,T_BOOM-1e-4,S_BOOM);p.x0=[m[9],m[10],m[11]];p.hr=[0,0,0];
  if(p.cloth!==undefined){const r=preM(p,0,I()),i=p.cloth,u0=i*0.21+0.13*sh(i+floor(i*0.21)*3.1);p.home=[r[9],r[10],r[11]];p.hr=[u0*5+i,i*1.1,u0*3]}}

function partM(p,t,S){
  let m;
  if(p.follow)m=p.follow._m;
  else if(t<T_BOOM)m=preM(p,t,S);
  else{
    const tau=warp(t-T_BOOM),e=exp(-p.zeta*p.om*tau),wd=p.om*sqrt(1-p.zeta*p.zeta),c=cos(wd*tau),s=sin(wd*tau);
    const pos=[0,0,0],rot=[0,0,0];
    for(let k=0;k<3;k++){const d=p.x0[k]-p.tg[k];pos[k]=p.tg[k]+e*(d*c+(p.v0[k]+p.zeta*p.om*d)/wd*s);
      const dr=-p.rt[k];rot[k]=p.rt[k]+e*(dr*c+(p.w0[k]+p.zeta*p.om*dr)/wd*s)}
    if(pos[1]<0.4)pos[1]=0.4+abs(pos[1]-0.4)*0.4;
    if(t>T_RE){const u=sm(0,1,(t-T_RE-p.stag)/1.7);for(let k=0;k<3;k++){pos[k]=lerp(pos[k],p.home[k],u);rot[k]=lerp(rot[k],p.hr[k],u)}}
    m=mul(T(pos[0],pos[1],pos[2]),rodr(rot[0],rot[1],rot[2]))}
  if(p.spin){const a=p.spin(t);m=mul(m,p.spinAxis==='y'?RY(a):RZ(a))}
  p._m=m;return m}

/* ---------- effects, all closed-form in t ---------- */
const SRC=[[0,37,-13],[9,37,-12],[-13.6,8,5],[0,AX+6,16.5],[-9,37,-13]];
const PUFFS=[];for(let i=0;i<150;i++)PUFFS.push({b:14.2+6.8*Math.pow(i/150,0.62),s:i%5===3?3:i%5,k:i*7.31});
const FIRE=[];for(let i=0;i<48;i++){const a=hash(i*1.7)*TAU,e=sh(i*2.9)*1.1,sp=25+80*hash(i*4.1);FIRE.push({d:[cos(a)*cos(e)*sp,abs(sin(e))*sp*0.9+10,sin(a)*cos(e)*sp],k:i*3.77})}
const SPARKS=[];for(let i=0;i<280;i++){const a=hash(i*1.31+5)*TAU,e=sh(i*2.17+5)*1.3,sp=60+170*hash(i*3.3+5);SPARKS.push({d:[cos(a)*cos(e)*sp,sin(e)*sp+45,sin(a)*cos(e)*sp],life:0.5+1.9*hash(i*7.7+5),k:i})}
const ARCS=[15.2,16.3,17.25,17.9,18.6,19.1,19.5,19.9,20.2,20.45,20.65,20.82,20.93];
const NOI=new Float32Array(4096);for(let i=0;i<4096;i++)NOI[i]=0.45+0.55*hash(i*1.137);

/* ---------- renderer state ---------- */
const cv=document.getElementById('cv'),ctx=cv.getContext('2d');
const q=new URLSearchParams(location.search);
let cols=0,rows=0,PW=0,PH=0,cwPx=0,chPx=0,dpr=1;
let zb,lum,idb,eb,hb,lb,img,px32,cellCh,cellG,cellP,fadeA=1,fadeB=0,curL=0;
let FX=1,FY=1,CX=0,CY=0,F=300,D_ASM=240,D_EX=300,TG_EX=[0,24,4];
const TG_ASM=[0,19.5,0],YAW0=-0.7,PITCH0=0.3;let YAWX=-1.05,PITCHX=0.3,portrait=false,EXOX=0,EXOY=0;
const SXa=new Float32Array(maxV),SYa=new Float32Array(maxV),IWa=new Float32Array(maxV),LDa=new Float32Array(maxV),FCa=new Float32Array(maxV);
const edgeOf=new Float32Array(NP+2);for(const p of parts)edgeOf[p.id]=p.edge;
const GLY=[];for(let c=32;c<127;c++)GLY.push(String.fromCharCode(c));
let masks=[],gvec=[],LUT=new Map();
// structure is drawn with line-like punctuation only (letters and digits read as noise), flat areas with a short density ramp
const STRUCT=Array.from("|/\\-_=+.,'`\":;~^<>()[]{}!*#").map(c=>c.charCodeAt(0)-32),RAMP=Array.from(' ..::--==++**##%@').map(c=>c.charCodeAt(0)-32);
const NR=9;

// The "alphabets" variant: every part is drawn from its own character set, so two parts with identical geometry
// (the four drum rollers, the two cabinet sides, the 24 screws) come out in visibly different characters.
const VARIANT=document.documentElement.dataset.variant==='alphabets';
const DIA=[['LINE',"|/\\-_=+.,'`\":;~^<>()[]{}!*#"],['A-Z','ABCDEFGHIJKLMNOPQRSTUVWXYZ'],['a-z','abcdefghijklmnopqrstuvwxyz'],['0-9','0123456789'],
  ['MATH','+-=<>*/\\^~%#&|'],['BRKT','()[]{}<>|/\\!?:;'],['AEFH','AEFHIKLMNTVWXYZ'],['BCDG','BCDGJOPQRSU'],['bdfh','bdfhijklt'],['aceg','acegmnopqrsuvwxyz'],
  ['HEX','0123456789ABCDEF'],['DOTS',".,:;'`\"!?i^~-"],['ALL',GLY.slice(1).join('')]].map(d=>({name:d[0],idx:Array.from(d[1]).map(c=>c.charCodeAt(0)-32),lut:new Map(),lev:[]}));
const DIA_OF={base:11,sideL:1,sideR:3,back:9,top:10,panel:5,cover:6,gasket:4,door:7,bulkF:8,lint:3,drum:2,belt:4,bulkR:5,ductR:10,rollFL:1,rollFR:2,rollRL:3,rollRR:4,
  motor:10,rotor:3,blower:4,housing:6,exhaust:9,idler:7,valve:1,burner:5,funnel:2,pipe:8,harness:0,cloth0:3,cloth1:7,cloth2:8,cloth3:9,cloth4:6};
const partDia=new Uint8Array(NP+2);
if(VARIANT)for(const p of parts)partDia[p.id]=p.screw?1+(p.id%11):DIA_OF[p.name]||0;
const diaName=p=>DIA[partDia[p.id]].name;
function buildGlyphs(){
  const fam='ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"DejaVu Sans Mono","Liberation Mono",monospace';
  const oc=document.createElement('canvas');oc.width=cwPx;oc.height=chPx;const o=oc.getContext('2d',{willReadFrequently:true});
  o.font='100px '+fam;const adv=o.measureText('M').width/100;let fpx=cwPx/adv;fpx=min(fpx,chPx*0.92);
  o.font=fpx+'px '+fam;const mt=o.measureText('Mg|'),asc=mt.fontBoundingBoxAscent||fpx*0.8,dsc=mt.fontBoundingBoxDescent||fpx*0.2;
  const base=Math.round((chPx-(asc+dsc))/2+asc);
  masks=[];gvec=[];const hw=cwPx/3,hh=chPx/3,dens=[];
  for(const g of GLY){o.clearRect(0,0,cwPx,chPx);o.fillStyle='#fff';o.textBaseline='alphabetic';o.fillText(g,(cwPx-o.measureText(g).width)/2,base);
    const d=o.getImageData(0,0,cwPx,chPx).data,m=new Uint8Array(cwPx*chPx),v=new Array(NR).fill(0),cnt=new Array(NR).fill(0);
    for(let y=0;y<chPx;y++)for(let x=0;x<cwPx;x++){const a=min(255,d[(y*cwPx+x)*4+3]*1.2);m[y*cwPx+x]=a;
      const r=min(2,floor(y/hh))*3+min(2,floor(x/hw));v[r]+=a/255;cnt[r]++}
    for(let k=0;k<NR;k++)v[k]/=cnt[k]||1;masks.push(m);gvec.push(v);dens.push(v.reduce((a,b)=>a+b,0)/NR)}
  const mx=new Array(NR).fill(0);for(const v of gvec)for(let k=0;k<NR;k++)mx[k]=max(mx[k],v[k]);
  for(const v of gvec)for(let k=0;k<NR;k++)v[k]/=mx[k]||1;
  LUT=new Map();
  // per alphabet: for each of 16 brightness levels, a few glyphs of about the right ink density; below the lightest glyph the fill thins out instead
  const dmax=max(...dens);
  for(const d of DIA){d.lut=new Map();d.lev=[null];const lo=min(...d.idx.map(g=>dens[g])),n=d.name==='ALL'?7:3;
    for(let L=1;L<=16;L++){const tg=L/16*dmax*0.85,c=d.idx.slice().sort((a,b)=>abs(dens[a]-tg)-abs(dens[b]-tg)).slice(0,n);d.lev.push({c,p:tg<lo?tg/lo:1})}}}
function nearestGlyph(key,list){
  let k=key;const v=new Array(NR);for(let i=NR-1;i>=0;i--){v[i]=((k&7)+0.5)/8;k>>=3}
  let best=0,bd=1e9;
  for(const g of list||STRUCT){const u=gvec[g];let d=0;for(let i=0;i<NR;i++){const e=u[i]-v[i];d+=e*e}if(d<bd){bd=d;best=g}}
  return best}

function camBasis(yaw,pitch,D,tg){
  const cp=cos(pitch),px=tg[0]+D*sin(yaw)*cp,py=tg[1]+D*sin(pitch),pz=tg[2]+D*cos(yaw)*cp;
  let fx=tg[0]-px,fy=tg[1]-py,fz=tg[2]-pz;const fl=Math.hypot(fx,fy,fz);fx/=fl;fy/=fl;fz/=fl;
  let rx=-fz,rz=fx;const rl=Math.hypot(rx,rz);rx/=rl;rz/=rl;
  const ux=-rz*fy,uy=rz*fx-rx*fz,uz=rx*fy;
  return[rx,0,rz,ux,uy,uz,fx,fy,fz,-(rx*px+rz*pz),-(ux*px+uy*py+uz*pz),-(fx*px+fy*py+fz*pz)]}
let labelMargin=0,topRows=3,botRows=2,slots=[],tags=[];
function extent(pts,yaw,pitch,D,tg){ // largest |screen offset| / allowed half-size, with F=1
  const V=camBasis(yaw,pitch,D,tg),lx=PW*(0.5-labelMargin),ly=(rows-topRows-botRows)*3;let r=0;
  for(const s of pts){const c=xf(V,s[0],s[1],s[2]);if(c[2]<1)return 1e9;
    r=max(r,(abs(c[0])+s[3])*3/c[2]/lx,(abs(c[1])+s[3])*3/c[2]/ly)}
  return r}
function resize(){
  dpr=min(2,window.devicePixelRatio||1);
  const W=max(200,window.innerWidth),H=max(150,window.innerHeight);
  const small=min(W,H)<700;dpr=min(small?3:2,window.devicePixelRatio||1,max(1,sqrt(3.4e6/(W*H))));
  const want=+q.get('cols')||clamp(max(W/(small?2.5:5),W/(H/168)),60,small?380:340); // enough rows on short, wide screens too
  cwPx=max(3,Math.round(W*dpr/want));chPx=cwPx*2;
  cols=floor(W*dpr/cwPx);rows=floor(H*dpr/chPx);
  cv.width=cols*cwPx;cv.height=rows*chPx;cv.style.width=cols*cwPx/dpr+'px';cv.style.height=rows*chPx/dpr+'px';
  PW=cols*3;PH=rows*6;
  zb=new Float32Array(PW*PH);lum=new Float32Array(PW*PH);eb=new Float32Array(PW*PH);idb=new Uint16Array(PW*PH);hb=new Uint8Array(PW*PH);lb=new Uint8Array(PW*PH);
  img=ctx.createImageData(cv.width,cv.height);px32=new Uint32Array(img.data.buffer);
  cellCh=new Uint8Array(cols*rows);cellP=new Uint8Array(cols*rows);cellG=new Uint8Array(cols*rows);
  buildGlyphs();
  topRows=3;botRows=3;
  portrait=rows*2>cols*1.15;YAWX=portrait?-0.1:-0.92;PITCHX=portrait?0.85:0.36;layout(portrait);
  CX=PW/2;CY=(topRows+(rows-topRows-botRows)/2)*6;
  // assembled framing sets the focal length; exploded framing sets how far the camera pulls back
  labelMargin=0;const box=[];for(const x of[-15.5,15.5])for(const y of[-0.5,39.5])for(const z of[-16.5,18.5])box.push([x,y,z,0]);
  let r=0;for(const y of[-0.07,0,0.07])r=max(r,extent(box,YAW0+y,PITCH0,D_ASM,TG_ASM));
  F=1/r;
  labelMargin=cols>=200?31/cols:cols>=100?17/cols:0.02;
  const pts=[];
  for(const p of parts){if(p.follow||p.screw)continue;const R=rodr(p.rt[0],p.rt[1],p.rt[2]);
    for(let c=0;c<8;c++){const v=xf(R,c&1?p.hi[0]:p.lo[0],c&2?p.hi[1]:p.lo[1],c&4?p.hi[2]:p.lo[2]);pts.push([p.tg[0]+v[0],p.tg[1]+v[1],p.tg[2]+v[2]])}}
  TG_EX=[0,22,0];for(const q of pts)for(let k=0;k<3;k++)TG_EX[k]+=(q[k]-(k===1?22:0))/pts.length*0;
  D_EX=400;const lx=PW*(0.5-labelMargin)*0.96,ly=(rows-topRows-botRows)*3*0.96;
  for(let it=0;it<6;it++){const V=camBasis(YAWX,PITCHX,D_EX,TG_EX);let x0=1e9,x1=-1e9,y0=1e9,y1=-1e9;
    for(const q of pts){const c=xf(V,q[0],q[1],q[2]),sx=3*F*c[0]/c[2],sy=3*F*c[1]/c[2];x0=min(x0,sx);x1=max(x1,sx);y0=min(y0,sy);y1=max(y1,sy)}
    EXOX=-(x0+x1)/2;EXOY=(y0+y1)/2;D_EX*=max((x1-x0)/2/lx,(y1-y0)/2/ly)}
  FX=F*3;FY=F*3;
  layoutLabels()}

/* ---------- rasteriser ---------- */
const NEAR=4;
let Lx=0,Ly=0,Lz=1;
function drawMesh(p,M,glass){
  const P=p.P,N=p.N,Tr=p.Tr,Gr=p.Gr,nv=P.length/3,nt=Tr.length/3,alb=p.mat,idBase=p.id<<5;
  const m0=M[0],m1=M[1],m2=M[2],m3=M[3],m4=M[4],m5=M[5],m6=M[6],m7=M[7],m8=M[8],tx=M[9],ty=M[10],tz=M[11];
  for(let v=0,i=0;v<nv;v++,i+=3){
    const x=P[i],y=P[i+1],z=P[i+2],cx=m0*x+m1*y+m2*z+tx,cy=m3*x+m4*y+m5*z+ty,cz=m6*x+m7*y+m8*z+tz;
    const nx=N[i],ny=N[i+1],nz=N[i+2],ax=m0*nx+m1*ny+m2*nz,ay=m3*nx+m4*ny+m5*nz,az=m6*nx+m7*ny+m8*nz;
    LDa[v]=ax*Lx+ay*Ly+az*Lz;FCa[v]=-(ax*cx+ay*cy+az*cz);
    if(cz<NEAR){IWa[v]=-1;continue}
    const iw=1/cz;IWa[v]=iw;SXa[v]=CX+FX*cx*iw;SYa[v]=CY-FY*cy*iw}
  const W=PW,H=PH;
  for(let t=0,i=0;t<nt;t++,i+=3){
    const a=Tr[i],b=Tr[i+1],c=Tr[i+2],wa=IWa[a],wb=IWa[b],wc=IWa[c];
    if(wa<0||wb<0||wc<0)continue;
    const ax=SXa[a],ay=SYa[a],bx=SXa[b],by=SYa[b],cx=SXa[c],cy=SYa[c];
    const area=(bx-ax)*(cy-ay)-(by-ay)*(cx-ax);if(area>-1e-7&&area<1e-7)continue;
    let x0=min(ax,bx,cx),x1=max(ax,bx,cx),y0=min(ay,by,cy),y1=max(ay,by,cy);
    if(x1<0||y1<0||x0>=W||y0>=H)continue;
    x0=max(0,floor(x0));x1=min(W-1,Math.ceil(x1));y0=max(0,floor(y0));y1=min(H-1,Math.ceil(y1));
    const s=FCa[a]+FCa[b]+FCa[c]>=0?1:-1;let la,lb,lc;
    if(glass){la=0.05+0.5*Math.pow(abs(LDa[a]),7);lb=0.05+0.5*Math.pow(abs(LDa[b]),7);lc=0.05+0.5*Math.pow(abs(LDa[c]),7)}
    else{const k=s>0?alb:alb*0.72;la=k*(0.2+0.8*max(0,s*LDa[a]));lb=k*(0.2+0.8*max(0,s*LDa[b]));lc=k*(0.2+0.8*max(0,s*LDa[c]))}
    const inv=1/area,id=idBase|Gr[t];
    const e0x=-(cy-by)*inv,e0y=(cx-bx)*inv,e1x=-(ay-cy)*inv,e1y=(ax-cx)*inv;
    const px=x0+0.5,py=y0+0.5;
    let r0=((cx-bx)*(py-by)-(cy-by)*(px-bx))*inv,r1=((ax-cx)*(py-cy)-(ay-cy)*(px-cx))*inv;
    for(let y=y0;y<=y1;y++){
      let l0=r0,l1=r1,o=y*W+x0;
      for(let x=x0;x<=x1;x++,o++,l0+=e0x,l1+=e1x){
        const l2=1-l0-l1;if(l0<-1e-5||l1<-1e-5||l2<-1e-5)continue;
        const w=l0*wa+l1*wb+l2*wc;
        if(w>zb[o]){
          if(glass)lum[o]=lum[o]*0.8+l0*la+l1*lb+l2*lc;
          else{zb[o]=w;lum[o]=l0*la+l1*lb+l2*lc;idb[o]=id}}}
      r0+=e0y;r1+=e1y}}}
function line2(x0,y0,w0,x1,y1,w1,l,bias){
  const dx=x1-x0,dy=y1-y0,n=Math.ceil(max(abs(dx),abs(dy)));
  if(n>6000||(x0<0&&x1<0)||(y0<0&&y1<0)||(x0>=PW&&x1>=PW)||(y0>=PH&&y1>=PH))return;
  const inv=n?1/n:0;
  for(let i=0;i<=n;i++){const f=i*inv,x=floor(x0+dx*f),y=floor(y0+dy*f);
    if(x<0||y<0||x>=PW||y>=PH)continue;const o=y*PW+x;
    const w=w0+(w1-w0)*f;if(w*bias>=zb[o]){const v=l*clamp(fadeA-fadeB/w,0.4,1);if(v>eb[o]){eb[o]=v;lb[o]=curL}}}}
function line3(M,ax,ay,az,bx,by,bz,l,bias){
  let x0=M[0]*ax+M[1]*ay+M[2]*az+M[9],y0=M[3]*ax+M[4]*ay+M[5]*az+M[10],z0=M[6]*ax+M[7]*ay+M[8]*az+M[11];
  let x1=M[0]*bx+M[1]*by+M[2]*bz+M[9],y1=M[3]*bx+M[4]*by+M[5]*bz+M[10],z1=M[6]*bx+M[7]*by+M[8]*bz+M[11];
  if(z0<NEAR&&z1<NEAR)return;
  if(z0<NEAR){const f=(NEAR-z0)/(z1-z0);x0+=(x1-x0)*f;y0+=(y1-y0)*f;z0=NEAR}
  if(z1<NEAR){const f=(NEAR-z1)/(z0-z1);x1+=(x0-x1)*f;y1+=(y0-y1)*f;z1=NEAR}
  line2(CX+FX*x0/z0,CY-FY*y0/z0,1/z0,CX+FX*x1/z1,CY-FY*y1/z1,1/z1,l,bias||1.0018)}
function puff(V,x,y,z,r,a,k){
  const c=xf(V,x,y,z);if(c[2]<NEAR||a<0.004)return;
  const w=1/c[2],sx=CX+FX*c[0]*w,sy=CY-FY*c[1]*w,rx=FX*r*w,ry=FY*r*w;
  const x0=max(0,floor(sx-rx)),x1=min(PW-1,Math.ceil(sx+rx)),y0=max(0,floor(sy-ry)),y1=min(PH-1,Math.ceil(sy+ry));
  const ox=floor(hash(k)*64),oy=floor(hash(k+0.5)*64),ir=1/rx,jr=1/ry;
  for(let yy=y0;yy<=y1;yy++){const dy=(yy-sy)*jr,o=yy*PW;
    for(let xx=x0;xx<=x1;xx++){const dx=(xx-sx)*ir,d=1-dx*dx-dy*dy;if(d<=0||zb[o+xx]>w)continue;
      lum[o+xx]+=a*d*d*NOI[(((yy>>1)+oy)&63)<<6|(((xx>>1)+ox)&63)]}}}

/* ---------- text overlay ---------- */
function band(y){if(y>=0&&y<rows)for(let x=0;x<cols;x++){cellCh[y*cols+x]=0;cellG[y*cols+x]=0;cellP[y*cols+x]=0}}
function put(x,y,s,g){if(y<0||y>=rows)return;for(let i=0;i<s.length;i++){const xx=x+i;if(xx<0||xx>=cols)continue;const c=s.charCodeAt(i);if(c<32||c>126)continue;cellCh[y*cols+xx]=c-32;cellG[y*cols+xx]=g;cellP[y*cols+xx]=0}}
const putR=(x,y,s,g)=>put(x-s.length+1,y,s,g);
const bar=(v,n)=>{const k=Math.round(clamp(v,0,1)*n);return'['+'#'.repeat(k)+'.'.repeat(n-k)+']'};
const pad=(v,n)=>String(v).padStart(n,'0');
const FAULTS=[[13.0,'W01 ROLLER BEARING NOISE'],[14.4,'W02 BELT GLAZING / SLIP 4%'],[15.5,'E11 EXHAUST RESTRICTED: LINT'],[16.4,'E23 IDLER SPRING FATIGUE'],[T_LATCH,'E31 DOOR LATCH FAILURE'],
  [18.0,'E40 MOTOR OVERCURRENT 9.8 A'],[T_SOCK,'E44 LOAD LOSS: 1 SOCK'],[19.2,'E52 HI-LIMIT THERMOSTAT OPEN'],[19.8,'E60 BELT SEPARATION'],[20.3,'E77 FLAME SENSE LOST'],[20.7,'E99 STRUCTURAL'],[T_BOOM,'*** CONTAINMENT LOST ***']];
const PHN=['POWER-ON SELF TEST','ACCELERATED LIFE TEST','FAILURE CASCADE','RAPID UNSCHEDULED DISASSEMBLY','EXPLODED VIEW / INSPECTION','REASSEMBLY'];
const phaseOf=t=>t<T_RUN?0:t<T_FAIL?1:t<T_BOOM?2:t<T_LAB?3:t<T_RE?4:5;
function layoutLabels(){
  tags=parts.filter(p=>(p.label||(VARIANT&&p.name.startsWith('roll')))&&!p.follow&&p.name!=='base').map(p=>({p,text:(p.label||'D-15 ').slice(0,5)+p.sl+(VARIANT?' ['+diaName(p)+']':'')}));
  slots=[];const V=camBasis(YAWX,PITCHX,D_EX,TG_EX),short=cols<200,L=[],R=[];
  const list=parts.filter(p=>p.label&&!p.follow);
  const keep=cols>=100?list:list.filter(p=>/DRUM$|MOTOR|BLOWER W|VALVE|BELT|DOOR|SOCK|TOP|FUNNEL|REAR P/.test(p.sl));
  for(const p of keep){const c=xf(V,p.tg[0]+p.c[0],p.tg[1]+p.c[1],p.tg[2]+p.c[2]),sx=(CX+EXOX+F*3*c[0]/c[2])/3,sy=(CY+EXOY-F*3*c[1]/c[2])/6;
    (sx<cols/2?L:R).push({p,sy,text:VARIANT?(short?'':p.label.slice(0,5))+p.sl+' ['+diaName(p)+']':short?p.sl:p.label})}
  const place=(A,left)=>{A.sort((a,b)=>a.sy-b.sy);const top=topRows+1,bot=rows-botRows-2,gap=A.length*2>bot-top?1:2;let prev=top-gap;
    for(const s of A){s.row=max(prev+gap,Math.round(s.sy));prev=s.row}
    let over=prev-bot;for(let i=A.length-1;i>=0&&over>0;i--){A[i].row=min(A[i].row,bot-(A.length-1-i)*gap)}
    A.forEach(s=>{s.left=left;slots.push(s)})};
  place(L,true);place(R,false);
  slots.sort((a,b)=>a.row-b.row);slots.forEach((s,i)=>s.order=i)}
function drawLabels(t,V){
  if(t>T_TOUR+0.9&&t<T_RE+1.2){ // inspection pass: tags ride with the parts
    const fd=sm(T_TOUR+0.9,T_TOUR+1.6,t)*(1-sm(T_RE+0.4,T_RE+1.2,t)),used=[];
    for(const s of tags){const p=s.p,m=p._m,c=xf(V,m[0]*p.c[0]+m[1]*p.c[1]+m[2]*p.c[2]+m[9],m[3]*p.c[0]+m[4]*p.c[1]+m[5]*p.c[2]+m[10],m[6]*p.c[0]+m[7]*p.c[1]+m[8]*p.c[2]+m[11]);
      if(c[2]<NEAR)continue;const ax=Math.round((CX+FX*c[0]/c[2])/3),ay=Math.round((CY-FY*c[1]/c[2])/6),tx=ax+3,ty=ay-2;
      if(ax<4||tx+s.text.length>cols-2||ty<topRows+1||ay>rows-4)continue;
      if(used.some(u=>abs(u[1]-ty)<3&&tx<u[2]+5&&tx+s.text.length>u[0]-5))continue;used.push([tx,ty,tx+s.text.length]);
      put(tx-1,ty,' '+s.text+' ',floor(235*fd));put(ax+1,ay-1,'/',floor(160*fd));put(ax,ay,'o',floor(255*fd))}
    return}
  if(t<T_LAB-0.6||t>T_TOUR+0.9)return;
  const fade=1-sm(T_TOUR,T_TOUR+0.9,t);
  for(const s of slots){const a=(t-(T_LAB-0.6)-s.order*0.11);if(a<=0)continue;
    const n=min(s.text.length,floor(a*60)),g=floor((cols<100?170:215)*fade);
    const txt=s.text.slice(0,n),lx=s.left?1:cols-2;
    put(s.left?lx:lx-s.text.length+1,s.row,txt,g);
    if(n<s.text.length||cols<100)continue;
    const m=s.p._m,c=xf(V,m[0]*s.p.c[0]+m[1]*s.p.c[1]+m[2]*s.p.c[2]+m[9],m[3]*s.p.c[0]+m[4]*s.p.c[1]+m[5]*s.p.c[2]+m[10],m[6]*s.p.c[0]+m[7]*s.p.c[1]+m[8]*s.p.c[2]+m[11]);
    if(c[2]<NEAR)continue;
    const ax=Math.round((CX+FX*c[0]/c[2])/3),ay=Math.round((CY-FY*c[1]/c[2])/6);
    let x=s.left?lx+s.text.length+1:lx-s.text.length-1,y=s.row;const dir=s.left?1:-1;
    if((ax-x)*dir<2)continue;
    const dy=ay-y,diag=min(abs(dy),abs(ax-x)),hl=abs(ax-x)-diag,sy=dy>0?1:-1,lg=floor(95*fade);
    const dot=(xx,yy,ch)=>{if(xx<0||yy<0||xx>=cols||yy>=rows)return;const o=yy*cols+xx;if(!cellCh[o]){cellCh[o]=ch.charCodeAt(0)-32;cellG[o]=lg;cellP[o]=0}};
    let st=0;
    for(let i=0;i<hl;i++){if(st++%2===0)dot(x,y,'.');x+=dir}
    for(let i=0;i<diag;i++){y+=sy;dot(x,y,dir*sy>0?'\\':'/');x+=dir}
    while(y!==ay){y+=sy;dot(x-dir,y,'|')}
    const o=ay*cols+ax;if(ax>=0&&ay>=0&&ax<cols&&ay<rows){cellCh[o]='o'.charCodeAt(0)-32;cellG[o]=floor(255*fade)}}}
function hud(t,V){
  const big=cols>=120,ph=phaseOf(t),w=wear(t),G=200,D=120;
  const glitch=s=>{if(t<T_BOOM-1.2||t>=T_BOOM+0.4)return s;const pr=0.3*sm(T_BOOM-1.2,T_BOOM,t),fr=floor(t*20);let o='';
    for(let i=0;i<s.length;i++)o+=hash(fr*3.1+i*7.7+s.length)<pr&&s[i]!==' '?GLY[1+floor(hash(fr+i*3.3)*93)]:s[i];return o};
  band(0);band(1);band(rows-1);if(t<T_BOOM&&t>=T_RUN)band(2);
  put(1,0,VARIANT?(big?'TUMBLE DRYER / GAS / EVERY PART IN ITS OWN ALPHABET':'DRYER / 12 ALPHABETS'):big?'TUMBLE DRYER / GAS / 7.4 CU.FT / FRONT LOAD':'GAS TUMBLE DRYER',G);
  putR(cols-2,0,(big?'PHASE ':'')+(ph+1)+'/6 '+PHN[ph],ph===2&&floor(t*4)%2?255:G);
  const run=clamp((t-T_RUN)/(T_BOOM-T_RUN),0,1),cyc=t<T_BOOM?floor(14212*Math.pow(run,3.2)):14212;
  if(t<T_BOOM){
    const rpm=drumW(t)*60/TAU,g=0.2*sm(0.8,T_RUN,t)+8.4*w*w*w,tmp=21+37*sm(1,5,t)+140*w*w;
    if(t<T_RUN){const steps=['ROM','DRUM MOTOR','GAS VALVE','IGNITER','THERMISTOR','DOOR SWITCH'],k=min(steps.length,floor(t/T_RUN*(steps.length+1)));
      put(1,1,'SELF TEST '+steps.slice(0,k).map(s=>s+' OK').join('  ').slice(0,cols-13),D)}
    else{
      put(1,1,glitch('CYCLE '+pad(cyc,5)+'   YEARS '+(cyc/1250).toFixed(1).padStart(4)+'   DRUM '+rpm.toFixed(0).padStart(3)+' RPM'),G);
      put(1,2,glitch('EXH '+tmp.toFixed(0).padStart(3)+' C   VIB '+g.toFixed(1)+' G '+(big?bar(g/8.6,12):'')+(big?'   BELT WEAR '+bar(Math.pow(w,0.7),12):'')),D+30)}
    const shown=FAULTS.filter(f=>t>=f[0]),nmax=cols>=100?7:3;
    shown.slice(-nmax).forEach((f,i,a)=>{const fresh=t-f[0]<0.6&&floor(t*10)%2;putR(cols-2,2+i,' '+f[1],fresh?255:i===a.length-1?210:110)})}
  else{
    if(t<T_LAB)put(1,1,'CYCLE '+pad(cyc,5)+'   DRUM '+(drumW(t)*60/TAU).toFixed(0).padStart(3)+' RPM   CONTAINMENT LOST',floor(t*6)%2?255:G);
    else if(t<T_RE){put(1,1,VARIANT?(big?'FIG.2  ONE MACHINE, 12 ALPHABETS: ':'')+'IDENTICAL PARTS, DIFFERENT CHARACTERS':(big?'FIG.1  ':'')+'CABINET, DRUM, DRIVE AND BURNER ASSEMBLIES',D+30);
      const a=t-T_LAB-2.2;if(a>0&&big){const s1='CAUSE OF FAILURE   14,212 CYCLES / 11.4 YEARS / LINT SERVICE: NEVER',s2='ASSEMBLIES 26   FASTENERS '+SCR.length+'   SERVICEABLE 0';
        band(rows-3);band(rows-2);put(1,rows-3,s1.slice(0,floor(a*45)),D+20);put(1,rows-2,s2.slice(0,max(0,floor((a-1.6)*45))),D+20)}}
    else{const d=t>T_RE+3.9;put(1,1,d?'REASSEMBLED.  RETURNED TO SERVICE.  CYCLE 00000':'REASSEMBLING...  TORQUE '+SCR.length+' FASTENERS',d&&floor(t*4)%2?255:G)}}
  // timeline
  const n=cols-(big?34:4),pos=floor(t/T_END*n);let s='';
  const marks=[T_RUN,T_FAIL,T_BOOM,T_LAB,T_TOUR,T_RE].map(x=>floor(x/T_END*n));
  for(let i=0;i<n;i++)s+=i===pos?'>':marks.includes(i)?'|':i<pos?'=':'.';
  put(1,rows-1,'['+s+']',D);if(big)putR(cols-2,rows-1,(paused?'PAUSED  ':'')+'SPACE PAUSE  </> SCRUB',90);
  drawLabels(t,V)}

/* ---------- one frame ---------- */
let paused=false,lastStats={};
function render(t){
  t=((t%T_END)+T_END)%T_END;
  zb.fill(0);lum.fill(0);eb.fill(0);idb.fill(0);lb.fill(0);curL=0;
  const dist=R=>3*F*R/(min(PW,PH)*0.45); // camera distance at which a sphere of radius R fills the short side
  const sA=byName.sideL,sB=byName.sideR,TWIN=[(sA.tg[0]+sB.tg[0])/2,(sA.tg[1]+sB.tg[1])/2,(sA.tg[2]+sB.tg[2])/2];
  // camera: keyframed poses [t, target, distance, yaw, pitch, exploded-frame offset weight]
  const w=wear(t),KEY=[[0,TG_ASM,D_ASM,YAW0,PITCH0,0],[T_FAIL,TG_ASM,D_ASM,YAW0,PITCH0,0],[T_BOOM,TG_ASM,D_ASM*0.9,YAW0-0.06,PITCH0,0],
    [T_BOOM+1.5,TG_EX,D_EX,YAWX,PITCHX,1],[T_TOUR,TG_EX,D_EX,YAWX,PITCHX,1],
    [T_TOUR+1.9,TWIN,dist(portrait?26:30),YAWX,portrait?0.5:0.6,0],
    [T_TOUR+4,[0,21,50],dist(30),-0.72,0.3,0],[T_TOUR+6.2,[0,portrait?44:26,2],dist(27),-0.98,0.3,0],
    [T_TOUR+8.2,[-4.5,8,24],dist(12),-1.25,0.16,0],[T_TOUR+10.4,[-6,8,-10],dist(12),-1.3,0.16,0],
    [T_TOUR+11.8,[15,8,20],dist(11),0.9,0.22,0],[T_TOUR+13.6,[15,8,-9],dist(12),1.05,0.22,0],[T_RE+0.2,[8,9,0],dist(22),0.5,0.3,0],
    [T_RE+3.6,TG_ASM,D_ASM,YAW0,PITCH0,0],[T_END,TG_ASM,D_ASM,YAW0,PITCH0,0]];
  let ki=0;while(ki<KEY.length-2&&t>=KEY[ki+1][0])ki++;
  const A=KEY[ki],B=KEY[ki+1],u=sm(A[0],B[0],t),k=lerp(A[5],B[5],u);
  const yaw=lerp(A[3],B[3],u)+0.07*sin(TAU*2*t/T_END)+(t>T_BOOM&&t<T_RE?0.07*sin((t-T_BOOM)*0.5):0),pitch=lerp(A[4],B[4],u);
  const D=Math.exp(lerp(Math.log(A[2]),Math.log(B[2]),u)),tg=[lerp(A[1][0],B[1][0],u),lerp(A[1][1],B[1][1],u),lerp(A[1][2],B[1][2],u)];
  const V=camBasis(yaw,pitch,D,tg);
  {const span=clamp(D*0.45,70,170),z0=D-span*0.45;fadeB=0.6/span;fadeA=1+z0*fadeB}
  const cx0=CX,cy0=CY,fr=floor(t*60),sk=t>=T_BOOM?PH*0.05*exp(-(t-T_BOOM)*3.2):t<T_BOOM?PH*0.004*w*w*w:0;
  CX+=sh(fr*2.1)*sk+k*EXOX;CY+=sh(fr*2.1+9)*sk+k*EXOY;
  { // light, in camera space
    const l=[0.5,0.72,0.55],n=Math.hypot(l[0],l[1],l[2]);Lx=(V[0]*l[0]+V[1]*l[1]+V[2]*l[2])/n;Ly=(V[3]*l[0]+V[4]*l[1]+V[5]*l[2])/n;Lz=(V[6]*l[0]+V[7]*l[1]+V[8]*l[2])/n}
  const S=shakeM(t);
  for(const p of parts)partM(p,t,S);
  for(const p of parts)if(!p.glass&&p.Tr.length)drawMesh(p,mul(V,p._m),false);
  // floor grid, scorch, then the lines that belong to parts
  for(let gx=-96;gx<=96;gx+=12)for(let gz=-96;gz<=96;gz+=12){line3(V,gx-1.4,0,gz,gx+1.4,0,gz,0.26,1);line3(V,gx,0,gz-1.4,gx,0,gz+1.4,0.26,1)}
  if(t>=T_BOOM){const a=t-T_BOOM,f=min(1,a*8)*(1-sm(T_RE+3,T_END,t));
    for(let i=0;i<28;i++){const an=i/28*TAU+sh(i)*0.1,r0=5+4*hash(i+1),r1=14+22*hash(i+2);line3(V,r0*cos(an),0.02,r0*sin(an),r1*cos(an),0.02,r1*sin(an),0.42*f,1)}
    const R=10+170*(1-exp(-a*2.6)),rl=0.9*exp(-a*2.2);
    if(rl>0.02)for(let i=0;i<72;i++){const a0=i/72*TAU,a1=(i+1)/72*TAU;line3(V,R*cos(a0),0.05,R*sin(a0),R*cos(a1),0.05,R*sin(a1),rl,1)}}
  if(t>T_BOOM+2.5&&t<T_RE+1){const f=sm(T_BOOM+2.5,T_LAB,t)*(1-sm(T_RE,T_RE+1,t)),ch=['back','ductR','bulkR','drum','bulkF','cover','gasket','door'];
    for(let i=0;i<ch.length-1;i++){const a=byName[ch[i]],b=byName[ch[i+1]],pa=xf(a._m,a.c[0],a.c[1],a.c[2]),pb=xf(b._m,b.c[0],b.c[1],b.c[2]);
      for(let k=0;k<12;k+=2){const u=k/12,v=(k+1.1)/12;line3(V,lerp(pa[0],pb[0],u),lerp(pa[1],pb[1],u),lerp(pa[2],pb[2],u),lerp(pa[0],pb[0],v),lerp(pa[1],pb[1],v),lerp(pa[2],pb[2],v),0.5*f,1)}}}
  for(const p of parts){const L=p.L;if(!L.length)continue;curL=p.id;const M=mul(V,p._m);for(let i=0;i<L.length;i+=7)line3(M,L[i],L[i+1],L[i+2],L[i+3],L[i+4],L[i+5],L[i+6])}
  curL=0;
  // sparks
  if(t<T_BOOM){for(let b=0;b<ARCS.length;b++){const a=t-ARCS[b];if(a<0||a>0.55)continue;const src=xf(S,...SRC[(b*2)%3]);
      for(let i=0;i<16;i++){const k2=b*31+i,d=[sh(k2*1.1)*22,10+hash(k2*1.7)*26,sh(k2*2.3)*22],a2=max(0,a-0.035);
        line3(V,src[0]+d[0]*a,src[1]+d[1]*a-45*a*a,src[2]+d[2]*a,src[0]+d[0]*a2,src[1]+d[1]*a2-45*a2*a2,src[2]+d[2]*a2,1-a*1.6,1)}}}
  else{const a=warp(t-T_BOOM);
    for(const s of SPARKS){if(a>s.life)continue;const P=(u)=>{const e=(1-exp(-1.6*u))/1.6;return[s.d[0]*e,max(0.1,abs(14+s.d[1]*e-26*u*u)),s.d[2]*e]};
      const p1=P(a),p0=P(max(0,a-0.03-0.02*hash(s.k)));line3(V,p1[0],p1[1],p1[2],p0[0],p0[1],p0[2],1-0.7*a/s.life,1)}}
  // outlines from id and depth steps; where one part passes in front of another, the far side is blanked for
  // two samples so overlapping parts stay separate (the halo of a technical illustration)
  const W=PW,H=PH,N=W*H;hb.fill(0);
  const fillK=lerp(lerp(0.62,0.46,sm(T_BOOM,T_BOOM+2,t)),0.3,sm(T_TOUR,T_TOUR+2,t))+0.32*sm(T_RE+0.5,T_RE+3.5,t);
  const sil=(n,f,d)=>{const pn=idb[n]>>5;let v=edgeOf[pn];if(v>eb[n])eb[n]=v;
    if(idb[f]>>5!==pn){hb[f]=1;const g=f+d;if(g>=0&&g<N&&zb[g]<zb[n]&&idb[g]>>5!==pn)hb[g]=1}};
  for(let y=0;y<H-1;y++){let o=y*W;for(let x=0;x<W-1;x++,o++){
    const a=idb[o],b=idb[o+1],c=idb[o+W];
    if(a!==b){if((a>>5)!==(b>>5)){if(zb[o]>zb[o+1])sil(o,o+1,1);else sil(o+1,o,-1)}else{const j=zb[o]>zb[o+1]?o:o+1,v=0.6*edgeOf[a>>5];if(v>eb[j])eb[j]=v}}
    else if(a){const d=1/zb[o]-1/zb[o+1];if(d>1.1||d<-1.1){const j=d<0?o:o+1,v=0.85*edgeOf[a>>5];if(v>eb[j])eb[j]=v}}
    if(a!==c){if((a>>5)!==(c>>5)){if(zb[o]>zb[o+W])sil(o,o+W,W);else sil(o+W,o,-W)}else{const j=zb[o]>zb[o+W]?o:o+W,v=0.6*edgeOf[a>>5];if(v>eb[j])eb[j]=v}}
    else if(a){const d=1/zb[o]-1/zb[o+W];if(d>1.1||d<-1.1){const j=d<0?o:o+W,v=0.85*edgeOf[a>>5];if(v>eb[j])eb[j]=v}}}}
  // compose, with far things dimmer than near ones
  for(let o=0;o<N;o++){
    if(hb[o]&&!(eb[o]>0.99&&idb[o])){lum[o]=0;continue}
    const f=lum[o]*fillK,e=eb[o],v=e>f?e:f;
    lum[o]=zb[o]>0?v*clamp(fadeA-fadeB/zb[o],0.4,1):v}
  for(const p of parts)if(p.glass)drawMesh(p,mul(V,p._m),true);
  // smoke before, fireball after
  if(t>14&&t<T_BOOM+3)for(const pf of PUFFS){const a=t-pf.b;if(a<0||a>2.6)continue;const s=xf(shakeM(pf.b),...SRC[pf.s]);
    puff(V,s[0]+sh(pf.k)*2+sin(a*2+pf.k)*1.2,s[1]+1+7.5*a,s[2]+sh(pf.k+1)*2-2*a,1.6+3.2*a,0.42*sin(PI*a/2.6)*(0.4+0.6*wear(pf.b)),pf.k)}
  if(t>=T_BOOM){const a=warp(t-T_BOOM),ar=t-T_BOOM;
    if(ar<16)for(const f of FIRE){const e=(1-exp(-2.2*a))/2.2;
      puff(V,f.d[0]*e,14+f.d[1]*e+2.2*a,f.d[2]*e,4+15*(1-exp(-1.8*a)),0.95*exp(-2.6*a)+0.16*exp(-0.5*a)*sm(0,0.3,a),f.k)}
    const fl=exp(-ar*7);
    if(fl>0.01){const c=xf(V,0,16,0),sx=CX+FX*c[0]/c[2],sy=CY-FY*c[1]/c[2],ir=1/(PW*0.75);
      for(let y=0;y<H;y++){const dy=(y-sy)*ir,o=y*W;for(let x=0;x<W;x++){const dx=(x-sx)*ir,d2=dx*dx+dy*dy;if(d2<1.3)lum[o+x]+=fl*1.6*(1.15-sqrt(d2))}}}}
  // cells: nine sample regions -> nearest glyph shape (or the density ramp where the cell is flat); brightness from the peak sample
  let filled=0;const v=new Float32Array(NR),fq=floor(t*12);
  for(let cy=0;cy<rows;cy++)for(let cx=0;cx<cols;cx++){
    const o=cy*6*W+cx*3;let pk=0,mx=0,mn=9,sum=0,pi=o;
    for(let r=0;r<3;r++)for(let c=0;c<3;c++){const i=o+r*2*W+c,a=lum[i],b=lum[i+W],m=(a+b)*0.5;
      v[r*3+c]=m;sum+=m;if(m>mx)mx=m;if(m<mn)mn=m;if(a>pk){pk=a;pi=i}if(b>pk){pk=b;pi=i+W}}
    const ci=cy*cols+cx;
    if(mx<0.02){cellCh[ci]=0;cellG[ci]=0;cellP[ci]=0;continue}
    const pid=(idb[pi]>>5)||lb[pi];cellP[ci]=pid;
    let g;
    if(mx-mn<0.07+0.22*mx){const lv=min(16,floor(min(1,sum/NR*1.3)*16.99));
      if(!VARIANT)g=RAMP[lv];
      else if(!lv)g=0;
      else{const e=DIA[pid?partDia[pid]:12].lev[lv],k=pid?0:fq*0.37;g=hash(cx*7.13+cy*131.7+k)>e.p?0:e.c[floor(hash(cx*3.7+cy*17.3+1+k)*e.c.length)]}
      cellG[ci]=floor(255*clamp(0.1+1.0*Math.pow(min(1,sum/NR),0.75),0,1))}
    else{let key=0;const sc=min(1,mx*1.7)/mx;
      for(let i=0;i<NR;i++){const n=v[i]/mx,e=n*n*mx*sc;key=key<<3|min(7,floor(e*8))}
      if(VARIANT&&pid&&partDia[pid]){const d=DIA[partDia[pid]];g=d.lut.get(key);if(g===undefined){g=nearestGlyph(key,d.idx);d.lut.set(key,g)}}
      else{g=LUT.get(key);if(g===undefined){g=nearestGlyph(key);LUT.set(key,g)}}
      cellG[ci]=floor(255*clamp(0.2+0.85*Math.pow(min(1,pk),0.8),0,1))}
    cellCh[ci]=g;if(g)filled++}
  hud(t,V);CX=cx0;CY=cy0;
  // blit
  px32.fill(0xFF000000);
  const CWp=cv.width;
  for(let cy=0;cy<rows;cy++)for(let cx=0;cx<cols;cx++){const ci=cy*cols+cx,ch=cellCh[ci];if(!ch)continue;
    const m=masks[ch],g=cellG[ci];let mo=0;
    for(let y=0;y<chPx;y++){let o=(cy*chPx+y)*CWp+cx*cwPx;
      for(let x=0;x<cwPx;x++,o++,mo++){const a=m[mo];if(a){const u=(a*g)>>8;px32[o]=0xFF000000|u<<16|u<<8|u}}}}
  ctx.putImageData(img,0,0);
  lastStats={t,cols,rows,filled,phase:phaseOf(t)}}

/* ---------- loop, input, test hooks ---------- */
let tNow=+q.get('t')||0,last=0,speed=+q.get('speed')||1,ms=0;
if(q.has('t'))paused=true;
function tick(now){
  const dt=min(0.1,(now-last)/1000||0);last=now;
  if(!paused)tNow=(tNow+dt*speed)%T_END;
  const a=performance.now();render(tNow);ms=ms*0.9+(performance.now()-a)*0.1;
  requestAnimationFrame(tick)}
addEventListener('resize',()=>{resize();render(tNow)});
addEventListener('keydown',e=>{
  if(e.key===' '){paused=!paused;e.preventDefault()}
  else if(e.key==='ArrowRight'||e.key==='.'||e.key==='>')tNow=(tNow+(e.shiftKey?0.1:1))%T_END;
  else if(e.key==='ArrowLeft'||e.key===','||e.key==='<')tNow=(tNow-(e.shiftKey?0.1:1)+T_END)%T_END;
  else if(e.key==='r')tNow=0});
cv.addEventListener('pointerdown',()=>{paused=!paused});
window.__dryer={
  T:{T_RUN,T_FAIL,T_LATCH,T_BOOM,T_LAB,T_TOUR,T_RE,T_END},
  seek(t){paused=true;tNow=t;render(t);return lastStats},
  text(){const out=[];for(let y=0;y<rows;y++){let s='';for(let x=0;x<cols;x++)s+=GLY[cellCh[y*cols+x]];out.push(s)}return out},
  greys(){return Array.from(cellG)},
  variant:VARIANT,alphabets:DIA.map(d=>d.name),alphabetOf(n){return byName[n]?diaName(byName[n]):null},
  charsOf(n){const id=byName[n].id,m={};for(let i=0;i<cellP.length;i++)if(cellP[i]===id&&cellCh[i]){const c=GLY[cellCh[i]];m[c]=(m[c]||0)+1}return m},
  stats(){return Object.assign({ms,parts:NP,tris:parts.reduce((a,p)=>a+p.Tr.length/3,0),lines:parts.reduce((a,p)=>a+p.L.length/7,0),cwPx,chPx,dpr},lastStats)},
  play(){paused=false},pause(){paused=true}};
resize();requestAnimationFrame(tick);
})();
