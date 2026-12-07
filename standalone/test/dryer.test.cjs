// programmatic checks for dryer.html: node test/dryer.test.js (needs playwright with chromium)
const {chromium}=require('playwright');
const PAGES=['dryer.html','dryer-alphabets.html'].map(f=>'file://'+require('path').resolve(__dirname,'..',f));
const fails=[];const ok=(c,m)=>{console.log((c?'PASS ':'FAIL ')+m);if(!c)fails.push(m)};
(async()=>{
  const b=await chromium.launch();
  for(const URL of PAGES)for(const [w,h,dprv] of [[1440,900,1],[1440,900,2],[390,844,3],[844,390,3],[2560,1440,1]]){
    console.log(`\n== ${URL.split('/').pop()} at ${w}x${h} @${dprv}x`);
    const p=await b.newPage({viewport:{width:w,height:h},deviceScaleFactor:dprv});
    const errs=[];p.on('pageerror',e=>errs.push(String(e)));p.on('console',m=>{if(m.type()==='error')errs.push(m.text())});
    await p.goto(URL+'?t=0');await p.waitForTimeout(300);
    const r=await p.evaluate(()=>{
      const D=window.__dryer,T=D.T,cv=document.getElementById('cv'),ctx=cv.getContext('2d');
      const out={T,frames:[],bg:getComputedStyle(document.body).backgroundColor};
      const times=[];for(let t=0;t<T.T_END;t+=0.5)times.push(t);
      let nonGrey=0,maxMs=0,sumMs=0,nonAscii=0,prev=null;const glyphs=new Set();
      for(const t of times){
        const a=performance.now();const s=D.seek(t);const ms=performance.now()-a;maxMs=Math.max(maxMs,ms);sumMs+=ms;
        const txt=D.text();
        for(const line of txt)for(let i=0;i<line.length;i++){const c=line.charCodeAt(i);if(c<32||c>126)nonAscii++;glyphs.add(line[i])}
        const d=ctx.getImageData(0,0,cv.width,cv.height).data;let lit=0;
        for(let i=0;i<d.length;i+=4){if(d[i]!==d[i+1]||d[i]!==d[i+2]||d[i+3]!==255)nonGrey++;if(d[i]>0)lit++}
        // motion: compare with the frame 1/30 s later
        const j=txt.join('\n');D.seek(t+1/30);const j2=D.text().join('\n');let diff=0;for(let i=0;i<j.length;i++)if(j[i]!==j2[i])diff++;
        out.frames.push({t,phase:s.phase,filled:s.filled,cells:s.cols*s.rows,lit:lit/(d.length/4),diff,ms});
      }
      // alphabets variant: identical parts must come out in different characters
      if(D.variant){const pairs=[['sideL','sideR'],['rollFL','rollFR'],['rollFL','rollRL'],['rollFR','rollRR'],['rollRL','rollRR'],['screw0','screw1']];
        const acc={};for(const t of [8,33.9,36,38.5,40.5,42.5]){D.seek(t);for(const n of new Set(pairs.flat())){const m=D.charsOf(n);acc[n]=acc[n]||{};for(const c in m)acc[n][c]=(acc[n][c]||0)+m[c]}}
        out.pairs=pairs.map(([a,b])=>{const A=acc[a],B=acc[b];let na=0,nb=0,sh=0;for(const c in A)na+=A[c];for(const c in B)nb+=B[c];for(const c in A)if(B[c])sh+=Math.min(A[c]/na,B[c]/nb);
          return{a,b,sa:D.alphabetOf(a),sb:D.alphabetOf(b),na,nb,overlap:sh,ta:Object.keys(A).sort((x,y)=>A[y]-A[x]).slice(0,8).join(''),tb:Object.keys(B).sort((x,y)=>B[y]-B[x]).slice(0,8).join('')}});
        const pic=new Set();for(const t of [8,20.5,21.3,30,36,40]){D.seek(t);D.text().slice(3,-3).forEach(l=>{for(const c of l)pic.add(c)})}out.picGlyphs=pic.size;out.nAlpha=D.alphabets.length}
      // determinism
      D.seek(23.3);const a1=D.text().join('\n');D.seek(5);D.seek(23.3);const a2=D.text().join('\n');
      // loop seam
      D.seek(T.T_END-0.001);const e1=D.text().slice(3,-2).join('\n');D.seek(0);const e2=D.text().slice(3,-2).join('\n');let seam=0;for(let i=0;i<e1.length;i++)if(e1[i]!==e2[i])seam++;
      Object.assign(out,{nonGrey,maxMs,avgMs:sumMs/times.length,nonAscii,glyphs:[...glyphs].sort().join(''),det:a1===a2,seam,seamLen:e1.length,stats:D.stats(),
        corner:Array.from(ctx.getImageData(0,0,1,1).data),css:[cv.style.width,cv.style.height],px:[cv.width,cv.height]});
      return out});
    ok(errs.length===0,'no console/page errors '+JSON.stringify(errs));
    ok(r.bg==='rgb(0, 0, 0)','page background is black');
    ok(r.nonGrey===0,`every canvas pixel is opaque greyscale (R=G=B) across ${r.frames.length} frames [non-grey=${r.nonGrey}]`);
    ok(r.nonAscii===0,'every cell is printable ASCII 32..126');
    ok(r.det,'seek is deterministic');
    if(r.pairs){ok(r.picGlyphs>=90,`picture area uses ${r.picGlyphs} of 95 printable ASCII characters (${r.nAlpha} alphabets)`);
      for(const q of r.pairs)ok(q.na>=10&&q.nb>=10&&q.overlap<0.25,`same part, different characters: ${q.a} [${q.sa}] "${q.ta}" (${q.na} cells) vs ${q.b} [${q.sb}] "${q.tb}" (${q.nb} cells), shared ink ${(q.overlap*100).toFixed(0)}%`)}
    ok(r.seam/r.seamLen<0.002,`loop seam is continuous (${r.seam} of ${r.seamLen} cells differ)`);
    const still=r.frames.filter(f=>f.diff===0&&f.t>1&&f.t<r.T.T_END-1.5);
    ok(still.length===0,'every sampled moment is in motion '+JSON.stringify(still.map(f=>f.t)));
    const byPh={};for(const f of r.frames)(byPh[f.phase]=byPh[f.phase]||[]).push(f);
    for(const ph in byPh){const a=byPh[ph],m=a.reduce((x,f)=>x+f.filled/f.cells,0)/a.length,d=a.reduce((x,f)=>x+f.diff/f.cells,0)/a.length;
      console.log(`   phase ${+ph+1}: ${a.length} samples, ${(m*100).toFixed(1)}% cells inked, ${(d*100).toFixed(1)}% cells change per 1/30 s`);
      ok(m>0.03,`phase ${+ph+1} has a picture`)}
    const boom=r.frames.find(f=>Math.abs(f.t-r.T.T_BOOM)<0.26);
    ok(boom&&boom.filled/boom.cells>0.5,'explosion frame floods the screen ('+(boom?(boom.filled/boom.cells*100).toFixed(0):'?')+'% inked)');
    ok(r.corner[0]<40,'corner pixel is dark outside the flash '+r.corner);
    console.log(`   grid ${r.stats.cols}x${r.stats.rows} cells (${r.stats.cwPx}x${r.stats.chPx}px each), canvas ${r.px}, ${r.stats.parts} parts, ${r.stats.tris} triangles, ${r.stats.lines} detail lines`);
    console.log(`   glyphs used (${r.glyphs.length}): ${r.glyphs}`);
    console.log(`   frame time avg ${r.avgMs.toFixed(1)} ms, worst ${r.maxMs.toFixed(1)} ms`);
    ok(r.avgMs<50,'average frame under 50 ms');
    await p.close()}
  // live playback: does time advance and does space pause it?
  const p=await b.newPage({viewport:{width:1280,height:720}});await p.goto(PAGES[0]);
  await p.waitForTimeout(1500);const t1=(await p.evaluate(()=>window.__dryer.stats())).t;
  await p.keyboard.press('Space');await p.waitForTimeout(300);const t2=(await p.evaluate(()=>window.__dryer.stats())).t;await p.waitForTimeout(400);const t3=(await p.evaluate(()=>window.__dryer.stats())).t;
  ok(t1>0.8&&t1<2,'plays on load in real time (t='+t1.toFixed(2)+' after 1.5 s)');ok(t2===t3,'space pauses');
  await b.close();
  console.log(fails.length?`\n${fails.length} FAILED`:'\nALL PASSED');process.exit(fails.length?1:0)})();
