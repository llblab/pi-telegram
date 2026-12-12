import {check,escape as e} from './source.mjs';

// A Markdown location is not evidence that a claim is true or a commit is deployed.
export function origin(meta) {
  const value=meta['x-atlas-source'];
  if (value===undefined) return null;
  const {repo,ref,folder=''}=value??{};
  const relative=s=>typeof s==='string' && !/[\\\x00-\x1f]/.test(s) &&
    s.split('/').every(part=>part.trim() && part!=='.' && part!=='..');
  check(value && Object.keys(value).every(k=>['repo','ref','folder'].includes(k)) &&
    typeof repo==='string' && /^[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*$/i.test(repo) &&
    relative(ref) && (folder==='' || relative(folder)),
    'Expected x-atlas-source: { repo: owner/name, ref: main, folder: packages/app/wiki }',
    {code:'SOURCE',hint:'Use a GitHub repository, branch or commit and repository-relative folder; omit folder for the root.'});
  return {repo,ref,folder};
}

export function sourceLink(source,file,label) {
  if (!source || !file) return '';
  const {repo,ref,folder}=source;
  const path=[folder,file].filter(Boolean).join('/');
  const url='https://github.com/'+repo+'/blob/'+[ref,path].join('/').split('/').map(encodeURIComponent).join('/');
  return `<a class="source-link" href="${e(url)}" title="${e(path)}">${e(label)} <span aria-hidden="true">↗</span></a>`;
}
