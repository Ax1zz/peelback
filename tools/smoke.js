const fs=require('fs'),path=require('path');
const {analyze}=require('../src/analyze.js');
const dir=path.join(__dirname,'..','test','fixtures');
for(const f of fs.readdirSync(dir).sort()){
  const bytes=new Uint8Array(fs.readFileSync(path.join(dir,f)));
  let r;
  try{ r=analyze(bytes,{filename:f}); }catch(e){ console.log(f.padEnd(20),'THREW',e.message); continue; }
  if(!r.ok){ console.log(f.padEnd(20),'not-ok:',(r.error||'').slice(0,60)); continue; }
  const ids=r.findings.map(x=>`${x.severity[0]}:${x.id}`).join(' ');
  console.log(f.padEnd(20), r.summary.verdict.padEnd(11), ids||'(none)');
}
