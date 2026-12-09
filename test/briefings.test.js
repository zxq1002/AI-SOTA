import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createStore } from '../src/services/store.js';
import { createBriefingStore, normalizeBriefingInput, briefingFingerprint } from '../src/services/briefings.js';

function fixture(t,options={}) {
  const db=openDb(':memory:');t.after(()=>db.close());const store=createStore(db);let time=new Date('2026-10-13T01:00:00Z');let hook;
  const briefings=createBriefingStore(db,{store,publicUrl:'https://example.test',clock:()=>time,beforeCommit:info=>hook?.(info),...options});
  const feed=briefings.createFeed({channel_key:'muse',name:'科技日报',publish_policy:'auto_first'},'admin');
  const token=briefings.createToken({name:'推送',channel_key:'muse',feed_ids:[feed.id],scopes:['briefings:submit','briefings:read-own'],transports:['http']},'admin');
  const identity=briefings.authenticate(token.token,'http');
  const input=(overrides={})=>({feed_id:feed.id,brief_date:'2026-10-13',title:'科技日报',generated_at:'2026-10-13T09:00:00+08:00',markdown:'今日科技进展：公开且完整的资讯内容。',...overrides});
  const submit=payload=>briefings.submit(payload,identity,{transport:'http'});
  const cas=id=>{const b=briefings.get(id);return {pending_revision:b.pending_revision,current_version_id:b.current_version_id,metadata_revision:b.metadata_revision,scan_config_revision:b.scan_config_revision};};
  return {db,store,briefings,feed,token,identity,input,submit,cas,setTime:value=>{time=new Date(value);},setHook:value=>{hook=value;}};
}
const code = value => error => error.code===value;

test('编辑候选不撤销当前版本审核，候选编号仍拦截旧页面和扫描期间竞争',t=>{
  const {briefings,input,submit,cas,setHook}=fixture(t);
  const {briefing_id:id}=submit(input());briefings.reviewVersion(id,cas(id),'reviewer');
  const original=briefings.get(id),stale=cas(id);
  briefings.edit(id,input({title:'尚未采用的标题'}),stale,'editor');
  assert.equal(briefings.get(id).reviewed_at,original.reviewed_at);
  assert.equal(briefings.get(id).current_version.title,original.current_version.title);
  assert.throws(()=>briefings.edit(id,input(),stale),code('revision_conflict'));
  assert.throws(()=>briefings.deleteBriefing(id,stale),code('revision_conflict'));
  briefings.rejectCandidate(id,cas(id));assert.equal(briefings.get(id).reviewed_at,original.reviewed_at);
  const fresh=cas(id);
  setHook(()=>{setHook(undefined);submit(input({markdown:'并发到达的新候选正文'}));});
  assert.throws(()=>briefings.edit(id,input({title:'扫描前的编辑'}),fresh),code('revision_conflict'));
  assert.equal(briefings.get(id).pending.markdown,'并发到达的新候选正文');
});

test('丢弃时候选刚好到期会提交清理并报冲突，不冒充人工拒绝',t=>{
  const {briefings,input,submit,cas,setTime,db}=fixture(t,{draftTtlDays:1});briefings.setAutoPublishPaused(true);
  const {briefing_id:id}=submit(input()),expected=cas(id);setTime('2026-10-14T01:00:00Z');
  assert.throws(()=>briefings.rejectCandidate(id,expected),code('candidate_expired'));
  const row=db.get('SELECT * FROM briefings WHERE id=:id',{id});
  assert.equal(row.pending_raw,null);assert.equal(row.pending_state,'expired');assert.equal(row.intake_closed,0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action='briefing.reject'").n,0);
});

test('公开系列仅含有上架简报的最小字段，停用接收不隐藏既有内容',t=>{
  const {briefings,feed,input,submit,cas}=fixture(t);
  briefings.createFeed({channel_key:'claude',name:'内部未公开系列'});
  const {briefing_id:id}=submit(input());briefings.updateFeed(feed.id,{enabled:false});
  assert.deepEqual(briefings.listPublicFeeds().map(row=>({...row})),[{id:feed.id,name:feed.name,channel_key:'muse',channel_name:'Muse'}]);
  briefings.unpublish(id,cas(id));assert.deepEqual(briefings.listPublicFeeds(),[]);
});

test('二次属性白名单保留脚注、代码高亮与表格对齐，剥离正文注入属性',t=>{
  const {input,submit,briefings}=fixture(t);
  const {briefing_id:id}=submit(input({markdown:'## 今日科技\n\n有依据的消息[^1]。\n\n[^1]: 新闻来源\n\n```js\nconst answer = 42;\n```\n\n| 左 | 右 |\n| :-- | --: |\n| A | B |\n\n<a href="https://news.test" onclick="alert(1)" style="position:fixed" data-secret="test">来源</a>'}));
  const html=briefings.get(id).current_version.html;
  assert.match(html,/id="fn1"/);assert.match(html,/class="hljs/);assert.match(html,/text-align:right/);
  assert.doesNotMatch(html,/onclick|position:fixed|data-secret/);assert.match(html,/nofollow ugc/);
});

test('简报正文继续完整剥离内联 data 图片',t=>{
  const {input,submit,briefings}=fixture(t);
  const png='data:image/png;base64,'+Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).toString('base64');
  const {briefing_id:id}=submit(input({markdown:`## 今日科技\n\n正文内容。\n\n![图](${png})\n`}));
  const html=briefings.get(id).current_version.html;
  assert.ok(!html.includes('data:image'));
  assert.ok(!html.includes('<img'));
  assert.match(html,/正文内容/);
});

test('同归属日按实际生成时间排序，正确处理不同的时区偏移',t=>{
  const {briefings,feed,input,submit}=fixture(t);
  const earlier=submit(input({generated_at:'2026-10-13T12:00:00+08:00'}));
  const other=briefings.createFeed({channel_key:'muse',name:'另一个系列',publish_policy:'auto_first'},'admin');
  const token=briefings.createToken({name:'另一连接',channel_key:'muse',feed_ids:[other.id],scopes:['briefings:submit'],transports:['http']},'admin');
  const later=briefings.submit(input({feed_id:other.id,generated_at:'2026-10-13T05:00:00Z'}),briefings.authenticate(token.token,'http'),{transport:'http'});
  assert.deepEqual(briefings.listPublic({}).items.map(row=>row.id),[later.briefing_id,earlier.briefing_id]);
  assert.equal(briefings.get(earlier.briefing_id).feed_id,feed.id);
});

test('独立迁移与合格机器首稿自动采用，不持久化原稿；重复仅返回原处置',t=>{
  const {db,briefings,input,submit,cas}=fixture(t);
  assert.equal(db.getMeta('schema_version'), '29');
  const result=submit(input({run_id:'first-run'}));assert.equal(result.submission_status,'adopted');assert.equal(result.briefing_status,'published');assert.equal(result.pending_revision,null);assert.equal(result.version_seq,1);
  const row=db.get('SELECT * FROM briefings WHERE id=:id',{id:result.briefing_id});assert.equal(row.pending_raw,null);assert.equal(row.pending_meta,null);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM reports').n,0);assert.equal(db.get('SELECT COUNT(*) AS n FROM drafts').n,0);
  const duplicate=submit(input({run_id:'changed-run',generated_at:'2026-10-13T10:00:00+08:00'}));assert.equal(duplicate.duplicate,true);assert.equal(briefings.get(result.briefing_id).current_version.run_id,'first-run');
  briefings.unpublish(result.briefing_id,cas(result.briefing_id),'admin');const retry=submit(input());assert.equal(retry.briefing_status,'unpublished');assert.equal(retry.public_url,undefined);assert.equal(briefings.listVersions(result.briefing_id).length,1);
});

test('简报内部引用：新稿拒绝原始、未闭合、实体编码与排版拼接标记，正常链接及脚注保留',t=>{
  const {db,store,briefings,input,submit}=fixture(t);
  const marker='\uE200cite\uE202turn5view6\uE202turn5view7\uE201';
  const invalid=[marker,'\uE200cite','\uE200filecite\uE202turn0file0\uE201',
    '&#xE200;cite&#xE202;turn5view6&#xE201;','&#57856;cite&#57858;turn5view6&#57857;',
    '\uE200ci**te**\uE202turn5view6\uE201','\uE200ci<span>te</span>\uE202turn5view6\uE201',
    '`'+marker+'`','```text\n'+marker+'\n```'];
  for(const value of invalid) assert.throws(()=>submit(input({markdown:'公开科技消息。\n\n'+value})),e=>{
    assert.equal(e.code,'unresolved_citation');assert.equal(e.status,400);
    assert.match(e.message,/^markdown.*核实来源/);assert.ok(!e.message.includes('turn5view6'));return true;
  },value);
  store.saveRule({kind:'keyword',name:'替换结果检查',pattern:'TRIGGER',replacement:marker,action:'mask',enabled:true});
  assert.throws(()=>submit(input({markdown:'公开消息 TRIGGER'})),code('unresolved_citation'));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefings').n,0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefing_versions').n,0);
  const markdown='有依据的消息[^1]。技术编号 `turn5view6` 与其他私用字符 \uE000 保留。\n\n[^1]: [真实来源](https://news.test/article)\n';
  const res=submit(input({markdown,sources:[{title:'真实来源',url:'https://news.test/article'}]}));
  const v=briefings.get(res.briefing_id).current_version;
  assert.equal(v.content,markdown);assert.match(v.html,/id="fn1"/);assert.match(v.html,/href="https:\/\/news.test\/article"/);
});

test('内部引用校验独立于条目格式，拒绝脏修订和元数据且不改变当前版本或候选',t=>{
  const {db,briefings,feed,input,submit,cas}=fixture(t);
  briefings.updateChannel(feed.channel_key,{item_format:'none'});
  const {briefing_id:id}=submit(input());
  const before={...db.get('SELECT * FROM briefings WHERE id=:id',{id})};
  const marker='\uE200cite\uE202turn5view6\uE201';
  for(const fields of [{markdown:'带标记的修订。'+marker},{title:'标题'+marker},{summary:'摘要'+marker},
    {tags:['标签'+marker]},{model:'模型'+marker},{sources:[{title:'来源'+marker,url:'https://news.test'}]},
    {sources:[{title:'来源',url:'https://news.test/'+marker}]}]) {
    // model 不参与输入指纹；改变正文以验证新修订，而非恢复已有输入的回执。
    const revision=input({markdown:'本次新修订。',...fields});
    assert.throws(()=>submit(revision),code('unresolved_citation'));
    assert.throws(()=>briefings.edit(id,revision,cas(id)),code('unresolved_citation'));
  }
  assert.deepEqual({...db.get('SELECT * FROM briefings WHERE id=:id',{id})},before);
  assert.equal(briefings.listVersions(id).length,1);
});

test('存量脏稿仍可恢复原回执，不能借恢复历史版本再采用；管理员可提交修正文稿',t=>{
  const {db,briefings,input,submit,cas}=fixture(t);
  const first=submit(input()),id=first.briefing_id;
  const legacy=input({markdown:'升级前已提交的旧正文。\uE200cite\uE202turn5view6\uE201'});
  const row=db.get('SELECT * FROM briefings WHERE id=:id',{id});
  const entry=Object.values(JSON.parse(row.fingerprints))[0];
  const fp=briefingFingerprint(normalizeBriefingInput(legacy));
  db.run('UPDATE briefings SET fingerprints=:fps WHERE id=:id',{id,fps:JSON.stringify({[fp]:entry})});
  db.run('UPDATE briefing_versions SET content=:content,html=:html WHERE id=:id',{
    id:row.current_version_id,content:legacy.markdown,html:'<p>'+legacy.markdown+'</p>',
  });
  const replay=submit(legacy);assert.equal(replay.duplicate,true);assert.equal(replay.version_seq,1);
  assert.equal(briefings.get(id).current_version.content,legacy.markdown,'不自动删改存量正文');
  assert.throws(()=>submit({...legacy,markdown:legacy.markdown+' 新修订'}),code('unresolved_citation'));
  assert.throws(()=>briefings.restoreVersion(id,row.current_version_id,cas(id)),code('unresolved_citation'));
  briefings.edit(id,input({markdown:'已核对来源的修正正文。[来源](https://news.test/article)'}),cas(id));
  briefings.adoptCandidate(id,{...cas(id),publish:true},'admin');
  assert.equal(briefings.listVersions(id).length,2);
  assert.ok(!briefings.get(id).current_version.content.includes('\uE200'));
});

test('存量待审稿保留预览与编辑入口，含内部引用时不能直接采用',t=>{
  const {db,briefings,input,submit,cas}=fixture(t);briefings.setAutoPublishPaused(true);
  const {briefing_id:id}=submit(input());
  db.run('UPDATE briefings SET pending_raw=:raw WHERE id=:id',{id,raw:'旧待审稿。\uE200cite\uE202turn5view6\uE201'});
  assert.ok(briefings.previewCandidate(id).preview.markdown.includes('\uE200'));
  assert.throws(()=>briefings.adoptCandidate(id,{...cas(id),publish:true}),code('unresolved_citation'));
  assert.equal(briefings.listVersions(id).length,0);
  briefings.edit(id,input({markdown:'核实来源后修正的待审稿。[来源](https://news.test/article)'}),cas(id));
  briefings.adoptCandidate(id,{...cas(id),publish:true});
  assert.equal(briefings.get(id).status,'published');
});

test('所有原始元数据先扫描，mask可自动采用，block必须明确人工处置',t=>{
  const {store,briefings,input,submit}=fixture(t);
  store.saveRule({kind:'keyword',name:'密词',pattern:'SECRET',replacement:'已脱敏',action:'mask',enabled:true},'admin');
  const masked=submit(input({title:'SECRET 标题',summary:'SECRET 摘要',tags:['SECRET'],sources:[{title:'SECRET 来源',url:'https://news.test/SECRET'}],model:'SECRET',run_id:'SECRET'}));
  assert.equal(masked.submission_status,'adopted');const version=briefings.get(masked.briefing_id).current_version;assert.equal(version.title,'已脱敏 标题');assert.equal(version.sources[0].url,'https://news.test/已脱敏');assert.equal(version.run_id,'已脱敏');
  store.saveRule({kind:'keyword',name:'人工',pattern:'CONFIDENTIAL',replacement:'已脱敏',action:'block',enabled:true},'admin');
  const pending=submit(input({brief_date:'2026-10-14',title:'CONFIDENTIAL'}));assert.equal(pending.submission_status,'pending_review');assert.equal(pending.review_reason,'sensitive_decision');
  const preview=briefings.previewCandidate(pending.briefing_id);assert.equal(preview.scan.hits[0].field,'title');assert.throws(()=>briefings.adoptCandidate(pending.briefing_id,{...preview,publish:true},'admin'),code('scan_incomplete'));
  const decisions=Object.fromEntries(preview.scan.hits.map(h=>[h.fp,'mask']));const adopted=briefings.adoptCandidate(pending.briefing_id,{...preview,decisions,publish:true},'admin');assert.equal(adopted.briefing.status,'published');assert.equal(adopted.version.adoption_method,'manual');assert.ok(adopted.version.reviewed_at);
});

test('检查截断、脱敏后超限、无效URL均保持待审',t=>{
  const {store,input,submit,briefings}=fixture(t);
  store.saveRule({kind:'keyword',name:'many',pattern:'abc',replacement:'x',action:'mask',enabled:true},'admin');
  const truncated=submit(input({markdown:'abc '.repeat(5002)}));assert.equal(truncated.submission_status,'pending_review');assert.equal(truncated.review_reason,'scan_incomplete');
  const p=briefings.previewCandidate(truncated.briefing_id);assert.throws(()=>briefings.adoptCandidate(truncated.briefing_id,{...p},'admin'),code('scan_incomplete'));
  store.saveRule({kind:'keyword',name:'expand',pattern:'EXPAND',replacement:'字'.repeat(201),action:'mask',enabled:true},'admin');
  assert.equal(submit(input({brief_date:'2026-10-14',title:'EXPAND '.repeat(4)})).submission_status,'pending_review');
  store.saveRule({kind:'keyword',name:'url',pattern:'https://news.test',replacement:'bad-url',action:'mask',enabled:true},'admin');
  assert.equal(submit(input({brief_date:'2026-10-12',sources:[{title:'来源',url:'https://news.test'}]})).submission_status,'pending_review');
});

test('严格字段、日期、类型、来源校验和确定性指纹',t=>{
  const {input,submit,db}=fixture(t);
  for(const changes of [{published:true},{title:'  '},{title:'字'.repeat(201)},{markdown:' \n'},{summary:null},{tags:null},{tags:['a,b']},{sources:[{title:'来源',url:'https://user:pw@news.test'}]},{sources:[{title:'来源',url:'https://news.test',extra:true}]},{generated_at:'2026-02-30T00:00:00Z'},{generated_at:'2026-10-13T25:00:00Z'},{brief_date:'2026-02-30'},{brief_date:'2026-10-01'}]) assert.throws(()=>submit(input(changes)));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefings').n,0);
  const a=normalizeBriefingInput(input()),b=normalizeBriefingInput({...input(),summary:' ',sources:[],tags:[],markdown:input().markdown.replace(/\n/g,'\r\n'),model:'other'});assert.equal(briefingFingerprint(a),briefingFingerprint(b));
  assert.throws(()=>submit(input({markdown:'<!-- nothing visible -->'})));
});

test('新增系列默认待审，暂停与策略切换不追溯发布；在途配置变化转待审',t=>{
  const {briefings,feed,input,submit,setHook,store}=fixture(t);
  assert.equal(briefings.createFeed({channel_key:'claude',name:'新系列'}).publish_policy,'manual_review');
  briefings.setAutoPublishPaused(true,'admin');const first=submit(input());assert.equal(first.submission_status,'pending_review');assert.equal(first.review_reason,'global_paused');
  briefings.setAutoPublishPaused(false,'admin');assert.equal(submit(input()).submission_status,'pending_review');assert.equal(briefings.get(first.briefing_id).status,'draft');
  setHook(()=>{briefings.updateFeed(feed.id,{publish_policy:'manual_review'},'admin');});const second=submit(input({brief_date:'2026-10-14'}));assert.equal(second.review_reason,'configuration_changed');
  setHook(()=>{store.addWhitelist('公开','测试','admin');});const third=submit(input({brief_date:'2026-10-12'}));assert.equal(third.review_reason,'configuration_changed');
});

test('最终事务重验凭据、scope、feed；撤销不能降级成接收',t=>{
  for(const mutation of ['revoke','feed','scope']) {
    const {briefings,token,feed,input,submit,setHook,db}=fixture(t);
    setHook(()=>{if(mutation==='revoke')briefings.revokeToken(token.id,'admin');else if(mutation==='feed')briefings.updateFeed(feed.id,{enabled:false},'admin');else db.run('UPDATE briefing_tokens SET scopes=:s WHERE id=:id',{s:JSON.stringify(['briefings:read-own']),id:token.id});});
    assert.throws(()=>submit(input()),err=>[401,403].includes(err.status));assert.equal(db.get('SELECT COUNT(*) AS n FROM briefings').n,0);
  }
});

test('每槽日额度三次含首稿，重复和拒绝不计，旧输入不冒充新候选',t=>{
  const {briefings,input,submit,db}=fixture(t);const first=submit(input());const second=submit(input({markdown:'第二份有效正文'}));const third=submit(input({markdown:'第三份有效正文'}));
  assert.equal(first.submission_status,'adopted');assert.equal(second.submission_status,'pending_review');assert.equal(third.pending_revision,2);
  const old=submit(input({markdown:'第二份有效正文'}));assert.equal(old.submission_status,'superseded');assert.equal(old.pending_revision,null);assert.equal(old.public_url,undefined);
  assert.throws(()=>submit(input({markdown:'第四份有效正文'})),code('daily_quota'));
  assert.equal(JSON.parse(db.get('SELECT receive_counts FROM briefings WHERE id=:id',{id:first.briefing_id}).receive_counts)['2026-10-13'],3);
  assert.equal(briefings.listVersions(first.briefing_id).length,1);
});

test('候选CAS与到期，扫描期间到期仍提交清理；重复不续TTL',t=>{
  const {briefings,input,submit,cas,setTime,setHook,db}=fixture(t,{draftTtlDays:1});briefings.setAutoPublishPaused(true);
  const first=submit(input());const initial=briefings.get(first.briefing_id).expires_at;assert.equal(submit(input()).duplicate,true);assert.equal(briefings.get(first.briefing_id).expires_at,initial);
  const stale=cas(first.briefing_id);submit(input({markdown:'新候选完整正文'}));assert.throws(()=>briefings.adoptCandidate(first.briefing_id,stale),code('revision_conflict'));
  const fresh=cas(first.briefing_id);setHook(()=>setTime('2026-10-14T01:00:00Z'));assert.throws(()=>briefings.adoptCandidate(first.briefing_id,fresh),code('candidate_expired'));
  assert.equal(db.get('SELECT pending_raw FROM briefings WHERE id=:id',{id:first.briefing_id}).pending_raw,null);assert.equal(submit(input({markdown:'新候选完整正文'})).submission_status,'expired');
});

test('初稿拒绝关闭接收、明确释放待审；修订拒绝保持公开并继续接收',t=>{
  const {briefings,input,submit,cas}=fixture(t);briefings.setAutoPublishPaused(true);const first=submit(input());briefings.rejectCandidate(first.briefing_id,cas(first.briefing_id));assert.equal(submit(input()).submission_status,'rejected');assert.throws(()=>submit(input({markdown:'另一份正文'})),code('intake_closed'));
  const previous=cas(first.briefing_id);briefings.releaseSlot(first.briefing_id,previous);assert.throws(()=>briefings.adoptCandidate(first.briefing_id,previous),code('revision_conflict'));
  briefings.setAutoPublishPaused(false);const next=submit(input({markdown:'重新接收正文'}));assert.equal(next.submission_status,'pending_review');assert.equal(next.review_reason,'existing_slot_revision');
  const p=briefings.previewCandidate(first.briefing_id);briefings.adoptCandidate(first.briefing_id,{...p,publish:true});const rev=submit(input({markdown:'待审修订正文'}));briefings.rejectCandidate(rev.briefing_id,cas(rev.briefing_id));assert.equal(briefings.get(rev.briefing_id).status,'published');
});

test('下架保护、采用修订保持下架、审核标记与恢复新版本',t=>{
  const {briefings,input,submit,cas}=fixture(t);const first=submit(input());let row=briefings.get(first.briefing_id);assert.equal(row.reviewed_at,null);
  briefings.unpublish(row.id,cas(row.id));briefings.publish(row.id,cas(row.id));assert.equal(briefings.get(row.id).reviewed_at,null);
  briefings.reviewVersion(row.id,cas(row.id),'reviewer');assert.equal(briefings.get(row.id).reviewed_by,'reviewer');
  briefings.unpublish(row.id,cas(row.id));submit(input({markdown:'修订后完整正文'}));const p=briefings.previewCandidate(row.id);briefings.adoptCandidate(row.id,p,'editor');row=briefings.get(row.id);assert.equal(row.status,'unpublished');assert.equal(row.current_version.adoption_method,'manual');
  const original=briefings.listVersions(row.id).at(-1);briefings.restoreVersion(row.id,original.id,cas(row.id),'restorer');row=briefings.get(row.id);assert.equal(row.status,'unpublished');assert.equal(row.current_version.seq,3);assert.equal(row.current_version.reviewed_by,'restorer');
});

test('日期更正保留稳定身份与退役槽；目标历史槽不覆盖，删除释放计数不归零',t=>{
  const {briefings,input,submit,cas,db}=fixture(t);const first=submit(input());const original=briefings.get(first.briefing_id);briefings.correctDate(original.id,'2026-10-14',cas(original.id),'admin');const moved=briefings.get(original.id);assert.equal(moved.slug,original.slug);assert.equal(moved.current_version_id,original.current_version_id);
  const old=submit(input());assert.equal(old.briefing_status,'retired');assert.equal(old.reason,'date_corrected');assert.equal(old.public_url,undefined);
  assert.throws(()=>briefings.correctDate(original.id,'2026-10-13',cas(original.id)),code('date_slot_exists'));
  const stale=cas(original.id);briefings.deleteBriefing(original.id,stale);assert.equal(briefings.listVersions(original.id).length,0);assert.equal(submit(input({brief_date:'2026-10-14'})).briefing_status,'deleted');
  briefings.releaseSlot(original.id,cas(original.id));assert.equal(submit(input({brief_date:'2026-10-14'})).submission_status,'pending_review');assert.ok(briefings.get(original.id).pending_revision>stale.pending_revision);
  assert.equal(JSON.parse(db.get('SELECT receive_counts FROM briefings WHERE id=:id',{id:original.id}).receive_counts)['2026-10-13'],2);
});

test('固定凭据用途、feed、scope与摘要隔离；停用feed仍可read-own',t=>{
  const {briefings,input,submit,identity,feed,token,db}=fixture(t);const first=submit(input());assert.throws(()=>briefings.authenticate(token.token,'mcp'),code('invalid_transport'));assert.throws(()=>briefings.authenticate('rs_example','http'),code('invalid_token'));
  const other=briefings.createFeed({channel_key:'muse',name:'另一系列'});assert.throws(()=>submit(input({feed_id:other.id})),code('forbidden_feed'));
  briefings.updateFeed(feed.id,{enabled:false});assert.equal(briefings.getOwnStatus(feed.id,'2026-10-13',identity,{transport:'http'}).briefing_status,'published');assert.throws(()=>submit(input()),code('feed_disabled'));
  assert.equal(db.get('SELECT token_hash FROM briefing_tokens WHERE id=:id',{id:token.id}).token_hash.includes(token.token),false);
  assert.equal(briefings.listPublic({q:'公开'}).total,1);assert.equal(briefings.getPublic(briefings.get(first.briefing_id).slug).pending,null);
});

test('跨午夜交错提交按各自捕获接收日计数；同内容竞争只采用一次',t=>{
  const {briefings,input,submit,db,setTime,setHook}=fixture(t);setTime('2026-10-13T15:59:00Z');let newer;
  setHook(()=>{setHook(undefined);setTime('2026-10-13T16:01:00Z');newer=submit(input({markdown:'午夜后另一个提交的完整正文'}));});
  const older=submit(input());assert.equal(newer.submission_status,'adopted');assert.equal(older.submission_status,'pending_review');
  const counters=JSON.parse(db.get('SELECT receive_counts FROM briefings WHERE id=:id',{id:older.briefing_id}).receive_counts);assert.deepEqual(counters,{'2026-10-14':1,'2026-10-13':1});
  let rival;setHook(()=>{setHook(undefined);rival=submit(input({brief_date:'2026-10-14',markdown:'同内容竞争的完整正文'}));});const last=submit(input({brief_date:'2026-10-14',markdown:'同内容竞争的完整正文'}));assert.equal(rival.submission_status,'adopted');assert.equal(last.duplicate,true);assert.equal(briefings.listVersions(last.briefing_id).length,1);
});

test('自动采用存储失败完整回滚后重新准入并保存待审，不能留下半版本',t=>{
  const {db,input,submit,briefings}=fixture(t);const run=db.run;let failed=false;
  db.run=(sql,params)=>{if(!failed&&sql.startsWith('INSERT INTO briefing_versions')){failed=true;throw new Error('injected storage failure');}return run(sql,params);};
  const result=submit(input());assert.equal(result.submission_status,'pending_review');assert.equal(result.review_reason,'storage_retry');assert.equal(briefings.listVersions(result.briefing_id).length,0);assert.equal(db.get('SELECT COUNT(*) AS n FROM briefings').n,1);assert.equal(JSON.parse(db.get('SELECT receive_counts FROM briefings WHERE id=:id',{id:result.briefing_id}).receive_counts)['2026-10-13'],1);
});

test('原始重叠block不可被mask优先级隐藏；warn只作提示，人工keep绑定具体字段',t=>{
  const {store,briefings,input,submit}=fixture(t);
  store.saveRule({kind:'keyword',name:'mask',pattern:'OVERLAP',replacement:'已脱敏',action:'mask',enabled:true});store.saveRule({kind:'keyword',name:'block',pattern:'OVERLAP',replacement:'已脱敏',action:'block',enabled:true});
  const blocked=submit(input({title:'OVERLAP'}));assert.equal(blocked.submission_status,'pending_review');assert.equal(blocked.review_reason,'sensitive_decision');const p=briefings.previewCandidate(blocked.briefing_id);assert.ok(p.scan.hits.some(h=>h.action==='block'));
  const decisions=Object.fromEntries(p.scan.hits.map(h=>[h.fp,'mask']));briefings.adoptCandidate(blocked.briefing_id,{...p,decisions,publish:true});
  store.saveRule({kind:'keyword',name:'warn',pattern:'CAUTION',action:'warn',enabled:true});assert.equal(submit(input({brief_date:'2026-10-14',markdown:'CAUTION 公开完整正文'})).submission_status,'adopted');
  store.saveRule({kind:'keyword',name:'keep',pattern:'KEEP',action:'block',enabled:true});const other=submit(input({brief_date:'2026-10-12',title:'KEEP',markdown:'KEEP 仍需检查正文'}));const preview=briefings.previewCandidate(other.briefing_id);
  const one=preview.scan.hits.find(h=>h.field==='title');assert.throws(()=>briefings.adoptCandidate(other.briefing_id,{...preview,decisions:{[one.fp]:'keep'}}),code('scan_incomplete'));
  const all=Object.fromEntries(preview.scan.hits.map(h=>[h.fp,'keep']));assert.equal(briefings.adoptCandidate(other.briefing_id,{...preview,decisions:all,publish:true}).briefing.title,'KEEP');
});

test('损坏的已启用扫描规则保守待审，人工采用不忽略配置错误',t=>{
  const {db,input,submit,briefings}=fixture(t);db.run("INSERT INTO rules(kind,name,pattern,action,enabled,created_at,updated_at) VALUES('regex','损坏','[','mask',1,:t,:t)",{t:'2026-10-13T00:00:00Z'});
  const result=submit(input());assert.equal(result.submission_status,'pending_review');assert.equal(result.review_reason,'scan_error');const p=briefings.previewCandidate(result.briefing_id);assert.throws(()=>briefings.adoptCandidate(result.briefing_id,p),code('scan_incomplete'));
});

test('日期更正迁移当前候选的元数据和回执编号；历史恢复接受新的逐字段决定',t=>{
  const {briefings,input,submit,cas,store}=fixture(t);const first=submit(input());submit(input({markdown:'待审修订正文'}));briefings.correctDate(first.briefing_id,'2026-10-14',cas(first.briefing_id));const candidate=briefings.previewCandidate(first.briefing_id);assert.equal(candidate.preview.brief_date,'2026-10-14');assert.equal(submit(input({brief_date:'2026-10-14',markdown:'待审修订正文'})).pending_revision,candidate.pending_revision);
  briefings.adoptCandidate(first.briefing_id,candidate);const original=briefings.listVersions(first.briefing_id).at(-1);store.saveRule({kind:'keyword',name:'新增审核词',pattern:'资讯',action:'block',enabled:true});const history=briefings.previewVersion(first.briefing_id,original.id);assert.throws(()=>briefings.restoreVersion(first.briefing_id,original.id,history),code('scan_incomplete'));const decisions=Object.fromEntries(history.scan.hits.map(h=>[h.fp,'mask']));const restored=briefings.restoreVersion(first.briefing_id,original.id,{...history,decisions},'restorer');assert.equal(restored.current_version.seq,3);assert.equal(restored.current_version.reviewed_by,'restorer');assert.equal(restored.status,'published');
});

test('OAuth access最终校验数据库链、scope与精确resource，HTTP拒绝OAuth',async t=>{
  const {db,briefings,feed,input,cas}=fixture(t);const {createHash}=await import('node:crypto');const secret='bsa_'+ 'q'.repeat(43),tokenHash=createHash('sha256').update(secret).digest('hex'),stamp=Date.parse('2026-10-13T01:00:00Z');
  db.run("INSERT INTO briefing_oauth_clients(client_id,client_name,redirect_uris,created_at,first_authorized_at) VALUES('client','ChatGPT','[]',:t,:t)",{t:stamp});
  db.run("INSERT INTO briefing_oauth_grants(grant_id,client_id,channel_key,feed_ids,scope,resource,authorized_at,idle_expires_at,absolute_expires_at) VALUES('grant','client','muse',:feeds,'briefings:submit briefings:read-own','https://example.test/mcp/briefings',:t,:expiry,:expiry)",{feeds:JSON.stringify([feed.id]),t:stamp,expiry:stamp+86400000});
  db.run("INSERT INTO briefing_oauth_tokens(token_hash,grant_id,kind,created_at,expires_at) VALUES(:h,'grant','access',:t,:expiry)",{h:tokenHash,t:stamp,expiry:stamp+3600000});
  assert.throws(()=>briefings.authenticate(secret,'http'),code('invalid_target'));const identity=briefings.authenticate(secret,'mcp');assert.equal(identity.connectionId,'oauth:grant');const received=briefings.submit(input(),identity,{transport:'mcp'});assert.equal(received.submission_status,'adopted');
  db.run("UPDATE briefing_oauth_grants SET revoked_at=:t WHERE grant_id='grant'",{t:stamp});assert.throws(()=>briefings.submit(input({markdown:'另一篇完整正文'}),identity,{transport:'mcp'}),code('invalid_token'));
  assert.throws(()=>db.run("UPDATE briefing_oauth_clients SET first_authorized_at=NULL WHERE client_id='client'"));
  briefings.unpublish(received.briefing_id,cas(received.briefing_id));
});

test('安全渲染拒绝纯远程图片／注释空稿，公开内容移除所有加载图片并加外链rel',t=>{
  const {input,submit,briefings,db}=fixture(t);
  for(const markdown of ['![远程图片](https://img.test/tracker.png)','<img src="https://img.test/tracker.png" srcset="https://img.test/other.png 2x">','<picture><source srcset="https://img.test/tracker.png"><img src="https://img.test/fallback.png"></picture>','<!-- an invisible comment -->'])assert.throws(()=>submit(input({markdown})),code('invalid_input'));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM briefings').n,0);
  const result=submit(input({markdown:'公开完整正文 [外部来源](https://news.test/article)\n\n![remote](https://img.test/tracker.png)\n\n<img src="https://img.test/tracker.png">\n\n<picture><source srcset="https://img.test/tracker.png"><img src="https://img.test/fallback.png"></picture>',sources:[{title:'来源',url:'https://news.test/article'}],run_id:'internal-run'}));
  const publicVersion=briefings.getPublic(briefings.get(result.briefing_id).slug).current_version;
  assert.doesNotMatch(publicVersion.html,/<(?:img|picture|source)\b|\b(?:src|srcset)\s*=/i);assert.match(publicVersion.html,/rel="noopener noreferrer nofollow ugc"/);assert.equal(publicVersion.run_id,undefined);
});

test('旧已采用输入回执关联自己的版本，修订待审／采用后均不冒用新版本公开链接',t=>{
  const {briefings,input,submit,cas,identity}=fixture(t);const first=submit(input());const revised=submit(input({markdown:'修订后完整公开正文'}));assert.equal(revised.public_url,undefined);
  const status=briefings.getOwnStatus(input().feed_id,input().brief_date,identity,{transport:'http'});assert.equal(status.version_seq,1);assert.equal(status.pending_status,'pending');assert.equal(status.submission_status,undefined);
  briefings.adoptCandidate(first.briefing_id,{...cas(first.briefing_id),publish:true});const old=submit(input());assert.equal(old.submission_status,'adopted');assert.equal(old.version_seq,1);assert.equal(old.public_url,undefined);assert.equal(briefings.get(first.briefing_id).current_version.seq,2);assert.ok(submit(input({markdown:'修订后完整公开正文'})).public_url);

});

test('扫描期间固定令牌到期或OAuth授权／client撤回，最终事务拒绝且不留槽',async t=>{
  const {createHash}=await import('node:crypto');
  {
    const {db,input,submit,token,setHook,setTime}=fixture(t);db.run('UPDATE briefing_tokens SET expires_at=:exp WHERE id=:id',{exp:'2026-10-13T01:01:00Z',id:token.id});setHook(()=>setTime('2026-10-13T01:01:00Z'));assert.throws(()=>submit(input()),code('invalid_token'));assert.equal(db.get('SELECT COUNT(*) AS n FROM briefings').n,0);
  }
  for(const mutation of ['grant','client','expiry']) {
    const {db,briefings,feed,input,setHook,setTime}=fixture(t);const secret='bsa_'+mutation,tokenHash=createHash('sha256').update(secret).digest('hex'),stamp=Date.parse('2026-10-13T01:00:00Z');
    db.run("INSERT INTO briefing_oauth_clients(client_id,client_name,redirect_uris,created_at) VALUES('c','ChatGPT','[]',:t)",{t:stamp});
    db.run("INSERT INTO briefing_oauth_grants(grant_id,client_id,channel_key,feed_ids,scope,resource,authorized_at,idle_expires_at,absolute_expires_at) VALUES('g','c','muse',:feeds,'briefings:submit','https://example.test/mcp/briefings',:t,:exp,:exp)",{feeds:JSON.stringify([feed.id]),t:stamp,exp:stamp+60000});
    db.run("INSERT INTO briefing_oauth_tokens(token_hash,grant_id,kind,created_at,expires_at) VALUES(:h,'g','access',:t,:exp)",{h:tokenHash,t:stamp,exp:stamp+3600000});const identity=briefings.authenticate(secret,'mcp');
    setHook(()=>{if(mutation==='grant')db.run("UPDATE briefing_oauth_grants SET revoked_at=:t WHERE grant_id='g'",{t:stamp});else if(mutation==='client')db.run("UPDATE briefing_oauth_clients SET disabled_at=:t WHERE client_id='c'",{t:stamp});else setTime('2026-10-13T01:01:00Z');});
    assert.throws(()=>briefings.submit(input(),identity,{transport:'mcp'}),code('invalid_token'));assert.equal(db.get('SELECT COUNT(*) AS n FROM briefings').n,0);
  }
});

test('人工采用扫描期间白名单变化产生CAS冲突，候选和额度保持可重新审核状态',t=>{
  const {briefings,input,submit,cas,store,setHook,db}=fixture(t);briefings.setAutoPublishPaused(true);const result=submit(input()),expected=cas(result.briefing_id);
  setHook(()=>store.addWhitelist('safe-word','配置变化测试','admin'));assert.throws(()=>briefings.adoptCandidate(result.briefing_id,expected),code('scan_config_changed'));
  const row=briefings.get(result.briefing_id);assert.equal(row.pending_state,'pending');assert.equal(row.pending_revision,expected.pending_revision);assert.equal(row.current_version_id,null);assert.equal(JSON.parse(db.get('SELECT receive_counts FROM briefings WHERE id=:id',{id:row.id}).receive_counts)['2026-10-13'],1);
  setHook(undefined);briefings.adoptCandidate(row.id,{...cas(row.id),publish:true},'admin');assert.equal(briefings.get(row.id).current_version.seq,1);
});

test('删除释放保留耗尽额度及单调CAS；恢复失效操作停用固定凭据并暂停自动上架',t=>{
  const {briefings,input,submit,cas,feed,token,db}=fixture(t);const result=submit(input());submit(input({markdown:'第二次完整正文'}));submit(input({markdown:'第三次完整正文'}));const stale=cas(result.briefing_id);
  briefings.deleteBriefing(result.briefing_id,stale);briefings.releaseSlot(result.briefing_id,cas(result.briefing_id));assert.throws(()=>briefings.adoptCandidate(result.briefing_id,stale),code('revision_conflict'));assert.throws(()=>submit(input({markdown:'释放后第四次完整正文'})),code('daily_quota'));
  const counters=db.get('SELECT receive_counts FROM briefings WHERE id=:id',{id:result.briefing_id}).receive_counts;const recovered=briefings.invalidateAfterRestore('admin');assert.equal(recovered.fixed_tokens,1);assert.equal(briefings.getAutoPublishState().paused,true);assert.throws(()=>briefings.authenticate(token.token,'http'),code('invalid_token'));assert.equal(db.get('SELECT receive_counts FROM briefings WHERE id=:id',{id:result.briefing_id}).receive_counts,counters);
  const fresh=briefings.createToken({name:'恢复后新连接',channel_key:'muse',feed_ids:[feed.id],scopes:['briefings:submit'],transports:['http']});const identity=briefings.authenticate(fresh.token,'http');const next=briefings.submit(input({brief_date:'2026-10-14'}),identity,{transport:'http'});assert.equal(next.submission_status,'pending_review');assert.equal(next.review_reason,'global_paused');
});
