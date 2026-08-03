const fs=require('fs'),path=require('path');
const {analyze}=require('../src/analyze.js');
for(const f of process.argv.slice(2)){
  const bytes=new Uint8Array(fs.readFileSync(path.join(__dirname,'..','test','fixtures',f)));
  const r=analyze(bytes,{filename:f});
  console.log('===',f,'| ok='+r.ok, r.error?('| '+r.error.slice(0,80)):'');
  console.log('   stats:',JSON.stringify(r.stats));
  for(const x of r.findings||[]){
    console.log(`  [${x.severity}] ${x.id} p=${x.page} n=${x.count}`);
    for(const e of (x.evidence||[]).slice(0,6)) console.log('      >',String(e).slice(0,110));
  }
  if(r.warnings&&r.warnings.length) console.log('   warn:',r.warnings.slice(0,3).join(' | ').slice(0,200));
  console.log();
}
