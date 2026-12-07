// Mesh builder ported 1:1 from the reference renderer: boxes, surfaces of revolution, a plate with a round
// hole, swept tubes, ribbons, fan fins and lumpy blobs, plus loose 3D detail lines. Every triangle carries a
// face-group id (a new group starts at each crease) which the ASCII pass uses to draw crease outlines.
import * as THREE from 'three';
import { TAU, PI, clamp, sh, I, xf } from '../core/math.js';
const { sin, cos, abs, min, max } = Math;

export class MB{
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

// Turn a finished builder into Three.js geometry. `gid` is the per-vertex face group, `lum` the per-vertex
// brightness of a detail line.
export function toGeometry(mb) {
  const nv = mb.p.length / 3, gid = new Float32Array(nv);
  for (let t = 0; t < mb.g.length; t++) for (let k = 0; k < 3; k++) gid[mb.t[t * 3 + k]] = mb.g[t];
  let mesh = null, lines = null;
  if (nv) {
    mesh = new THREE.BufferGeometry();
    mesh.setAttribute('position', new THREE.Float32BufferAttribute(mb.p, 3));
    mesh.setAttribute('normal', new THREE.Float32BufferAttribute(mb.n, 3));
    mesh.setAttribute('gid', new THREE.BufferAttribute(gid, 1));
    mesh.setIndex(mb.t);
  }
  const nl = mb.L.length / 7;
  if (nl) {
    const pos = new Float32Array(nl * 6), lum = new Float32Array(nl * 2);
    for (let i = 0; i < nl; i++) {
      for (let k = 0; k < 6; k++) pos[i * 6 + k] = mb.L[i * 7 + k];
      lum[i * 2] = lum[i * 2 + 1] = mb.L[i * 7 + 6];
    }
    lines = new THREE.BufferGeometry();
    lines.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    lines.setAttribute('lum', new THREE.BufferAttribute(lum, 1));
  }
  return { mesh, lines };
}

// Centre, bounding radius and local AABB over triangles and lines.
export function bounds(mb) {
  const pts = [];
  for (let i = 0; i < mb.p.length; i += 3) pts.push([mb.p[i], mb.p[i + 1], mb.p[i + 2]]);
  for (let i = 0; i < mb.L.length; i += 7) { pts.push([mb.L[i], mb.L[i + 1], mb.L[i + 2]]); pts.push([mb.L[i + 3], mb.L[i + 4], mb.L[i + 5]]); }
  const c = [0, 0, 0], lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const p of pts) for (let k = 0; k < 3; k++) { c[k] += p[k] / pts.length; lo[k] = min(lo[k], p[k]); hi[k] = max(hi[k], p[k]); }
  let rad = 0;
  for (const p of pts) rad = max(rad, Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]));
  return { c, lo, hi, rad };
}

// The parts registry. Order of registration is the part id (1-based), exactly as in the reference.
export class PartRegistry {
  constructor() { this.parts = []; this.byName = {}; }
  part(name, opts, build) {
    const mb = new MB(); build(mb);
    const p = Object.assign({ name, home: [0, 0, 0], ex: [0, 0, 0], exRot: [0, 0, 0], mat: 0.5, edge: 1, loose: 0, id: this.parts.length + 1 }, opts);
    Object.assign(p, bounds(mb), { geo: toGeometry(mb), tris: mb.t.length / 3, lineCount: mb.L.length / 7 });
    if (p.follow) p.follow = this.byName[p.follow];
    if (p.panel) p.panel = this.byName[p.panel];
    p.seed = p.id * 9.17;
    this.parts.push(p); this.byName[name] = p;
    return p;
  }
}

// Machine dimensions shared by every part module (inches).
export const DIM = { HX: 13.5, HZ: 15, AX: 19.5, DR: 11.2, ML: 3, BELT_Z: -4.5, MOT: [-4.5, 4.3] };
