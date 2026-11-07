const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');const vm=require('node:vm');

test('native project navigation groups worktrees and opens original IDs',()=>{
 const projects=[{id:'stock',name:'股票复核',root:'/stock',workspace_ids:['root','dev','review'],session_ids:['dev-chat','review-chat','archived']}];
 const slots={},opened=[],cleanups=[];let plugin,hook=0;
 const React={createElement:(type,props,...children)=>({type,props:props||{},children:children.flat(Infinity)}),
  useEffect(){},useState(initial){return [hook++===0?projects:initial,()=>{}];}};
 const window={__ModuleLoader__:{load:m=>plugin=m.factory(()=>React)}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../dsh-session-link/client.js'),'utf8'),{window,setTimeout:()=>0,clearTimeout(){},fetch:async()=>({ok:true,json:async()=>null})});
 plugin.apply({slots:{inject:(key,fn)=>{cleanups.push(fn());},register:(options,component)=>{slots[options.name]=component;return()=>{};}},
  effect:fn=>cleanups.push(fn()),uiWorkspace:{openSession:id=>opened.push(id),selection:{getSnapshot:()=>({})}}});
 const list={ids:['dev-chat','review-chat','archived','other-chat'],byId:Object.fromEntries([
  ['dev-chat','开发'],['review-chat','验证'],['archived','已归档'],['other-chat','无关会话']
 ].map(([id,displayTitle])=>[id,{id,displayTitle,retainedBy:{},updatedAt:1}]))};
 const ws={archivedSessionIds:['archived'],items:[{workspaceId:'root',title:'股票复核',sessionIds:[]},{workspaceId:'dev',title:'错误的独立开发项目',sessionIds:['dev-chat']},{workspaceId:'review',title:'错误的独立验证项目',sessionIds:['review-chat','archived']},{workspaceId:'other',title:'原有项目',sessionIds:['other-chat']}]};
 const tree=slots['sidebar.workspaces']({wide:true,useSessions:f=>f(list),useWorkspaces:f=>f(ws),useSessionStatus:f=>f(new Map())});
 const all=[];function visit(n){if(!n||typeof n!=='object')return;all.push(n);for(const c of n.children)visit(c);}visit(tree);
 const text=n=>typeof n==='string'?n:(n?.children||[]).map(text).join('');
 const buttons=all.filter(n=>n.type==='button');
 assert.equal(buttons.filter(n=>text(n).includes('股票复核')).length,1);
 assert.ok(buttons.some(n=>text(n).includes('原有项目')));
 assert.ok(!text(tree).includes('错误的独立'));
 assert.ok(!text(tree).includes('已归档'));
 buttons.find(n=>n.props.title==='开发').props.onClick();
 buttons.find(n=>n.props.title==='验证').props.onClick();
 assert.deepEqual(opened,['dev-chat','review-chat']);
 for(const cleanup of cleanups)cleanup?.();
});
