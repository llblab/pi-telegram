/** Counterbalanced status trials. Zones: CI diagnostics */
import { spawnSync } from 'node:child_process';
const cases=['baseline','short','ordered'];
for(const [round,order] of ['012','120','201','210','102','021'].entries()) {
  for(const key of order) {
    const mode=cases[key], start=performance.now();
    const p=spawnSync(process.execPath,['--experimental-strip-types','--import','./tests/fixtures/canonical-tmpdir.ts','--import','./scripts/intel069-hook.mjs','--test','--test-reporter=tap','--test-name-pattern=^Extension runtime handles immediate status before queued prompt after agent end$','tests/integration.test.ts'],{env:{...process.env,PROBE069:mode},encoding:'utf8',timeout:30000});
    const out=p.stdout||'',ms=Number(out.match(/duration_ms: ([\d.]+)/)?.[1]),ok=p.status===0&&/^# pass 1$/m.test(out)&&/^# tests 1$/m.test(out)&&!!ms;
    const phases=Array.from(out.matchAll(/PROBE069 ([\w:-]+) (\d+) (\d+)/g),m=>[m[1],+m[2],+m[3]]);
    console.log('SAMPLE069',JSON.stringify({mode,round,arch:process.arch,wall:performance.now()-start,ms,ok,phases,timeout:/timeout|timed out/i.test(out)}));
    if(!ok)process.exitCode=1;
  }
  if(!process.env.CI)break;
}
