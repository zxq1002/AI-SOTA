import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { sha256, newTotpSecret, totpCode } from '../src/lib/auth.js';

const businessDay = () => new Date(Date.now()+8*3600000).toISOString().slice(0,10);
const formHeaders = { host:'briefings.test', 'content-type':'application/x-www-form-urlencoded', 'x-forwarded-proto':'https' };
async function fixture(t, overrides={}, runtime={}) {
  const dir=mkdtempSync(join(tmpdir(),'briefing-module-'));
  const db=openDb(':memory:');
  const app=buildApp({db,mailer:null,pusher:null,...runtime,config:{siteTitle:'模块验收',siteTagline:'隔离验收',publicUrl:'https://briefings.test',adminUser:'admin',adminPassword:'module-test-password',sessionSecret:'module-test-secret',publishToken:'module-report-token',secureCookies:false,trustProxy:true,maxUploadMB:5,draftTtlDays:14,dataDir:dir,backupDir:join(dir,'backups'),...overrides}});
  await app.ready();
  t.after(async()=>{await app.close();db.close();rmSync(dir,{recursive:true,force:true});});
  const login=await app.inject({method:'POST',url:'/admin/login',headers:formHeaders,payload:'username=admin&password=module-test-password'});
  let cookie=login.cookies.find(c=>c.name==='rs_sess')?.value,csrf='';
  if(cookie){const page=await app.inject({url:'/admin',cookies:{rs_sess:cookie}});csrf=page.body.match(/name="_csrf" value="([^"]+)"/)?.[1]||'';}
  const post=(url,body)=>app.inject({method:'POST',url,headers:formHeaders,cookies:{rs_sess:cookie},payload:new URLSearchParams({_csrf:csrf,...body}).toString()});
  const get=url=>app.inject({url,headers:formHeaders,cookies:{rs_sess:cookie}});
  const cas=b=>({pending_revision:String(b.pending_revision),current_version_id:b.current_version_id||'',metadata_revision:String(b.metadata_revision),scan_config_revision:String(b.scan_config_revision)});
  const feed=app.briefings.createFeed({name:'科技测试日报',channel_key:'muse',publish_policy:'auto_first'},'admin');
  const token=app.briefings.createToken({name:'模块连接',channel_key:'muse',feed_ids:[feed.id],scopes:['briefings:submit','briefings:read-own'],transports:['http','mcp']},'admin');
  const input=(extra={})=>({feed_id:feed.id,brief_date:businessDay(),title:'自动资讯',generated_at:new Date().toISOString(),markdown:'科技资讯公开正文，包含可阅读的科技进展。',...extra});
  const submit=body=>app.inject({method:'POST',url:'/briefings-api/v1/briefings',headers:{host:'briefings.test','x-forwarded-proto':'https',authorization:`Bearer ${token.token}`},payload:body});
  return {app,db,dir,cookie,csrf,post,get,cas,feed,token,input,submit};
}

test('全站闭环：自动首稿、重复回执、待审修订、下架保护、明确再上架及删除',async t=>{
  const {app,db,post,get,cas,input,submit}=await fixture(t);
  const first=await submit(input());assert.equal(first.statusCode,200,first.body);const receipt=first.json();assert.equal(receipt.submission_status,'adopted');
  let b=app.briefings.get(receipt.briefing_id);
  assert.equal((await app.inject('/briefings/'+b.slug)).statusCode,200);
  // 前台只标明上架方式，审核状态仅后台可见
  const autoPage=(await app.inject('/briefings/'+b.slug)).body;
  assert.match(autoPage,/<span class="briefing-method auto">自动上架<\/span>/);assert.ok(!/已人工审核|未经人工审核|briefing-review/.test(autoPage));
  assert.match((await app.inject('/briefings')).body,/<span class="briefing-method auto">自动上架<\/span>/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM reports').n,0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n,0);
  assert.equal((await app.inject('/r/'+b.slug)).statusCode,404);
  assert.ok(!(await app.inject('/feed.xml')).body.includes('自动资讯'));
  const repeat=await submit(input());assert.equal(repeat.json().duplicate,true);assert.equal(repeat.json().version_seq,1);
  const revised=await submit(input({title:'修订标题',markdown:'新的科技进展正文仍需要管理员人工审核。'}));assert.equal(revised.json().submission_status,'pending_review');
  assert.ok(!(await app.inject('/briefings/'+b.slug)).body.includes('修订标题'));
  b=app.briefings.get(b.id);assert.equal((await post(`/admin/briefings/${b.id}/unpublish`,cas(b))).statusCode,303);
  assert.equal((await app.inject('/briefings/'+b.slug)).statusCode,404);
  b=app.briefings.get(b.id);
  // A forged adopt-and-publish request cannot overturn an administrator's unpublish.
  assert.equal((await post(`/admin/briefings/${b.id}/adopt`,{...cas(b),publish:'1'})).statusCode,303);
  b=app.briefings.get(b.id);assert.equal(b.status,'unpublished');assert.equal(b.current_version.seq,2);
  assert.equal((await post(`/admin/briefings/${b.id}/publish`,cas(b))).statusCode,303);
  const manualPage=(await app.inject('/briefings/'+b.slug)).body;
  assert.match(manualPage,/修订标题/);assert.match(manualPage,/<span class="briefing-method manual">人工上架<\/span>/);assert.ok(!/已人工审核|未经人工审核|briefing-review/.test(manualPage));
  assert.match((await get('/admin/briefings')).body,/已人工审核/,'后台仍显示审核状态');
  b=app.briefings.get(b.id);assert.equal((await post(`/admin/briefings/${b.id}/delete`,cas(b))).statusCode,303);
  assert.equal((await submit(input())).json().briefing_status,'deleted');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_versions').n,0);
  assert.equal((await get('/admin/briefings')).statusCode,200);
});

test('后台登录、CSRF和IP保护覆盖简报管理，云端机器入口不受后台IP白名单误伤',async t=>{
  const f=await fixture(t);
  const anonymous=await f.app.inject('/admin/briefings');assert.equal(anonymous.statusCode,302);
  const badCsrf=await f.app.inject({method:'POST',url:'/admin/briefings/auto-publish',headers:formHeaders,cookies:{rs_sess:f.cookie},payload:'_csrf=wrong&paused=1'});assert.equal(badCsrf.statusCode,403);
  assert.equal(f.app.briefings.getAutoPublishState().paused,false);
  const origin=await f.app.inject({method:'POST',url:'/admin/briefings/auto-publish',headers:{...formHeaders,origin:'https://evil.test'},cookies:{rs_sess:f.cookie},payload:new URLSearchParams({_csrf:f.csrf,paused:'1'}).toString()});assert.equal(origin.statusCode,403);
  const blocked=await fixture(t,{adminAllowedIps:['192.0.2.99']});
  assert.equal((await blocked.app.inject('/admin/briefings')).statusCode,404);
  assert.equal((await blocked.submit(blocked.input())).statusCode,200);
});

test('新增页面规范化保留普通跳转，机器入口和OAuth地址不重定向且不缓存',async t=>{
  const {app}=await fixture(t);
  assert.equal((await app.inject('/about/')).statusCode,301);
  for(const url of ['/mcp/briefings/','/mcp/unknown/','/briefings-api/v1/briefings/','/oauth/token/','/.well-known/oauth-protected-resource/mcp/briefings/']) {
    for(const method of ['GET','HEAD']) {
      const response=await app.inject({method,url});
      assert.equal(response.statusCode,404,url);
      assert.equal(response.headers.location,undefined,url);
      assert.match(response.headers['content-type'],/^application\/json/,url);
      assert.equal(response.headers['cache-control'],'no-store',url);
      assert.equal(response.headers.link,undefined,url);
    }
  }
});

test('暂停接收、恢复不追溯发布与原报告/简报待审计数隔离',async t=>{
  const {app,post,submit,input,db}=await fixture(t);
  assert.equal((await post('/admin/briefings/auto-publish',{paused:'1'})).statusCode,303);
  const pending=(await submit(input())).json();assert.equal(pending.submission_status,'pending_review');assert.equal(pending.review_reason,'global_paused');
  assert.equal((await post('/admin/briefings/auto-publish',{paused:'0'})).statusCode,303);
  assert.equal((await submit(input())).json().submission_status,'pending_review');
  assert.equal(app.briefings.pendingCount(),1);assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n,0);
  const page=await app.inject('/briefings');assert.ok(!page.body.includes('自动资讯'));
});

test('下架使旧管理页面失效，再上架不能补造或抹掉当前版本的真实审核记录',async t=>{
  const {app,post,cas,input,submit}=await fixture(t);
  const first=(await submit(input())).json();let b=app.briefings.get(first.briefing_id),old=cas(b);
  assert.equal((await post(`/admin/briefings/${b.id}/unpublish`,old)).statusCode,303);
  assert.equal((await post(`/admin/briefings/${b.id}/publish`,old)).statusCode,409);
  b=app.briefings.get(b.id);assert.equal((await post(`/admin/briefings/${b.id}/publish`,cas(b))).statusCode,303);
  b=app.briefings.get(b.id);assert.equal(b.reviewed_at,null);
  assert.equal((await post(`/admin/briefings/${b.id}/review`,cas(b))).statusCode,303);b=app.briefings.get(b.id);const reviewed=b.reviewed_at;assert.ok(reviewed);
  assert.equal((await post(`/admin/briefings/${b.id}/unpublish`,cas(b))).statusCode,303);b=app.briefings.get(b.id);
  assert.equal((await post(`/admin/briefings/${b.id}/publish`,cas(b))).statusCode,303);
  assert.equal(app.briefings.get(b.id).reviewed_at,reviewed);
});

test('主应用授权确认CSP局部生效，缺TOTP不发写授权',async t=>{
  const {app,db,get,post,csrf,cookie}=await fixture(t);
  const feed=app.briefings.createFeed({name:'ChatGPT测试',channel_key:'chatgpt'},'admin');
  app.briefingOAuth.openRegistration('admin');
  const client=app.briefingOAuth.register({client_name:'ChatGPT测试',redirect_uris:['https://chatgpt.com/connector/oauth/module-test'],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']},{ip:'192.0.2.1'});
  const verifier='v'.repeat(64),challenge=Buffer.from(sha256(verifier),'hex').toString('base64url');
  const auth=app.briefingOAuth.authorize({client_id:client.client_id,redirect_uri:client.redirect_uris[0],response_type:'code',code_challenge:challenge,code_challenge_method:'S256',resource:app.briefingOAuth.resource,scope:'briefings:submit briefings:read-own offline_access',state:'module-state'},{ip:'192.0.2.1'});
  const consent=await get(auth.consentPath);assert.equal(consent.statusCode,200,consent.body);
  assert.ok(!consent.headers['content-security-policy'].includes('form-action'));
  assert.match(consent.headers['content-security-policy'],/frame-ancestors 'none'/);
  assert.equal(consent.headers['referrer-policy'],'same-origin');assert.equal(consent.headers['cache-control'],'no-store');
  assert.match((await get('/admin/briefings')).headers['content-security-policy'],/form-action 'self'/);
  const denied=await post(auth.consentPath,{decision:'approve',channel_key:'chatgpt',feed_ids:feed.id,scopes:'briefings:submit',offline_access:'1',code:'000000'});
  assert.equal(denied.statusCode,403,denied.body);assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_oauth_codes').n,0);
  assert.ok(!denied.headers['content-security-policy'].includes('form-action'));
  // 浏览器在 no-referrer 页面提交表单时发送 Origin: null；same-origin 页面发送本站 Origin，应能通过同源校验进入 TOTP 检查。
  const viaBrowser=origin=>app.inject({method:'POST',url:auth.consentPath,headers:{...formHeaders,origin},cookies:{rs_sess:cookie},payload:new URLSearchParams({_csrf:csrf,decision:'approve',channel_key:'chatgpt',feed_ids:feed.id,scopes:'briefings:submit',code:'000000'}).toString()});
  const nullOrigin=await viaBrowser('null');assert.equal(nullOrigin.statusCode,403);assert.equal(nullOrigin.body,'来源校验失败');
  const siteOrigin=await viaBrowser('https://briefings.test');assert.equal(siteOrigin.statusCode,403);assert.notEqual(siteOrigin.body,'来源校验失败');assert.match(siteOrigin.body,/TOTP|验证码/);
});

test('普通发布API检查截断，简报无可信PUBLIC_URL时不回落Host',async t=>{
  const f=await fixture(t);
  f.app.store.saveRule({kind:'keyword',name:'大量命中',pattern:'marker',action:'mask',replacement:'x',enabled:true},'admin');
  const source=f.app.store.createDraft({sourceName:'scanner.md',raw:'marker '.repeat(5002),meta:{}});
  assert.equal(source.scan.truncated,true);
  const report=await f.app.inject({method:'POST',url:'/api/v1/publish',headers:{authorization:'Bearer module-report-token'},payload:{filename:'截断.md',content:'marker '.repeat(5002)}});
  assert.equal(report.statusCode,202,report.body);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM reports').n,0);
  const bad=await fixture(t,{publicUrl:'https://briefings.test/path',briefingsAllowedHosts:['briefings.test']});
  const receipt=(await bad.submit(bad.input())).json();assert.equal(receipt.public_url,undefined);
  assert.equal(bad.app.briefingOAuth.enabled,false);
});

for (const custom of [false,true]) test(`完整OAuth授权与刷新调用MCP（${custom ? '自定义来源与回调' : '原ChatGPT连接'}），OAuth资源不能用于固定HTTP`,async t=>{
  const {app,db,get,cookie,csrf}=await fixture(t);
  const feed=app.briefings.createFeed({name:'OAuth云端日报',...(custom ? {channel_name:'我的自动简报来源'} : {channel_key:'chatgpt'}),transports:['mcp'],publish_policy:'auto_first'},'admin');
  const redirect=custom ? 'https://agent.example.test/oauth/callback?deployment=cloud' : 'https://chatgpt.com/connector/oauth/full-flow';
  if(custom) app.briefingOAuth.setTrustedRedirects([redirect],0,'admin');
  db.setMeta('totp_secret',newTotpSecret());db.setMeta('totp_last_step','0');
  app.briefingOAuth.openRegistration('admin');
  const registered=await app.inject({method:'POST',url:'/oauth/register',headers:{host:'briefings.test','x-forwarded-proto':'https'},payload:{client_name:'测试云端',redirect_uris:[redirect],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']}});
  assert.equal(registered.statusCode,201,registered.body);const client=registered.json();
  const verifier='z'.repeat(64),challenge=Buffer.from(sha256(verifier),'hex').toString('base64url');
  const authorized=app.briefingOAuth.authorize({client_id:client.client_id,redirect_uri:client.redirect_uris[0],response_type:'code',code_challenge:challenge,code_challenge_method:'S256',resource:app.briefingOAuth.resource,scope:'briefings:submit briefings:read-own offline_access',state:'full-flow-state'},{ip:'192.0.2.2'});
  assert.equal((await get(authorized.consentPath)).statusCode,200);
  const form=new URLSearchParams({_csrf:csrf,decision:'approve',channel_key:feed.channel_key,feed_ids:feed.id,offline_access:'1',code:totpCode(db.getMeta('totp_secret'))});
  form.append('scopes','briefings:submit');form.append('scopes','briefings:read-own');
  const approved=await app.inject({method:'POST',url:authorized.consentPath,headers:formHeaders,cookies:{rs_sess:cookie},payload:form.toString()});
  assert.equal(approved.statusCode,303,approved.body);const callback=new URL(approved.headers.location);
  assert.equal(callback.searchParams.get('state'),'full-flow-state');assert.equal(callback.searchParams.get('iss'),'https://briefings.test');
  const exchange=await app.inject({method:'POST',url:'/oauth/token',headers:formHeaders,payload:new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,redirect_uri:client.redirect_uris[0],code:callback.searchParams.get('code'),code_verifier:verifier,resource:app.briefingOAuth.resource}).toString()});
  assert.equal(exchange.statusCode,200,exchange.body);const tokens=exchange.json();assert.ok(tokens.refresh_token);
  const body={jsonrpc:'2.0',id:'oauth-submit',method:'tools/call',params:{name:'submit_tech_briefing',arguments:{feed_id:feed.id,brief_date:businessDay(),title:'OAuth定时测试',generated_at:new Date().toISOString(),markdown:'这是通过已认证OAuth连接提交的科技资讯。'},_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{},'io.modelcontextprotocol/clientInfo':{name:'test-cloud',version:'1.0'}}}};
  const headers={host:'briefings.test','x-forwarded-proto':'https',authorization:`Bearer ${tokens.access_token}`,accept:'application/json, text/event-stream','mcp-protocol-version':'2026-07-28','mcp-method':'tools/call','mcp-name':'submit_tech_briefing'};
  const submitted=await app.inject({method:'POST',url:'/mcp/briefings',headers,payload:body});assert.equal(submitted.statusCode,200,submitted.body);assert.equal(submitted.json().result.structuredContent.briefing_status,'published');
  const forbidden=await app.inject({method:'POST',url:'/briefings-api/v1/briefings',headers:{host:'briefings.test','x-forwarded-proto':'https',authorization:headers.authorization},payload:body.params.arguments});assert.equal(forbidden.statusCode,401,forbidden.body);assert.equal(forbidden.json().error,'invalid_token');
  const refreshed=await app.inject({method:'POST',url:'/oauth/token',headers:formHeaders,payload:new URLSearchParams({grant_type:'refresh_token',client_id:client.client_id,refresh_token:tokens.refresh_token,resource:app.briefingOAuth.resource}).toString()});assert.equal(refreshed.statusCode,200,refreshed.body);assert.notEqual(refreshed.json().refresh_token,tokens.refresh_token);
  const replay=await app.inject({method:'POST',url:'/oauth/token',headers:formHeaders,payload:new URLSearchParams({grant_type:'refresh_token',client_id:client.client_id,refresh_token:tokens.refresh_token,resource:app.briefingOAuth.resource}).toString()});assert.equal(replay.statusCode,400);
  const revoked=await app.inject({method:'POST',url:'/mcp/briefings',headers:{...headers,authorization:`Bearer ${refreshed.json().access_token}`},payload:body});assert.equal(revoked.statusCode,401,revoked.body);
});

test('到期提醒复用管理员通知设置并去重，恢复保护失效凭据而保留客户端',async t=>{
  const sent=[];
  const {app,db,token}=await fixture(t,{}, {pusher:{send:async message=>sent.push(message)}});
  const time=Date.now(),feed=app.briefings.createFeed({name:'提醒测试',channel_key:'chatgpt'},'admin');
  db.run("INSERT INTO briefing_oauth_clients(client_id,client_name,redirect_uris,created_at,first_authorized_at) VALUES('notice-client','提醒连接','[]',:time,:time)",{time});
  db.run("INSERT INTO briefing_oauth_grants(grant_id,client_id,channel_key,feed_ids,scope,offline_access,resource,authorized_at,idle_expires_at,absolute_expires_at) VALUES('notice-grant','notice-client','chatgpt',:feeds,'briefings:submit',1,'https://briefings.test/mcp/briefings',:time,:idle,:absolute)",{feeds:JSON.stringify([feed.id]),time,idle:time+30*86400000,absolute:time+6*86400000});
  const first=await app.briefingOAuth.maintain();assert.equal(first.notificationsSent,1);assert.equal(sent.length,1);assert.equal(sent[0].channel,'cmcc');assert.match(sent[0].content,/https:\/\/briefings.test\/admin\/mcp\/briefings\/authorizations/);
  await app.briefingOAuth.maintain();assert.equal(sent.length,1);
  db.tx(()=>{app.briefings.invalidateAfterRestore('test');app.briefingOAuth.invalidateAfterRestore('test');app.store.deleteAllSessions();});
  assert.equal(app.briefings.getAutoPublishState().paused,true);
  assert.throws(()=>app.briefings.authenticate(token.token,'http'),error=>error.code==='invalid_token');
  assert.ok(db.get("SELECT revoked_at FROM briefing_oauth_grants WHERE grant_id='notice-grant'").revoked_at);
  assert.equal(db.get("SELECT first_authorized_at FROM briefing_oauth_clients WHERE client_id='notice-client'").first_authorized_at,time);
  assert.equal(app.briefingOAuth.registrationWindow().open,false);
});

test('全站：机器修订进入待审时按通知设置推送，内容不含待审原文',async t=>{
  const pushed=[];
  const {app,input,submit}=await fixture(t,{},{pusher:{send:async msg=>{pushed.push(msg);}}});
  assert.equal((await submit(input())).json().submission_status,'adopted');
  const pending=await submit(input({title:'待审标题含内部代号',markdown:'待审正文含内部代号与敏感细节。'}));
  assert.equal(pending.json().submission_status,'pending_review',pending.body);
  for(let i=0;i<20&&!pushed.length;i++)await new Promise(r=>setImmediate(r));
  assert.equal(pushed.length,1);
  assert.match(pushed[0].title,/^待审核简报：科技测试日报 /);
  assert.match(pushed[0].content,new RegExp(`/admin/briefings/${pending.json().briefing_id}`));
  assert.ok(!JSON.stringify(pushed[0]).includes('内部代号'),'不含待审标题或正文');
  assert.ok(app.briefings.get(pending.json().briefing_id));
});


test('已上架简报的修订：采用后页首提示前台已更新，原样保存编辑不建立修订',async t=>{
  const {app,post,get,cas,input,submit,cookie}=await fixture(t);
  const flashOf=async(res)=>{
    const flash=res.cookies.find(c=>c.name==='rs_flash')?.value;
    const page=await app.inject({url:res.headers.location,headers:formHeaders,cookies:{rs_sess:cookie,...(flash?{rs_flash:flash}:{})}});
    return page.body.match(/<div class="flash ([a-z]*)" role="status">([^<]*)<\/div>/)?.slice(1)||[];
  };
  const first=(await submit(input())).json();
  // 修订带有会被自动脱敏的示例密钥：当前版本正文与原稿不同，编辑表单预填的是脱敏后正文
  assert.equal((await submit(input({title:'修订标题',markdown:'修订正文提到示例密钥 AKIAIOSFODNN7EXAMPLE，仍需人工审核。'}))).json().submission_status,'pending_review');
  let b=app.briefings.get(first.briefing_id);
  const detail=(await get(`/admin/briefings/${b.id}`)).body;
  assert.match(detail,/>采用并替换公开版本<\/button>/,'已上架时按钮写明会替换公开版本');
  assert.ok(!detail.includes('>采用并上架<'),'已上架时不显示采用并上架');
  assert.match(detail,/采用后读者立即看到新版本，无需再次上架/);
  const adopted=await post(`/admin/briefings/${b.id}/adopt`,cas(b));assert.equal(adopted.statusCode,303);
  assert.deepEqual(await flashOf(adopted),['ok','已采用版本 2，前台已更新为该版本']);
  b=app.briefings.get(b.id);assert.equal(b.pending,null);
  const v=b.current_version;assert.ok(v.content.includes('AKIA[已脱敏]'));
  const form=(x)=>({...cas(b),title:x.title,generated_at:x.generated_at,markdown:x.markdown,summary:x.summary||'',tags:JSON.stringify(x.tags||[]),sources:JSON.stringify(x.sources||[]),model:x.model||'',run_id:x.run_id||''});
  // 采用后紧接着原样保存编辑区（即本次线上出现的操作）：不建立修订，提示内容未变化
  const same=await post(`/admin/briefings/${b.id}/edit`,form({...v,markdown:v.content}));assert.equal(same.statusCode,303);
  assert.deepEqual(await flashOf(same),['warn','内容与当前版本相同，未建立新修订']);
  const after=app.briefings.get(b.id);assert.equal(after.pending,null);assert.equal(after.pending_revision,b.pending_revision);
  assert.ok(!(await get('/admin/briefings')).body.includes('修订待审'));
  // 有改动时照常建立待审候选并提示需要采用
  const changed=await post(`/admin/briefings/${b.id}/edit`,form({...v,markdown:v.content+'\n\n补充一句。'}));
  assert.deepEqual(await flashOf(changed),['ok',`已保存为待审候选 ${b.pending_revision+1}，采用后才会生效`]);
  b=app.briefings.get(b.id);assert.ok(b.pending);
  // 再原样保存待审候选：与候选相同，候选编号不变
  const again=await post(`/admin/briefings/${b.id}/edit`,form(b.pending));
  assert.deepEqual(await flashOf(again),['warn','内容与待审候选相同，未建立新修订']);
  assert.equal(app.briefings.get(b.id).pending_revision,b.pending_revision);
  // 丢弃也给出结果提示
  assert.deepEqual(await flashOf(await post(`/admin/briefings/${b.id}/reject`,cas(b))),['ok','已丢弃待审候选']);
});

// 按浏览器解析并提交表单：HTML 规范规定 textarea 开始标签后紧跟的第一个换行被丢弃（in body 插入模式），
// 字段值做实体解码，textarea 的换行在提交时规范为 CRLF
function browserForm(page,action){
  const form=page.match(new RegExp(`<form[^>]*action="${action.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}"[^>]*>([\\s\\S]*?)</form>`))?.[1];
  assert.ok(form,`页面中找不到表单 ${action}`);
  const decode=s=>s.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&');
  const fields={};
  for(const m of form.matchAll(/<input[^>]*\bname="([^"]+)"[^>]*\bvalue="([^"]*)"/g))fields[m[1]]=decode(m[2]);
  for(const m of form.matchAll(/<textarea[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g))fields[m[1]]=decode(m[2].replace(/^\n/,'')).replace(/\r?\n/g,'\r\n');
  return fields;
}

test('正文以空行开头时，经浏览器表单原样保存当前版本或待审候选都不建立修订',async t=>{
  const {app,post,get,input,submit}=await fixture(t);
  const markdown='\n### 1. 以空行开头的条目（示例 · 2026-10-23 · 官方发布）（P1 值得阅读）\n\n- **原文链接**：https://example.com/a\n';
  const first=(await submit(input({markdown}))).json();
  let b=app.briefings.get(first.briefing_id);
  assert.ok(b.current_version.content.startsWith('\n'),'存储的正文以换行开头');
  const action=`/admin/briefings/${b.id}/edit`;
  let fields=browserForm((await get(`/admin/briefings/${b.id}`)).body,action);
  assert.equal(fields.markdown.replace(/\r\n/g,'\n'),b.current_version.content,'浏览器得到的正文与存储一致');
  let res=await post(action,fields);assert.equal(res.statusCode,303);
  assert.equal(app.briefings.get(b.id).pending,null,'原样保存当前版本不建立修订');
  // 待审候选同样以空行开头
  await submit(input({markdown:markdown+'\n补充一句。\n'}));
  b=app.briefings.get(b.id);const revision=b.pending_revision;assert.ok(b.pending);
  fields=browserForm((await get(`/admin/briefings/${b.id}`)).body,action);
  assert.equal(fields.markdown.replace(/\r\n/g,'\n'),b.pending.markdown);
  res=await post(action,fields);assert.equal(res.statusCode,303);
  assert.equal(app.briefings.get(b.id).pending_revision,revision,'原样保存待审候选不改编号');
});

test('条目格式按来源在后台设置：回执带格式自检，新来源默认标准格式，改为不识别后前台回退原卡片',async t=>{
  const {app,db,post,get,input,submit}=await fixture(t);
  const {BRIEFING_FORMAT_EXAMPLE,BRIEFING_PROMPT_TEMPLATE}=await import('../src/content/briefing-format.js');
  const formats=Object.fromEntries(db.all('SELECT channel_key,item_format FROM briefing_channels').map(r=>[r.channel_key,r.item_format]));
  assert.deepEqual(formats,{chatgpt:'standard_v1',claude:'standard_v1',gemini:'standard_v1',muse:'standard_v1'},'迁移：所有来源用标准格式');
  // 符合模板的稿件：回执识别 3 条、无写法问题，前台按条目展示
  const ok=(await submit(input({markdown:BRIEFING_FORMAT_EXAMPLE}))).json();
  assert.deepEqual(ok.item_check,{format:'standard_v1',recognized:3,issues:[]});
  const b=app.briefings.get(ok.briefing_id);
  assert.match((await app.inject('/briefings')).body,/briefing-card has-items[\s\S]*?<span class="briefing-item-count">3 条<\/span>/);
  // 重复提交取回同一结果
  assert.deepEqual((await submit(input({markdown:BRIEFING_FORMAT_EXAMPLE}))).json().item_check,ok.item_check);
  // 不符合的修订：回执写明原因，后台待审候选显示同样的原因
  const bad=(await submit(input({markdown:'### 1. 甲（P1 值得阅读）\n\n- **原文链接**：https://example.com/a\n\n### 3. 乙（P1 值得阅读）\n'}))).json();
  assert.equal(bad.submission_status,'pending_review');
  assert.deepEqual(bad.item_check,{format:'standard_v1',recognized:0,reason:'编号须从 1 起连续，第 2 个编号标题的序号是 3（前一个是 1）',issues:[]});
  const detail=(await get(`/admin/briefings/${b.id}`)).body;
  assert.match(detail,/条目识别（标准格式 v1）：<strong>未识别<\/strong>，编号须从 1 起连续/,'待审候选的自检');
  assert.match(detail,/条目识别（标准格式 v1）：识别 3 条。/,'当前版本的自检');
  // 设置页：每个来源可选格式，模板可复制
  const page=(await get('/admin/mcp/briefings/sources')).body;
  assert.ok(page.includes(BRIEFING_PROMPT_TEMPLATE.split('\n')[0]),'设置页展示提示词模板');
  assert.match(page,/action="\/admin\/mcp\/briefings\/sources\/channels\/muse"[\s\S]*?<option value="standard_v1" selected>标准格式 v1<\/option>/);
  // 预置来源可改格式（不改名）；改为不识别后前台回退原卡片，修改记入操作记录
  const saved=await post('/admin/mcp/briefings/sources/channels/muse',{item_format:'none'});assert.equal(saved.statusCode,303);
  assert.equal(db.get("SELECT item_format FROM briefing_channels WHERE channel_key='muse'").item_format,'none');
  assert.equal(db.get("SELECT name FROM briefing_channels WHERE channel_key='muse'").name,'Muse');
  assert.ok(!(await app.inject('/briefings')).body.includes('has-items'),'不识别时按原卡片展示');
  assert.ok(db.get("SELECT detail FROM audit WHERE action='briefing.source_item_format'").detail.includes('"to":"none"'));
  assert.equal((await post('/admin/mcp/briefings/sources/channels/muse',{item_format:'standard_v2'})).statusCode,400,'未知格式被拒绝');
  assert.equal((await post('/admin/mcp/briefings/sources/channels/muse',{item_format:'chatgpt_legacy'})).statusCode,400,'旧写法只读兼容，不可选择');
  assert.ok(!page.includes('chatgpt_legacy'),'设置页不提供旧写法选项');
  // 新增自定义来源默认标准格式
  const created=await post('/admin/mcp/briefings/sources/feeds',{channel_key:'__new__',channel_name:'自建情报 Agent',name:'情报日报',transports:'http',enabled:'1'});
  assert.equal(created.statusCode,303);
  assert.equal(db.get("SELECT item_format FROM briefing_channels WHERE name='自建情报 Agent'").item_format,'standard_v1');
});

test('ChatGPT 旧二级标题写法：前台兼容按条目展示，回执与后台提示改用标准格式',async t=>{
  const {app,get}=await fixture(t);
  const feed=app.briefings.createFeed({name:'晨报',channel_key:'chatgpt',publish_policy:'auto_first'},'admin');
  const chatgpt=app.briefings.createToken({name:'ChatGPT',channel_key:'chatgpt',feed_ids:[feed.id],scopes:['briefings:submit'],transports:['http']},'admin');
  const legacy='# 晨报\n\n## 1. 示例平台发布依赖锁定能力（P1 值得阅读）\n\n**一手来源：** [变更说明](https://example.com/changelog)\n\n## 补遗｜示例网关授权绕过研究\n\n**一手研究：** [研究报告](https://example.net/report)\n';
  const res=await app.inject({method:'POST',url:'/briefings-api/v1/briefings',headers:{host:'briefings.test','x-forwarded-proto':'https',authorization:`Bearer ${chatgpt.token}`},
    payload:{feed_id:feed.id,brief_date:new Date(Date.now()+8*3600000).toISOString().slice(0,10),title:'晨报',generated_at:new Date().toISOString(),markdown:legacy}});
  const receipt=res.json();
  assert.equal(receipt.submission_status,'adopted',res.body);
  assert.equal(receipt.item_check.recognized,0,'回执只按标准格式检查');
  assert.match(receipt.item_check.reason,/使用了 ##，条目应使用 ###/);
  const list=(await app.inject('/briefings')).body;
  assert.match(list,/<span class="briefing-item-count">2 条<\/span>/,'已有旧写法简报照常按条目展示');
  const detail=(await get(`/admin/briefings/${receipt.briefing_id}`)).body;
  assert.match(detail,/<strong>不符合<\/strong>，[^；]*；已按旧 ChatGPT 格式兼容识别 2 条展示，新稿请改用标准格式 v1。/);
  // 议题入口的原文链接沿用旧写法的标签
  const b=app.briefings.get(receipt.briefing_id);
  const {topicDraft,extractItems}=await import('../src/lib/briefing-items.js');
  const [first]=extractItems(b.current_version,'standard_v1');
  assert.match(topicDraft(b,first.id,{origin:'https://briefings.test'}).body,/原文链接：https:\/\/example\.com\/changelog/);
});

test('格式自检的回执快照与来源设置的原子保存',async t=>{
  const {app,db,post,get,input,submit}=await fixture(t);
  // 只改模型（不进入指纹）后重放原机器输入：回执仍返回首次捕获的自检结果
  const original=input({summary:'固定摘要',model:'model-a',markdown:'### 1. 甲（示例 · 2026-10-23 · 官方发布）（P1 值得阅读）\n\n- **原文链接**：https://example.com/a\n'});
  const first=(await submit(original)).json();
  assert.deepEqual(first.item_check,{format:'standard_v1',recognized:1,issues:[]});
  const b=app.briefings.get(first.briefing_id),v=b.current_version;
  const edited=await post(`/admin/briefings/${b.id}/edit`,{pending_revision:String(b.pending_revision),current_version_id:b.current_version_id,metadata_revision:String(b.metadata_revision),scan_config_revision:String(b.scan_config_revision),
    title:v.title,generated_at:v.generated_at,markdown:v.content,summary:v.summary,tags:JSON.stringify(v.tags),sources:JSON.stringify(v.sources),model:'model-b',run_id:''});
  assert.equal(edited.statusCode,303);assert.ok(app.briefings.get(b.id).pending,'只改模型也建立候选');
  const replay=(await submit(original)).json();
  assert.equal(replay.duplicate,true);
  assert.deepEqual(replay.item_check,first.item_check,'编辑复用指纹后仍保留原输入的自检结果');
  // 缺少来源括号：回执与后台页面都反馈
  const missing=(await submit(input({summary:'固定摘要',markdown:'### 1. 没有来源括号（P1 值得阅读）\n\n- **原文链接**：https://example.com/b\n'}))).json();
  assert.deepEqual(missing.item_check.issues,['第 1 条缺少来源括号（来源 · 日期 · 类型）']);
  assert.match((await get(`/admin/briefings/${b.id}`)).body,/<li>第 1 条缺少来源括号（来源 · 日期 · 类型）<\/li>/);
  // 改名与非法格式一起提交：整体失败，名称、格式与审计都不变
  const created=await post('/admin/mcp/briefings/sources/feeds',{channel_key:'__new__',channel_name:'Origin Agent',name:'情报日报',transports:'http',enabled:'1'});
  assert.equal(created.statusCode,303);
  const key=db.get("SELECT channel_key FROM briefing_channels WHERE name='Origin Agent'").channel_key;
  const audits=()=>db.get("SELECT COUNT(*) AS n FROM audit WHERE action IN ('briefing.source_rename','briefing.source_item_format')").n;
  const before=audits();
  assert.equal((await post(`/admin/mcp/briefings/sources/channels/${key}`,{name:'Renamed Agent',item_format:'bogus'})).statusCode,400);
  assert.deepEqual({...db.get('SELECT name,item_format FROM briefing_channels WHERE channel_key=:key',{key})},{name:'Origin Agent',item_format:'standard_v1'});
  assert.equal(audits(),before,'失败请求不留审计');
  // 合法时名称与格式同时保存，各记一条审计
  assert.equal((await post(`/admin/mcp/briefings/sources/channels/${key}`,{name:'Renamed Agent',item_format:'none'})).statusCode,303);
  assert.deepEqual({...db.get('SELECT name,item_format FROM briefing_channels WHERE channel_key=:key',{key})},{name:'Renamed Agent',item_format:'none'});
  assert.equal(audits(),before+2);
});
