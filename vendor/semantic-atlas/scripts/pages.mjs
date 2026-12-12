import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {check} from './source.mjs';

// Paths substituted into workflow globs and shell literals use a deliberately small alphabet.
function relative(value) {
  check(typeof value==='string' && value.split('/').every(p=>
    /^[a-zA-Z0-9._-][a-zA-Z0-9._ -]*$/.test(p) && p.trim()===p && !['.','..','.git'].includes(p.toLowerCase())),
    'Expected a relative directory without traversal, glob or shell characters: '+value,
    {code:'PAGES_PATH',hint:'Use e.g. packages/manual/wiki or omit --mount for the site root.'});
  return value;
}
function target(mount) {
  return mount===undefined ? 'index.html' : relative(mount)+'/index.html';
}

export function stage(dir,{output,mount},build) {
  check(output?.trim(),'Use pages DIR -o NEW_DIR',{code:'PAGES_OUTPUT'});
  const file=target(mount);
  const dest=path.resolve(output);
  const parent=path.dirname(dest);
  fs.mkdirSync(parent,{recursive:true});
  check(!fs.lstatSync(dest,{throwIfNoEntry:false}),'Staging target already exists',{code:'PAGES_OUTPUT'});
  const tmp=fs.mkdtempSync(path.join(parent,'.atlas-site-'));
  try {
    const html=path.join(tmp,file);
    // Compile from sources. Never copy a mixed source tree or publish stale HTML.
    const stats=build(dir,html,{strict:true});
    const saved=path.join(dir,'index.html');
    if (fs.existsSync(saved)) {
      check(fs.lstatSync(saved).isFile() && fs.readFileSync(saved).equals(fs.readFileSync(html)),
        'Wiki index.html differs from the strict build',{code:'STALE_HTML',
          hint:'Review local edits, rebuild the Wiki, and commit its matching HTML projection.'});
    }
    fs.writeFileSync(path.join(tmp,'.nojekyll'),'');
    fs.renameSync(tmp,dest);
    return {...stats,output:dest,files:['.nojekyll',file]};
  } finally { fs.rmSync(tmp,{force:true,recursive:true}); }
}

export function workflow(dir,{mount,write}) {
  const root=fs.realpathSync(execFileSync('git',['-C',dir,'rev-parse','--show-toplevel'],{encoding:'utf8'}).trimEnd());
  const local=file=>relative(path.relative(root,fs.realpathSync(file)).split(path.sep).join('/'));
  const wiki=fs.realpathSync(dir)===root?'.':local(dir);
  const skill=local(fileURLToPath(new URL('../',import.meta.url)));
  check(fs.existsSync(path.join(dir,'index.md')) || fs.readdirSync(dir).some(f=>/^index\.[a-z]{2,3}(-[a-z\d]{2,8})*\.md$/i.test(f)),
    'Expected a Wiki directory with a Markdown index',{code:'MISSING_INDEX'});
  const file=target(mount);
  const id=createHash('sha256').update(file).digest('hex').slice(0,12);
  const name='semantic-atlas-'+id+'.yml';
  const output='.github/workflows/'+name;
  const values={WIKI:wiki,SKILL:skill,TARGET:file,WORKFLOW:output,PATHS:wiki==='.'?'**':wiki+'/**',
    MOUNT:mount===undefined?'':" --mount '"+mount+"'"};
  const template=fs.readFileSync(new URL('../assets/github-pages.yml',import.meta.url),'utf8');
  const yaml=template.replace(/@([A-Z]+)@/g,(_,key)=>{
    check(Object.hasOwn(values,key),'Unknown workflow slot '+key);
    return values[key];
  });
  if (!write) return {output,yaml};
  for (const dir of ['.github','.github/workflows']) {
    const folder=path.join(root,dir);
    if (!fs.existsSync(folder)) fs.mkdirSync(folder);
    check(fs.lstatSync(folder).isDirectory(),'Expected a real directory: '+dir);
  }
  fs.writeFileSync(path.join(root,output),yaml,{flag:'wx'});
  return {output};
}
