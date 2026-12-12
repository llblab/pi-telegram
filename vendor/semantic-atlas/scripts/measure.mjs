// Maintainer benchmark. Generate equivalent authored sources, not inference estimates.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const skill=path.resolve(process.argv[2]??fileURLToPath(new URL('../',import.meta.url)));
const read=file=>fs.readFileSync(path.join(skill,file),'utf8');
const {version}=JSON.parse(read('package.json'));
const old=version==='0.5.0', chars=s=>[...s].length;
const suffix=['0.5.0','0.6.0'].includes(version)?'.md':'.en.md';
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'measure-atlas-'));
function cli(...args) {
  const r=spawnSync(process.execPath,[path.join(skill,'scripts/atlas.mjs'),...args],{encoding:'utf8'});
  if (r.status!==0) throw new Error(r.stderr || r.stdout);
  return r.stdout;
}
function save(dir,files) {
  for (const [file,body] of Object.entries(files)) {
    const target=path.join(dir,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,body);
  }
  return {files:Object.keys(files).length,chars:chars(Object.values(files).join(''))};
}
function atlas(n) {
  const files={}, order=[];
  const extra=old?', color: "#a9ceff", soft: "#e1edff"':'';
  for(let i=1;i<=n;i++) {
    order.push(`- [Queue ${i}](sections/q${i}${suffix})`);
    const scope=old?'{ category: rule, tone: fill }':'rule';
    files[`sections/q${i}${suffix}`]=`---\ntype: Section\ntitle: Queue ${i}\nx-atlas-blocks:\n  Wait: ${scope}\n---\n\n### Wait\n\nA [worker](../concepts/w${i}${suffix}) takes one job.\n`;
    const next=i<n?` See [worker ${i+1}](w${i+1}${suffix}).`:'';
    const title='Worker '+i;
    files[`concepts/w${i}${suffix}`]=(old?`---\ntype: Concept\ntitle: ${title}\n---`:'# '+title)+`\n\nConsumes queue ${i}.${next}\n`;
  }
  files['index.md']=`---\nokf_version: "0.3"\ntitle: Queue workers\ndescription: Who handles each job?\nx-atlas:\n  legend:\n    - { id: rule, label: Rule, definition: How jobs move${extra} }\n---\n\n${order.join('\n')}\n`;
  return files;
}
try {
  const bootstrap=chars(read('SKILL.md'));
  const guide=old?chars(read('references/html-atlas.md')):chars(cli('help','author'));
  const widgetHelp=old?0:chars(cli('help','widget'));
  const results={version,bootstrap,atlasReading:bootstrap+guide,widgetReading:bootstrap+guide+widgetHelp};
  for (const n of [2,40]) {
    const dir=path.join(temp,String(n)), files=atlas(n);
    const authored=save(dir,files);
    const {concepts,sections,mentions,warnings}=JSON.parse(cli('build',dir,'--json','--strict'));
    if (concepts!==n || sections!==n+1 || mentions!==2*n-1 || warnings.length) throw Error('Graph drift');
    results['atlas'+n]={...authored,sections,concepts,mentions};
    if (n!==2) continue;
    const name='sections/q1'+suffix;
    const edit=files[name].replace('one job','two jobs');
    results.edit=save(dir,{[name]:edit});
    cli('build',dir,'--strict');
    const category='    - { id: risk, label: Risk, definition: What may fail'+
      (old?', color: "#ffb59b", soft: "#ffebe3"':'')+' }\n';
    const block=old?'  Loss: { category: risk, tone: fill }':'  Loss: risk';
    results.category={files:2,chars:chars(category+block+'\n')};
    const updated=edit.replace('\n---\n\n###','\n'+block+'\n---\n\n###')+'\n### Loss\n\nA failed job may be lost.\n';
    save(dir,{'index.md':files['index.md'].replace('\n---\n\n-', '\n'+category+'---\n\n-'),[name]:updated});
    cli('build',dir,'--strict');
    const mount='\n[Try](../widgets/time/index.html)\n';
    const html='<fieldset disabled><legend>Wait time</legend><label>Jobs <input name="jobs" type="range" min="1" max="9" value="2"></label><output>6 min</output></fieldset>';
    const js=old?`const jobs=root.querySelector('input');\nfunction update(){root.querySelector('output').textContent=jobs.valueAsNumber*3+' min';}\nroot.addEventListener('input',update);\nupdate();\nroot.querySelector('fieldset').disabled=false;\n`:`atlas.bind(({jobs})=>{ root.querySelector('output').textContent=jobs*3+' min'; });\n`;
    const widget={'index.html':html,'widget.js':js};
    results.widget=save(path.join(dir,'widgets/time'),widget);
    results.widget.chars+=chars(mount);
    results.widget.files++;
    save(dir,{[name]:updated+mount});
    cli('build',dir,'--strict');
    const focusDir=path.join(temp,'focus');
    const start='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Wait time</title><style>body{max-width:48rem;margin:auto;padding:1rem;font:1rem/1.5 system-ui}input{max-width:100%}</style><main>';
    if (old) results.focus=save(focusDir,{'wait.html':start+html+'</main><script>const root=document.querySelector("main");'+js+'</script></html>'});
    else {
      results.focus=save(focusDir,widget);
      cli('focus',focusDir,'--title','Wait time','-o',path.join(temp,'wait.html'));
    }
    const broken=updated.replace('w1'+suffix,'missing'+suffix).replace('category: rule','category: typo').replace('Wait: rule','Wait: typo');
    const errors=[];
    for (const body of [broken,updated.replace('w1'+suffix,'missing'+suffix)]) {
      save(dir,{[name]:body});
      const run=spawnSync(process.execPath,[path.join(skill,'scripts/atlas.mjs'),'check',dir,'--json'],{encoding:'utf8'});
      if (run.status!==1) throw Error('Expected failure');
      const issue=JSON.parse(run.stdout);
      errors.push(issue.diagnostics??issue.diagnostic??issue.error);
    }
    results.errors=errors;
  }
  console.log(JSON.stringify(results,null,2));
} finally { fs.rmSync(temp,{recursive:true,force:true}); }
