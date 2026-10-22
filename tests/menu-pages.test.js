const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const M=require('../public/rich-menu-model');
test('all presets tile within LINE bounds; custom 20 regions, size limits and references validate',()=>{
 for(const preset of M.layouts.filter(l=>l.id!=='custom'))for(const [w,h] of [[800,270],[1200,810],[2500,1686],[2500,1724]]){const p=M.page('pa');p.width=w;p.height=h;M.applyLayout(p,preset.id);const config=M.validate({defaultPage:'pa',pages:[p]});assert.equal(config.pages[0].items.reduce((s,a)=>s+a.bounds.width*a.bounds.height,0),w*h);}
 const p=M.page('pa');M.applyLayout(p,'grid-5-4');p.layout='custom';assert.equal(M.validate({defaultPage:'pa',pages:[p]}).pages[0].items.length,20);
 p.items.push({...p.items[0]});assert.throws(()=>M.validate({defaultPage:'pa',pages:[p]}),/20/);p.items.pop();p.items[0].bounds.x=-1;assert.throws(()=>M.validate({defaultPage:'pa',pages:[p]}),/นอกภาพ/);
 assert.throws(()=>M.size(799,270));assert.throws(()=>M.size(2500,1725));assert.throws(()=>M.size(1200,249));
 const q=M.page('pb');q.items[0].action='switch';q.items[0].target='pmissing';assert.throws(()=>M.validate({defaultPage:'pb',pages:[q]}),/ปลายทาง/);q.items[0].action='uri';q.items[0].detail='javascript:alert(1)';assert.throws(()=>M.validate({defaultPage:'pb',pages:[q]}),/ลิงก์/);
});
test('multi-page publishes images and aliases before activation, failures preserve old default; saved replies work',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'menu-pages-'));fs.mkdirSync(path.join(dir,'data'));fs.mkdirSync(path.join(dir,'public'));
 for(const f of ['db.js','notifications.js','message_templates.js','line_menu.js','line_menu_pages.js'])fs.copyFileSync(path.resolve(__dirname,'..',f),path.join(dir,f));fs.copyFileSync(path.resolve(__dirname,'../public/rich-menu-model.js'),path.join(dir,'public/rich-menu-model.js'));fs.symlinkSync(path.resolve(__dirname,'../node_modules'),path.join(dir,'node_modules'),'dir');
 const {db,setSetting}=require(path.join(dir,'db.js')),pages=require(path.join(dir,'line_menu_pages.js'));
 try{
 const old={bar:'เมนู',items:[0,1,2,3].map(i=>({name:'เดิม '+i,detail:'คำตอบ '+i,action:i===3?'user_id':'reply'}))};setSetting('line_menu_draft',JSON.stringify(old));assert.equal(pages.draft().pages[0].items[3].action,'user_id');
 const a=M.page('pa','บริการ'),b=M.page('pb','บัญชี');a.items[0]={...a.items[0],action:'switch',target:'pb'};b.items[0]={...b.items[0],action:'switch',target:'pa'};b.items[3].action='user_id';const config={defaultPage:'pa',pages:[a,b]},image=require('./menu-image')();
 let active,version;const calls=[];
 const options={token:'test',loadImage:()=>image,saveSnapshot:(v,c)=>{version=v;setSetting('line_menu_pages_version_'+v,JSON.stringify(c));calls.push('snapshot');},saveActive:a=>active=a,fetcher:async(url,opts)=>{calls.push({url,body:opts.body});return new Response(JSON.stringify(url.endsWith('/richmenu')?{richMenuId:'richmenu-'+calls.length}:{}));}};
 await pages.publish(config,options);assert.ok(active);assert.equal(calls.filter(c=>c.url?.endsWith('/content')).length,2);assert.equal(calls.filter(c=>c.url?.endsWith('/alias')).length,2);assert.equal(calls.at(-2),'snapshot');assert.match(calls.at(-1).url,/user\/all\/richmenu/);
 const first=JSON.parse(calls[0].body);assert.equal(first.areas[0].action.type,'richmenuswitch');const aliases=calls.filter(c=>c.url?.endsWith('/alias')).map(c=>JSON.parse(c.body));assert.ok(aliases.some(a=>a.richMenuAliasId===first.areas[0].action.richMenuAliasId));
 assert.deepEqual(pages.replyForEvent({type:'postback',postback:{data:`rtpages:${version}:pb:3`}}),{action:'user_id'});assert.equal(pages.replyForEvent({type:'postback',postback:{data:`rtpages:${version}:pb:2`}}),'รายละเอียดเมนู 3');
 for(const failure of ['/content','/alias']){const requests=[];let saved=false;await assert.rejects(pages.publish(config,{...options,saveActive:()=>saved=true,fetcher:async(url)=>{requests.push(url);return new Response(JSON.stringify({richMenuId:'richmenu-failed'}),{status:url.endsWith(failure)?400:200});}}),/ยังไม่ได้สั่งเปลี่ยน/);assert.equal(saved,false);assert.ok(!requests.some(u=>u.includes('/user/all/')));}
 let attempt;await assert.rejects(pages.publish(config,{...options,saveAttempt:a=>attempt=structuredClone(a),fetcher:async url=>{if(url.includes('/user/all/'))throw Error('timeout');return new Response(JSON.stringify({richMenuId:'richmenu-timeout'}));}}),/ไม่แน่ชัด/);assert.equal(attempt.status,'activation_unknown');
 }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
