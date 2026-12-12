import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {test} from 'node:test';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {load,yamlDocument} from './parsers.mjs';
import {build,compile} from './build.mjs';
import {stage,workflow} from './pages.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
function fixture(t) {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'atlas publisher '));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const wiki=path.join(temp,'packages','My app','wiki');
  fs.cpSync(path.join(root,'example'),wiki,{recursive:true});
  return {temp,wiki,output:path.join(temp,'preview')};
}
function source(file,value) {
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('---\n','---\nx-atlas-source: '+value+'\n'));
}

test('source mapping follows translated files, overrides and encoded repository paths',t=>{
  const {wiki}=fixture(t);
  source(path.join(wiki,'index.md'),'{repo: owner/project, ref: main, folder: "packages/My app/wiki"}');
  source(path.join(wiki,'sections/index.ru.md'),'{repo: owner/project, ref: translation, folder: wiki}');
  const {html,stats}=compile(wiki,{inspect:true});
  const $=load(html),ru=load($('template').html());
  $('template').remove();
  assert.equal($('.source-link').length,17);
  assert.equal($('#build .source-link').attr('href'),'https://github.com/owner/project/blob/main/packages/My%20app/wiki/sections/build.en.md');
  assert.equal(ru('#term-shell .source-link').attr('href'),'https://github.com/owner/project/blob/translation/wiki/concepts/shell.ru.md');
  assert.match(ru('.hero .source-link').text(),/Исходник/);
  assert.equal(stats.editions[0].source.folder,'packages/My app/wiki');
  assert.equal(stats.editions[1].source.ref,'translation');
  assert.equal(stats.mentions,29);
  assert.equal(stats.relations,9);
});
test('source validation and staging reject ambiguous or unsafe paths',t=>{
  const {wiki,output}=fixture(t);
  for(const mount of ['../app','/docs','a//b','.git','a\\b','apps/*','a\nb']) {
    assert.throws(()=>stage(wiki,{mount,output},build),{code:'PAGES_PATH'});
  }
  source(path.join(wiki,'index.md'),'{repo: owner/project, ref: main, folder: "../outside"}');
  assert.throws(()=>stage(wiki,{output},build),{code:'SOURCE'});
  assert.equal(fs.existsSync(output),false);
});
test('mixed Wiki staging is strict, fresh and allowlisted',t=>{
  const {wiki,output}=fixture(t);
  fs.writeFileSync(path.join(wiki,'draft.txt'),'not for publication');
  const saved=path.join(wiki,'index.html');
  fs.appendFileSync(saved,'manual change');
  assert.throws(()=>stage(wiki,{output},build),{code:'STALE_HTML'});
  assert.equal(fs.existsSync(output),false);
  assert.match(fs.readFileSync(saved,'utf8'),/manual change$/);
  fs.unlinkSync(saved);
  const result=stage(wiki,{output,mount:'product/docs'},build);
  assert.deepEqual(result.files,['.nojekyll','product/docs/index.html']);
  const files=fs.readdirSync(output,{recursive:true}).filter(f=>fs.statSync(path.join(output,f)).isFile());
  assert.deepEqual(files.sort(),result.files.map(f=>path.normalize(f)));
  assert.equal(fs.readFileSync(path.join(output,'product/docs/index.html'),'utf8'),compile(wiki).html);
  assert.throws(()=>stage(wiki,{output},build),{code:'PAGES_OUTPUT'});
  assert.ok(!fs.existsSync(saved));
});

test('generated workflow runs against a disposable local repository and preserves adjacent sites',t=>{
  const {wiki,temp}=fixture(t);
  const bin=path.join(temp,'.agents','skills','semantic-atlas');
  for(const name of ['assets','scripts','package.json']) fs.cpSync(path.join(root,name),path.join(bin,name),{recursive:true});
  const git=(...args)=>execFileSync('git',args,{cwd:temp,encoding:'utf8'}).trim();
  git('init','-q','-b','main');
  git('init','-q','--bare','remote.git');
  git('remote','add','origin',path.join(temp,'remote.git'));
  git('add','packages','.agents');
  git('-c','user.name=Author','-c','user.email=author@example.org','commit','-qm','Sources');
  const sha=git('rev-parse','HEAD');
  const cli=(...args)=>execFileSync(process.execPath,[path.join(bin,'scripts/atlas.mjs'),'workflow',wiki,...args],{cwd:temp,encoding:'utf8'});
  const render=(...args)=>{
    const yaml=cli(...args);
    const doc=yamlDocument(yaml);
    assert.deepEqual(doc.errors,[]);
    const cfg=doc.toJS();
    assert.ok(cfg.on.push.paths.includes('packages/My app/wiki/**'));
    assert.equal(cfg.concurrency.group,'semantic-atlas-gh-pages');
    return cfg.jobs.publish;
  };
  const publish=(job,success=true)=>{
    const runner=fs.mkdtempSync(path.join(temp,'runner-'));
    const env={...process.env,...job.env,RUNNER_TEMP:runner,GITHUB_SHA:sha,GIT_ALLOW_PROTOCOL:'file'};
    for(const step of job.steps.filter(s=>s.run)) {
      const result=spawnSync('bash',['-euc',step.run],{cwd:temp,env,encoding:'utf8'});
      if (!success && step.name.startsWith('Update')) {
        assert.notEqual(result.status,0);
        assert.match(result.stdout,/Refusing to replace/);
      } else assert.equal(result.status,0,result.stderr+result.stdout);
    }
  };
  const branch=(...args)=>git('--git-dir=remote.git',...args);
  const tip=()=>branch('rev-parse','gh-pages');
  const app=render('--mount','product/docs');
  assert.equal(fs.existsSync(path.join(temp,'.github')),false);
  const written=JSON.parse(cli('--mount','product/docs','--write','--json'));
  assert.equal(fs.readFileSync(path.join(temp,written.output),'utf8'),cli('--mount','product/docs'));
  assert.equal(spawnSync(process.execPath,[path.join(bin,'scripts/atlas.mjs'),'workflow',wiki,'--mount','product/docs','--write']).status,1);
  publish(app);
  const first=tip();
  assert.equal(branch('rev-list','--count','gh-pages'),'1');
  assert.equal(branch('ls-tree','-r','--name-only','gh-pages'),'.nojekyll\nproduct/docs/index.html');
  publish(app);
  assert.equal(tip(),first);
  publish(render());
  assert.equal(branch('rev-parse','gh-pages^'),first);
  assert.equal(branch('ls-tree','-r','--name-only','gh-pages'),'.nojekyll\nindex.html\nproduct/docs/index.html');
  assert.equal(branch('show','gh-pages:index.html'),fs.readFileSync(path.join(wiki,'index.html'),'utf8').trim());
  // A preexisting custom domain and a handwritten site belong to other owners.
  const neighbor=path.join(temp,'neighbor');
  git('clone','-q','-b','gh-pages',path.join(temp,'remote.git'),neighbor);
  fs.writeFileSync(path.join(neighbor,'CNAME'),'manual.example.org');
  fs.mkdirSync(path.join(neighbor,'other'));
  fs.writeFileSync(path.join(neighbor,'other/index.html'),'<p>Not an Atlas</p>');
  git('-C',neighbor,'add','CNAME','other/index.html');
  git('-C',neighbor,'-c','user.name=Author','-c','user.email=author@example.org','commit','-qm','Adjacent site');
  git('-C',neighbor,'push','-q','origin','gh-pages');
  const foreign=tip();
  publish(render('--mount','other'),false);
  assert.equal(tip(),foreign);
  fs.appendFileSync(path.join(wiki,'sections/reading.en.md'),'\nNew edition.\n');
  build(wiki,path.join(wiki,'index.html'),{strict:true});
  publish(app);
  assert.equal(branch('show','gh-pages:CNAME'),'manual.example.org');
  assert.equal(branch('show','gh-pages:other/index.html'),'<p>Not an Atlas</p>');
  assert.match(branch('show','gh-pages:product/docs/index.html'),/New edition/);
  assert.doesNotMatch(branch('show','gh-pages:index.html'),/New edition/);
  assert.equal(git('rev-parse','HEAD'),sha);
  assert.equal(git('diff','--cached','--name-only'),'');
  assert.throws(()=>workflow(wiki,{}),{code:'PAGES_PATH'});
});
