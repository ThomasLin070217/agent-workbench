const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync,readFileSync,writeFileSync,chmodSync,symlinkSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createHash}=require('node:crypto');

async function fixture(){
 const {createOAuth}=await import('../mcp-server/oauth.mjs');
 const express=(await import('../mcp-server/node_modules/express/index.js')).default;
 const dir=mkdtempSync(join(tmpdir(),'oauth-stability-'));
 const app=express(),server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const origin=`http://127.0.0.1:${server.address().port}`,adminToken='synthetic-local-admin-for-tests-only-1108',stateFile=join(dir,'oauth.json');
 const options={issuer:origin,stateFile,adminToken},oauth=createOAuth(options);app.use(oauth.router);
 const post=async(path,body)=>{
  const r=await fetch(origin+path,{method:'POST',body:new URLSearchParams(body)});return {status:r.status,body:await r.json()};
 };
 const callback='https://chatgpt.com/connector_platform_oauth_redirect';
 const register=async()=>{
  const r=await fetch(origin+'/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({redirect_uris:[callback],token_endpoint_auth_method:'none',scope:'room'})});assert.equal(r.status,201);return r.json();
 };
 const auth=async(client)=>{
  const verifier='v'.repeat(64),challenge=createHash('sha256').update(verifier).digest('base64url');
  const p=new URLSearchParams({client_id:client.client_id,response_type:'code',redirect_uri:callback,code_challenge:challenge,code_challenge_method:'S256',resource:origin+'/mcp',scope:'room'});
  const r=await fetch(origin+'/authorize?'+p,{redirect:'manual'});assert.equal(r.status,302);
  const path=r.headers.get('location'),id=path.split('/').at(-1);
  return {id,path,approve:()=>fetch(origin+'/oauth/local-approve/'+id,{method:'POST',headers:{Authorization:'Bearer '+adminToken}}),code:async()=>{const response=await fetch(origin+path,{redirect:'manual'});assert.equal(response.status,302);return {client_id:client.client_id,grant_type:'authorization_code',code:new URL(response.headers.get('location')).searchParams.get('code'),redirect_uri:callback,code_verifier:verifier,resource:origin+'/mcp'};}};
 };
 const grant=async()=>{const client=await register(),a=await auth(client);assert.equal((await a.approve()).status,200);const code=await a.code();const t=await post('/token',code);assert.equal(t.status,200);return {client,tokens:t.body};};
 return {origin,adminToken,options,stateFile,dir,oauth,createOAuth,register,auth,grant,post,close:async()=>{await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true});}};
}

test('concurrent authorization-code redemption and refresh each succeed exactly once',async()=>{
 const f=await fixture();try{
  const client=await f.register(),a=await f.auth(client);await a.approve();const code=await a.code();
  const codes=await Promise.all(Array.from({length:8},()=>f.post('/token',code)));
  assert.equal(codes.filter(r=>r.status===200).length,1);
  codes.filter(r=>r.status!==200).forEach(r=>assert.equal(r.body.error,'invalid_grant'));
  const tokens=codes.find(r=>r.status===200).body;
  const refresh={client_id:client.client_id,grant_type:'refresh_token',refresh_token:tokens.refresh_token,resource:f.origin+'/mcp'};
  const refreshes=await Promise.all(Array.from({length:8},()=>f.post('/token',refresh)));
  assert.equal(refreshes.filter(r=>r.status===200).length,1);
  assert.equal((await f.oauth.provider.verifyAccessToken(refreshes.find(r=>r.status===200).body.access_token)).clientId,client.client_id);
 }finally{await f.close();}
});
test('access tokens expire, refresh renews them, and revoked refresh cannot mint new access',async()=>{
 const f=await fixture(),realNow=Date.now;try{
  const {client,tokens}=await f.grant(),start=realNow();Date.now=()=>start+3601*1000;
  await assert.rejects(f.oauth.provider.verifyAccessToken(tokens.access_token));
  const renewed=await f.post('/token',{client_id:client.client_id,grant_type:'refresh_token',refresh_token:tokens.refresh_token,resource:f.origin+'/mcp'});assert.equal(renewed.status,200);
  await f.oauth.provider.revokeToken(client,{token:renewed.body.refresh_token});
  assert.equal((await f.post('/token',{client_id:client.client_id,grant_type:'refresh_token',refresh_token:renewed.body.refresh_token})).status,400);
 }finally{Date.now=realNow;await f.close();}
});
test('expired pending approvals and unredeemed codes are rejected',async()=>{
 const f=await fixture(),realNow=Date.now;try{
  const client=await f.register(),pending=await f.auth(client),start=realNow();Date.now=()=>start+601*1000;
  assert.equal((await pending.approve()).status,410);Date.now=realNow;
  const a=await f.auth(client);await a.approve();const code=await a.code();Date.now=()=>start+301*1000;
  assert.equal((await f.post('/token',code)).status,400);
 }finally{Date.now=realNow;await f.close();}
});
test('one client cannot refresh or revoke another client grant',async()=>{
 const f=await fixture();try{
  const {client,tokens}=await f.grant(),other=await f.register();
  assert.equal((await f.post('/token',{client_id:other.client_id,grant_type:'refresh_token',refresh_token:tokens.refresh_token})).status,400);
  await f.oauth.provider.revokeToken(other,{token:tokens.access_token});assert.equal((await f.oauth.provider.verifyAccessToken(tokens.access_token)).clientId,client.client_id);
 }finally{await f.close();}
});
test('corrupt, over-permissive and symlinked grant stores fail closed',async()=>{
 const f=await fixture();try{
  await f.grant();const good=readFileSync(f.stateFile);
  writeFileSync(f.stateFile,'{broken');assert.throws(()=>f.createOAuth(f.options));
  writeFileSync(f.stateFile,good);chmodSync(f.stateFile,0o644);assert.throws(()=>f.createOAuth(f.options),/private/);
  chmodSync(f.stateFile,0o600);const link=join(f.dir,'link.json');symlinkSync(f.stateFile,link);assert.throws(()=>f.createOAuth({...f.options,stateFile:link}),/private/);
 }finally{await f.close();}
});
test('restart loses pending auth codes but preserves issued grants and clients',async()=>{
 const f=await fixture();try{
  const {client,tokens}=await f.grant();const a=await f.auth(client);await a.approve();const code=await a.code();
  const restarted=f.createOAuth(f.options);
  await assert.rejects(restarted.provider.challengeForAuthorizationCode(client,code.code));
  assert.equal((await restarted.provider.verifyAccessToken(tokens.access_token)).clientId,client.client_id);
 }finally{await f.close();}
});
test('a token is invalid at its advertised expiration instant',async()=>{
 const f=await fixture(),realNow=Date.now;try{
  const {tokens}=await f.grant(),info=await f.oauth.provider.verifyAccessToken(tokens.access_token);
  Date.now=()=>info.expiresAt*1000;
  await assert.rejects(f.oauth.provider.verifyAccessToken(tokens.access_token));
 }finally{Date.now=realNow;await f.close();}
});
