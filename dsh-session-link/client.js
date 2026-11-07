/* Local desktop project navigation; opens existing native Sessions by ID. */
window.__ModuleLoader__.load({id:'@sharednet/dsh-session-link',factory:(require)=>({
 inject:['uiWorkspace','slots'],
 apply(ctx){
  let groupingError=null;
  if(ctx.slots){try{mountProjectBrowser(ctx,require('react'),error=>{groupingError=String(error.stack||error);});}catch(error){groupingError=String(error.stack||error);}}
  ctx.effect(()=>{
   let stopped=false,timer,last=null;
   const post=data=>fetch('/api/sharednet.handoff',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
   const poll=async()=>{
    try{
     const response=await fetch('/api/sharednet.handoff',{cache:'no-store'});
     if(!response.ok)throw new Error('handoff unavailable');
     const request=await response.json();
     if(stopped)return;
     if(request && request.id!==last && /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(request.session_id)){
      last=request.id;let status='failed';
      try{ctx.uiWorkspace.openSession(request.session_id);status=ctx.uiWorkspace.selection.getSnapshot().sessionId===request.session_id?'selected':'failed';}catch{}
      await post({id:request.id,session_id:request.session_id,status});
     }
     await post({status:'heartbeat',selected:ctx.uiWorkspace.selection.getSnapshot().sessionId,grouping_error:groupingError});
    }catch{/* The workbench reports missing desktop acknowledgement; never creates a fallback Session. */}
    finally{if(!stopped)timer=setTimeout(poll,1500);}
   };
   poll();return()=>{stopped=true;clearTimeout(timer);};
  },'sharednet: desktop session handoff');
 }
})});

function mountProjectBrowser(ctx,React,report){
 const h=React.createElement;
 let activate=()=>{},deactivate=()=>{},enabled=true;
 ctx.slots.inject('sidebar.footer.action',()=>ctx.slots.register({name:'sidebar.footer.action',id:'sharednet-project-view',order:900},function ProjectViewToggle(){
  const [active,setActive]=React.useState(enabled);
  return h('button',{title:active?'切换到原生文件夹视图（管理工作区与归档）':'按项目显示会话',style:{border:0,background:'transparent',color:'inherit',font:'inherit',cursor:'pointer',padding:8},onClick:()=>{enabled=!enabled;enabled?activate():deactivate();setActive(enabled);}},active?'文件夹视图':'项目视图');
 }));
 ctx.slots.inject('sidebar.workspaces',()=>{
  let installed,installing=false;
  function install(){
  if(installed||installing)return;
  function ProjectBrowser(props){
   const [projects,setProjects]=React.useState([]),[collapsed,setCollapsed]=React.useState({}),[query,setQuery]=React.useState('');
   const list=props.useSessions(s=>s),workspaces=props.useWorkspaces(s=>s),statuses=props.useSessionStatus(s=>s);
   const current=Object.values(list.byId).find(s=>(s.retainedBy?.mainView??0)>0)?.id;
   React.useEffect(()=>{
    let stopped=false,timer;
    async function poll(){try{
     const response=await fetch('/api/sharednet.projects',{cache:'no-store'});
     if(!response.ok)throw new Error('Project grouping response '+response.status);
     const value=await response.json();
     if(!stopped)setProjects(old=>JSON.stringify(old)===JSON.stringify(value.projects)?old:value.projects);
    }catch(error){report(error);if(!stopped)setProjects(old=>old.length?[]:old);}
    finally{if(!stopped)timer=setTimeout(poll,2000);}}
    void poll();return()=>{stopped=true;clearTimeout(timer);};
   },[]);
   const hiddenWorkspaces=new Set(projects.flatMap(p=>p.workspace_ids));
   const allProjects=[...projects,...workspaces.items.filter(w=>!hiddenWorkspaces.has(w.workspaceId)).map(w=>({id:w.workspaceId,name:w.title||w.path,root:w.path,session_ids:w.sessionIds}))];
   const accounted=new Set(allProjects.flatMap(p=>p.session_ids));
   const loose=list.ids.filter(id=>!accounted.has(id));
   if(loose.length)allProjects.push({id:'unassigned',name:'未分组',root:'',session_ids:loose});
   const button={display:'flex',alignItems:'center',gap:8,width:'100%',border:0,borderRadius:8,padding:'8px 10px',background:'transparent',color:'inherit',font:'inherit',textAlign:'left',cursor:'pointer'};
   const label={overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap',flex:1};
   const visibleProjects=allProjects.map(p=>({...p,rows:p.session_ids.map(id=>list.byId[id]).filter(s=>s&&!workspaces.archivedSessionIds.includes(s.id)&&(!s.blank||s.id===current))
    .filter(s=>!query||(s.displayTitle||'').toLowerCase().includes(query.toLowerCase())||p.name.toLowerCase().includes(query.toLowerCase()))
    .sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0))}));
   return h('section',{'aria-label':'项目会话',style:{padding:'8px 12px',minHeight:0,flex:1,overflowY:'auto'}},
    props.wide?h('div',{style:{opacity:.6,fontSize:12,padding:'8px 10px'}},'项目'):null,
    props.wide?h('input',{'aria-label':'搜索项目会话',placeholder:'搜索项目会话',value:query,onChange:e=>setQuery(e.target.value),style:{width:'100%',boxSizing:'border-box',padding:'6px 10px',marginBottom:6,border:'1px solid #8883',borderRadius:7,background:'transparent',color:'inherit',font:'inherit'}}):null,
    visibleProjects.filter(p=>!query||p.rows.length).map(p=>h('div',{key:p.id},
     h('button',{style:button,title:p.root,'aria-expanded':!collapsed[p.id],onClick:()=>{if(!props.wide)props.expandSidebar();else setCollapsed(c=>({...c,[p.id]:!c[p.id]}));}},
      h('span',{'aria-hidden':true},collapsed[p.id]?'▸':'▾'),props.wide?h('span',{style:label},p.name):null),
     props.wide&&!collapsed[p.id]?h('div',null,...p.rows.map(s=>{
      const status=statuses.get(s.id);const state=status?.pendingInteraction?'待你处理':status?.running?'进行中':status?.completionUnread?'已返回':'';
      return h('button',{key:s.id,style:{...button,paddingLeft:30,background:s.id===current?'rgba(128,128,128,.14)':'transparent'},'aria-current':s.id===current?'page':undefined,title:s.displayTitle||'新会话',onClick:()=>ctx.uiWorkspace.openSession(s.id)},
       h('span',{style:label},s.displayTitle||'新会话'),state?h('small',{style:{opacity:.65,whiteSpace:'nowrap'}},state):null);
     })):null)));
  }
  const options={name:'sidebar.workspaces',priority:-100};
  installing=true;
  try{installed=ctx.slots.register(options,ProjectBrowser);}catch(error){report(error);}finally{installing=false;}
  }
  activate=install;
  deactivate=()=>{const dispose=installed;installed=null;dispose?.();};
  if(enabled)install();
  return()=>{deactivate();activate=()=>{};deactivate=()=>{};};
 });
}
