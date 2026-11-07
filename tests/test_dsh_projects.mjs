import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {projectGroups} from '../dsh-session-link/projects.js';

test('one project contains original sessions from distinct worktrees and later manual forks',async()=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'dsh-projects-')));
 try{
  const root=join(dir,'root'),dev=join(dir,'dev'),review=join(dir,'review');
  for(const path of [root,dev,review,join(dir,'native-sessions')])await mkdir(path);
  const native=[{id:'root',path:root,sessionIds:['main']},{id:'dev',path:dev,sessionIds:['developer','manual-fork']},{id:'review',path:review,sessionIds:['reviewer']},{id:'unrelated',path:'/unrelated',sessionIds:['other']}];
  for(const [i,workspace] of [dev,review].entries())await writeFile(join(dir,'native-sessions',String(i).repeat(64)+'.json'),JSON.stringify({agent:'deepseek-harness',project_id:'stock',project_name:'股票复核',project_root:root,workspace}));
  const groups=await projectGroups({workspaceRegistry:{list:()=>native}},dir);
  assert.equal(groups.length,1);
  assert.equal(groups[0].name,'股票复核');
  assert.deepEqual(new Set(groups[0].session_ids),new Set(['main','developer','manual-fork','reviewer']));
  assert.deepEqual(new Set(groups[0].workspace_ids),new Set(['root','dev','review']));
  assert.equal(groups[0].root_workspace_id,'root');
  assert.deepEqual(native[1].sessionIds,['developer','manual-fork'],'original ownership never changes');
 }finally{await rm(dir,{recursive:true,force:true});}
});
