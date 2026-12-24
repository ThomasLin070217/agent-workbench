const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,mkdirSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {spawn}=require('node:child_process');
const {createServer}=require('node:net');
const http=require('node:http');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'mcp-stability-'));
 const reserve=createServer();await new Promise(r=>reserve.listen(0,'127.0.0.1',r));const port=reserve.address().port;await new Promise(r=>reserve.close(r));
 const token='synthetic-admin-token-for-stability-tests-1108';
 const stub=join(dir,'stub.cjs'),calls=join(dir,'calls.jsonl');
 writeFileSync(stub,`const fs=require('node:fs');const args=process.argv.slice(2);fs.appendFileSync(process.env.TEST_CALLS,JSON.stringify(args)+'\\n');if(args[1]==='hang-after-record'){setInterval(()=>{},1000);return;}const t=args[0]==='say'?180:5;setTimeout(()=>{if(args[1]==='fail-after-record')process.exit(2);console.log(JSON.stringify({ok:true,args,message:{id:'synthetic-message'}}));},t);`);
 let child,output='';
 const env={...process.env,MCP_PORT:String(port),MCP_AUTH_TOKEN:token,SHAREDNET_BIN:stub,SHAREDNET_CWD:dir,SHAREDNET_SEAT:'i_TestBrain',XDG_CONFIG_HOME:join(dir,'config'),XDG_STATE_HOME:join(dir,'state'),MY_AGENTS_INSTANCE:'test-instance',MY_AGENTS_STATE:dir,NATIVE_SESSION_STATE:join(dir,'sessions'),TEST_CALLS:calls,MCP_DELIVERY_DB:join(dir,'delivery.sqlite3')};
 delete env.MCP_PUBLIC_URL; delete env.MCP_OAUTH_STATE;
 const origin=`http://127.0.0.1:${port}`;
 const start=async()=>{
  child=spawn(process.execPath,['mcp-server/server.mjs'],{cwd:resolve(__dirname,'..'),env,stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',x=>output+=x);child.stderr.on('data',x=>output+=x);
  for(let i=0;i<100;i++){
   if(child.exitCode!==null)throw new Error('Server exited: '+output);
   try{if((await fetch(origin+'/health',{headers:{Authorization:'Bearer '+token}})).ok)return;}catch{}
   await delay(20);
  }throw new Error('Server not ready');
 };
 const stop=async(signal='SIGTERM')=>{if(child&&child.exitCode===null){const done=new Promise(r=>child.once('exit',r));child.kill(signal);await done;}};
 const rpc=async(name,args={},extra={})=>{
  const response=await fetch(origin+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream',...(extra.headers||{})},body:JSON.stringify({jsonrpc:'2.0',id:extra.id||1,method:'tools/call',params:{name,arguments:args}})});
  return {status:response.status,data:response.headers.get('content-type')?.includes('json')?await response.json():await response.text()};
 };
 await start();
 return {origin,token,calls,dir,start,stop,rpc,count:()=>existsSync(calls)?readFileSync(calls,'utf8').trim().split('\n').filter(Boolean).length:0,close:async()=>{await stop();rmSync(dir,{recursive:true,force:true});}};
}
test('HTTP rejects missing/wrong credentials, untrusted Origin, spoofed seat and malformed calls',async()=>{
 const f=await fixture();try{
  for(const authorization of ['', 'Bearer wrong'])assert.equal((await f.rpc('room_read',{}, {headers:{Authorization:authorization}})).status,401);
  assert.equal((await f.rpc('room_read',{}, {headers:{Origin:'https://evil.test'}})).status,403);
  assert.equal((await f.rpc('room_say',{message:'test',seat:'i_Other'})).data.result.isError,true);
  assert.equal((await f.rpc('room_read',{count:0})).data.result.isError,true);
  assert.equal((await f.rpc('room_read',{unknown:1})).data.result.isError,true);
  assert.equal(f.count(),0);
 }finally{await f.close();}
});
test('60 concurrent authenticated reads remain isolated and succeed',async()=>{
 const f=await fixture();try{
  for(let round=0;round<3;round++){
   const responses=await Promise.all(Array.from({length:20},(_,i)=>f.rpc('room_read',{count:i+1},{id:i+1})));
   responses.forEach((r,i)=>{assert.equal(r.status,200);assert.equal(r.data.id,i+1);assert.equal(JSON.parse(r.data.result.content[0].text).args[2],String(i+1));});
  }assert.equal(f.count(),60);
 }finally{await f.close();}
});

test('desktop project targets are validated and bound to the dispatch receipt', async () => {
 const f = await fixture();
 try {
  writeFileSync(join(f.dir, 'runtime.json'), JSON.stringify({
   instance: 'test-instance', rid: 'test-room', seats: {brain: 'i_TestBrain', codex: 'i_TestCodex'},
  }));
  const args = {message: '@codex TASK-PROJECT test placement', request_id: 'placement-request-01', executor: 'desktop', project_id: null};
  for (const change of [{executor: 'headless'}, {project_id: ''}, {project_id: {}}, {project_id: 4}, {project_id: 'a/b'}, {message: 'ordinary chat'}]) {
   assert.equal((await f.rpc('room_say', {...args, ...change})).data.result.isError, true);
  }
  assert.equal(f.count(), 0);
  assert.ok(!(await f.rpc('room_say', args)).data.result.isError);
  assert.ok(!(await f.rpc('room_say', args)).data.result.isError);
  const omitted = {...args}; delete omitted.project_id;
  assert.equal((await f.rpc('room_say', omitted)).data.result.isError, true);
  assert.equal((await f.rpc('room_say', {...args, project_id: 'local-one'})).data.result.isError, true);
  assert.equal(f.count(), 1);
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(join(f.dir, 'delivery.sqlite3'));
  assert.equal(db.prepare('SELECT project_target FROM delivery').get().project_target, 'null');
  db.close();
 } finally { await f.close(); }
});

test('continuation validates UUIDs and keeps retries on the selected conversation', async () => {
 const f = await fixture();
 try {
  writeFileSync(join(f.dir, 'runtime.json'), JSON.stringify({
   instance: 'test-instance', rid: 'test-room', seats: {brain: 'i_TestBrain', codex: 'i_TestCodex'},
  }));
  const thread = '11111111-AAAA-4111-8111-111111111111';
  const args = {message: '@codex TASK-CONTINUE test continuation', request_id: 'continuation-request-01', executor: 'desktop', thread_id: thread};
  for (const change of [{thread_id: 'current'}, {thread_id: ''}, {thread_id: {}}, {thread_id: 4},
    {executor: 'headless'}, {project_id: null}, {message: 'ordinary message'}]) {
   assert.equal((await f.rpc('room_say', {...args, ...change})).data.result.isError, true);
  }
  assert.equal(f.count(), 0);
  assert.ok(!(await f.rpc('room_say', args)).data.result.isError);
  assert.ok(!(await f.rpc('room_say', {...args, thread_id: thread.toLowerCase()})).data.result.isError);
  await f.stop(); await f.start();
  assert.ok(!(await f.rpc('room_say', args)).data.result.isError);
  for (const thread_id of [null, '22222222-2222-4222-8222-222222222222']) {
   assert.equal((await f.rpc('room_say', {...args, thread_id})).data.result.isError, true);
  }
  const omitted = {...args}; delete omitted.thread_id;
  assert.equal((await f.rpc('room_say', omitted)).data.result.isError, true);
  assert.equal(f.count(), 1);
  const status = JSON.parse((await f.rpc('task_status', {task_id: 'TASK-CONTINUE', request_id: args.request_id})).data.result.content[0].text);
  assert.equal(status.thread_id, thread.toLowerCase());
  assert.equal(status.conversation_mode, 'continue');
  assert.ok(!(await f.rpc('room_say', {...args, request_id: 'continuation-new-01', thread_id: null, executor: 'headless'})).data.result.isError);
  assert.equal(f.count(), 2);
 } finally { await f.close(); }
});
test('MCP process restarts accept stale session headers without duplicating reads',async()=>{
 const f=await fixture();try{
  for(let i=0;i<3;i++){
   assert.equal((await f.rpc('room_read',{}, {headers:{'Mcp-Session-Id':'obsolete-client-session'}})).status,200);
   await f.stop();await f.start();
  }assert.equal((await f.rpc('room_read')).status,200);assert.equal(f.count(),4);
 }finally{await f.close();}
});
test('lost HTTP response retries return the original receipt without repeating dispatch',async()=>{
 const f=await fixture();try{
  const args={message:'synthetic no worker mention',request_id:'stable-disconnect-001'};
  const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'room_say',arguments:args}});
  const req=http.request(f.origin+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+f.token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'}},res=>res.resume());
  req.on('error',()=>{});req.end(body);
  for(let i=0;i<100&&f.count()<1;i++)await delay(10);
  assert.equal(f.count(),1);req.destroy();await delay(250);
  const retry=await f.rpc('room_say',args);assert.equal(retry.status,200);assert.ok(!retry.data.result.isError);
  assert.equal(f.count(),1);
  await f.stop();await f.start();
  assert.deepEqual((await f.rpc('room_say',args)).data.result,retry.data.result);assert.equal(f.count(),1);
 }finally{await f.close();}
});
test('concurrent copies send once; mismatched reuse and missing IDs fail without dispatch',async()=>{
 const f=await fixture();try{
  const args={message:'same intended task',request_id:'concurrent-request-001'};
  const replies=await Promise.all(Array.from({length:20},()=>f.rpc('room_say',args)));
  assert.ok(replies.some(r=>!r.data.result.isError));assert.equal(f.count(),1);
  assert.ok(!(await f.rpc('room_say',args)).data.result.isError);
  assert.equal((await f.rpc('room_say',{...args,message:'different task'})).data.result.isError,true);
  assert.equal((await f.rpc('room_say',{message:'no request ID'})).data.result.isError,true);
  assert.equal(f.count(),1);
 }finally{await f.close();}
});
test('distinct concurrent writes are not coalesced',async()=>{
 const f=await fixture();try{
  const replies=await Promise.all(Array.from({length:12},(_,i)=>f.rpc('room_say',{message:'independent '+i,request_id:'independent-task-'+i})));
  replies.forEach(r=>assert.ok(!r.data.result.isError));assert.equal(f.count(),12);
 }finally{await f.close();}
});
test('uncertain CLI failures remain blocked across retry and restart',async()=>{
 const f=await fixture();try{
  const args={message:'fail-after-record',request_id:'uncertain-request-001'};
  assert.equal((await f.rpc('room_say',args)).data.result.isError,true);
  assert.equal((await f.rpc('room_say',args)).data.result.isError,true);assert.equal(f.count(),1);
  await f.stop();await f.start();
  assert.equal((await f.rpc('room_say',args)).data.result.isError,true);assert.equal(f.count(),1);
 }finally{await f.close();}
});
test('process loss after dispatch but before receipt cannot replay the task',async()=>{
 const f=await fixture();try{
  const args={message:'crash-window',request_id:'crash-window-001'};
  const inFlight=f.rpc('room_say',args).catch(()=>null);
  for(let i=0;i<100&&f.count()<1;i++)await delay(5);
  assert.equal(f.count(),1);await f.stop('SIGKILL');await inFlight;
  await f.start();
  assert.equal((await f.rpc('room_say',args)).data.result.isError,true);assert.equal(f.count(),1);
  await delay(250);
 }finally{await f.close();}
});

test('a hung CLI times out, stays deduplicated, and leaves the service usable', {timeout: 40000}, async()=>{
 const f=await fixture();try{
  const args={message:'hang-after-record',request_id:'hung-request-001'};
  const start=Date.now(),result=await f.rpc('room_say',args);
  assert.equal(result.data.result.isError,true);
  assert.ok(Date.now()-start>=29000,'real production timeout must be exercised');
  assert.equal((await f.rpc('room_say',args)).data.result.isError,true);
  assert.equal(f.count(),1);
  assert.ok(!(await f.rpc('room_read')).data.result.isError);
  assert.equal(f.count(),2);
 }finally{await f.close();}
});

test('authenticated task status reports current turns, rejects cross-Room records and detects lost heartbeat', async () => {
 const f = await fixture();
 try {
  const sessions = join(f.dir, 'sessions');
  mkdirSync(sessions);
  writeFileSync(join(f.dir, 'runtime.json'), JSON.stringify({
   instance: 'test-instance', rid: 'test-room', seats: {brain: 'i_TestBrain', codex: 'i_TestCodex'},
  }));
  const args = {task_id: 'TASK-STOCK-1'};
  const query = async () => JSON.parse((await f.rpc('task_status', args)).data.result.content[0].text);
  const now = Date.now() / 1000;
  const record = {
   agent: 'codex', room_id: 'test-room', member_id: 'i_TestCodex', native_session_id: 'original-session',
   reply: 'private transcript', task_runs: {[args.task_id]: {status: 'running', started_at: now, heartbeat_at: now}},
  };
  const save = (value, name = 'a') => writeFileSync(join(sessions, name.repeat(64) + '.json'), JSON.stringify(value));
  save({...record, room_id: 'another-room'}, 'b');
  assert.equal((await query()).status, 'unknown');
  save(record);
  assert.equal((await query()).status, 'starting');
  record.task_runs[args.task_id].last_event_at = now;
  save(record);
  assert.equal((await query()).status, 'running');
  assert.equal((await query()).reply, undefined);
  record.task_runs[args.task_id].heartbeat_at = now - 25;
  save(record);
  assert.equal((await query()).reason, 'heartbeat_lost');
  record.task_runs[args.task_id].status = 'blocked';
  save(record);
  assert.equal((await query()).status, 'blocked');
  record.task_runs[args.task_id].status = 'awaiting_review';
  save(record);
  await f.stop(); await f.start();
  assert.equal((await query()).status, 'awaiting_review');
  assert.equal((await query()).native_session_id, 'original-session');
  assert.equal((await f.rpc('task_status', args, {headers: {Authorization: ''}})).status, 401);
  assert.equal(f.count(), 0);
 } finally { await f.close(); }
});
