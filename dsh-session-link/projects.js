import {readdir,readFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';

// A project is not a working directory. Native workspace accounting remains
// exact-cwd; this separate presentation index groups those workspaces without
// moving, copying or reparenting any execution conversation.
export async function projectGroups(ctx, stateDirectory) {
 const groups=new Map(),owners=new Map();
 const native=ctx.workspaceRegistry.list();
 for(const filename of await readdir(join(stateDirectory,'native-sessions')).catch(()=>[])){
  if(!/^[0-9a-f]{64}\.json$/.test(filename))continue;
  let row,root,workspace;
  try{
   row=JSON.parse(await readFile(join(stateDirectory,'native-sessions',filename),'utf8'));
   if(row.agent!=='deepseek-harness'||!row.project_root||!row.project_name||!row.project_id)continue;
   root=await realpath(row.project_root);workspace=await realpath(row.workspace);
  }catch{continue;}
  const key=JSON.stringify([row.project_id,root]);
  if(!groups.has(key))groups.set(key,{id:key,name:row.project_name,root,workspace_ids:[],session_ids:[],root_workspace_id:null});
  for(const entry of native.filter(w=>w.path===root||w.path===workspace)){
   if(owners.has(entry.id)&&owners.get(entry.id)!==key)throw new Error('Ambiguous native workspace project ownership');
   owners.set(entry.id,key);
   const group=groups.get(key);
   if(entry.path===root)group.root_workspace_id=entry.id;
   if(!group.workspace_ids.includes(entry.id))group.workspace_ids.push(entry.id);
   for(const sid of entry.sessionIds)if(!group.session_ids.includes(sid))group.session_ids.push(sid);
  }
 }
 return [...groups.values()].filter(g=>g.workspace_ids.length).sort((a,b)=>a.name.localeCompare(b.name));
}
