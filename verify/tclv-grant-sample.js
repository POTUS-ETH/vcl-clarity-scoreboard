// Grant's board before his log has rows: node verify/tclv-grant-sample.js, then open tclv.html?board=grant&src=verify/tclv-grant-sample.json.
// Numbers are invented on a fair coin, so no exit should show an edge; the SHAPE is the worker's.
// Invented trades in the worker's tclv-grant shape, walked tick by tick so every row is one the rules could produce.
const fs=require('fs'); let seed=7; const rnd=()=>{ seed=(seed*1664525+1013904223)>>>0; return seed/2**32; }, pick=a=>a[Math.floor(rnd()*a.length)];
const PX={US100:[25700,0.1,170],US500:[7060,0.1,60],MNQ:[25750,0.25,160],MGC:[4210,0.1,14]}, SESS=['London','NY AM','NY AM','NY PM','Asia'];
const snap=(v,t)=>+(Math.round(v/t)*t).toFixed(6), rows=[]; let day=Date.UTC(2026,10,16), n=0;
while(rows.length<42){
  const d=new Date(day); day+=86400e3; if(d.getUTCDay()%6===0) continue;
  for(let k=0;k<1+Math.floor(rnd()*3);k++){
    const pair=pick(['US100','US100','US500','US500','MNQ','MGC']), [base,tick,sp]=PX[pair], dir=rnd()<0.6?1:-1;
    const S=snap(base*(1+(rnd()-0.5)*0.01),tick), A=snap(S+dir*sp*(0.7+rnd()*0.8),tick), at=x=>snap(S+x*(A-S),tick);
    const E=at(0.382),B=at(0.17),TL=at(0.55),ARM=at(0.618),TP=at(0.95), ge=(p,q)=>dir*(p-q)>-tick/2;
    let p=E,hi=E,lo=E,l1=false,armed=false,sw=null,back=false,hitS=false,out=null;
    while(out==null){
      p=snap(p+dir*(rnd()<0.5?tick:-tick),tick); if(dir*(p-hi)>0) hi=p;
      if(armed){ if(!ge(p,E+dir*tick)) back=true; if(!ge(p,sw+dir*tick)) hitS=true; }
      if(!l1&&!ge(p,B+dir*tick)) l1=true;
      if(!armed&&!l1){ if(dir*(p-lo)<0) lo=p; if(ge(p,ARM)){ armed=true; sw=snap(lo-dir*tick*3,tick); if(!ge(sw,B)) sw=B; } }
      if(!ge(p,S+dir*tick)) out=S; else if(l1&&ge(p,TL)) out=TL; else if(!l1&&ge(p,TP)) out=TP;
    }
    n++; const date=d.toISOString().slice(0,10), dn=dir>0?'Long':'Short';
    rows.push({id:'g'+n,n,Trade:`${pair} ${dn} ${date}`,date,Session:pick(SESS),Pair:pair,Direction:dn,Timeframe:rnd()<0.8?'1m':'15s',StopPrice:S,Anchor:A,MaxRun:hi,ExitPrice:out,L1Filled:l1,HitEntry:back,SwingHit:hitS,SwingStop:hitS?sw:null,EmaAligned:rnd()<0.6,Notes:''});
  }
}
// Three rows a person would really get wrong: trailed out and typed that as the exit, a blank swing price, a blank exit.
const a=rows.find(r=>r.SwingHit&&!r.L1Filled); if(a){ a.ExitPrice=a.SwingStop; }
const b=rows.filter(r=>r.SwingHit)[2]; if(b) b.SwingStop=null;
const c=rows.filter(r=>!r.L1Filled&&!r.HitEntry)[1]; if(c) c.ExitPrice=null;
fs.writeFileSync(process.argv[2]||require('path').join(__dirname,'tclv-grant-sample.json'),JSON.stringify({trades:rows,tests:[],source:'sample (Grant shape)',generated:'2026-12-11'},null,1)+'\n'); console.log(rows.length,'rows');
