/** Isolated timing probe. Zones: CI diagnostics */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, renameSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const cases = {status:'Extension runtime handles immediate status before queued prompt after agent end', restore:'Production separate OS Restore follower separates original ACK from menu publication \\(compiled\\)'};
for(let round=1;round<=(process.env.CI ? 10 : 1);round++) for(const name of (round%2?Object.keys(cases):Object.keys(cases).reverse())) {
  const dir=mkdtempSync(join(tmpdir(),'bench069-'));
  const t=performance.now();
  try { for(let i=0;i<50;i++){writeFileSync(join(dir,'a'),'x'.repeat(4096));renameSync(join(dir,'a'),join(dir,'b'));readFileSync(join(dir,'b'));} } finally {rmSync(dir,{recursive:true});}
  const fsMs=performance.now()-t;
  const start=performance.now();
  const p=spawnSync(process.execPath,['--experimental-strip-types','--import','./tests/fixtures/canonical-tmpdir.ts','--test','--test-reporter=tap',`--test-name-pattern=^${cases[name]}$`,'tests/integration.test.ts'],{encoding:'utf8',timeout:85000});
  const out=p.stdout||'',ms=Number(out.match(/duration_ms: ([\d.]+)/)?.[1]),ok=p.status===0&&/^# pass 1$/m.test(out)&&/^# tests 1$/m.test(out)&&!!ms;
  const phases=Array.from(out.matchAll(/PROBE069 ([\w:-]+) (\d+) (\d+)/g),m=>[m[1],+m[2],+m[3]]);
  console.log('SAMPLE069',JSON.stringify({name,round,arch:process.arch,fsMs,wall:performance.now()-start,ms,ok,phases,timeout:/timeout|timed out/i.test(out)}));
  if(!ok)process.exitCode=1;
}
