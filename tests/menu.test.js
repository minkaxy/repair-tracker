const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto');
test('rich menu validation, publishing order, API failures and signed postbacks',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'menu-test-'));fs.mkdirSync(path.join(dir,'data'));
 for(const name of ['db.js','line_menu.js','notifications.js','message_templates.js','line_webhook.js','display_settings.js'])fs.copyFileSync(path.resolve(__dirname,'..',name),path.join(dir,name));
 fs.symlinkSync(path.resolve(__dirname,'../node_modules'),path.join(dir,'node_modules'),'dir');
 const {db,setSetting}=require(path.join(dir,'db.js'));
 try{
 const menu=require(path.join(dir,'line_menu.js')),columns=require(path.join(dir,'display_settings.js'));
 assert.deepEqual(columns.validate('queue',['social','fake','ticket','social']),['ticket','social']);assert.throws(()=>columns.validate('reports',[]));
 const body={bar:'เมนู'};for(let i=0;i<4;i++)Object.assign(body,{['name'+i]:'หัวข้อ '+i,['detail'+i]:'รายละเอียด {repair_url}'});
 const cfg=menu.validate(body);assert.throws(()=>menu.validate({...body,name0:''}));assert.throws(()=>menu.validate({...body,bar:'x'.repeat(15)}));
 const image=require('./menu-image')();assert.equal(menu.validImage(image),true);assert.equal(menu.validImage(Buffer.from('bad')),false);
 const jpeg=require('jpeg-js').encode({width:1200,height:810,data:Buffer.alloc(1200*810*4,180)},80).data;
 assert.equal(menu.validImage(jpeg),true);
 assert.equal(menu.validImage(jpeg.subarray(0,jpeg.length-10)),false);
 assert.equal(menu.validImage(require('jpeg-js').encode({width:12,height:8,data:Buffer.alloc(12*8*4)},80).data),false);
 assert.equal(menu.validImage(Buffer.alloc(1000001)),false);
 await menu.publish(cfg,jpeg,{token:'test',saveSnapshot:()=>{},saveActive:()=>{},fetcher:async(url,opts)=>{
 if(url.endsWith('/content'))assert.equal(opts.headers['Content-Type'],'image/jpeg');
 return new Response(JSON.stringify(url.endsWith('/richmenu')?{richMenuId:'richmenu-jpeg'}:{}));
 }});
 const calls=[];let active,snapshot;
 const saveSnapshot=(v,c)=>{snapshot=v;setSetting('line_menu_version_'+v,JSON.stringify(c));calls.push('snapshot');};
 const fetcher=async(url,opts)=>{calls.push(url);if(url.endsWith('/richmenu')){const data=JSON.parse(opts.body);assert.equal(data.areas[3].bounds.x,600);assert.equal(data.areas[3].bounds.y,405);assert.equal(data.areas[0].action.type,'postback');}return new Response(JSON.stringify(url.endsWith('/richmenu')?{richMenuId:'richmenu-test123'}:{}));};
 await menu.publish(cfg,image,{token:'test',fetcher,saveSnapshot,saveActive:a=>{active=a;calls.push('active');}});
 assert.equal(calls.length,5);assert.ok(calls[1].startsWith('https://api-data.line.me/'));assert.equal(calls[2],'snapshot');assert.ok(calls[3].includes('/user/all/richmenu/'));assert.equal(active.version,snapshot);
 let activated=false;
 await assert.rejects(menu.publish(cfg,image,{token:'test',saveSnapshot,saveActive:()=>activated=true,fetcher:async url=>new Response(JSON.stringify({richMenuId:'richmenu-test'}),{status:url.endsWith('/content')?400:200})}),/HTTP 400/);assert.equal(activated,false);
 await assert.rejects(menu.publish(cfg,image,{token:'',saveSnapshot,saveActive:()=>{}}),/Token/);
 const idConfig=menu.validate({...body,menu_action0:'user_id',detail0:''});
 assert.equal(idConfig.items[0].action,'user_id');
 assert.throws(()=>menu.validate({...body,menu_action0:'invalid'}));
 setSetting('line_menu_version_aaaaaaaaaaaaaaaa',JSON.stringify(idConfig));
 assert.deepEqual(menu.replyForEvent({type:'postback',postback:{data:'rtmenu:aaaaaaaaaaaaaaaa:0'}}),{action:'user_id'});
 const event={type:'postback',postback:{data:'rtmenu:'+snapshot+':0'},webhookEventId:'test',source:{type:'user',userId:'U-test'},replyToken:'test'};
 assert.ok(menu.replyForEvent(event).includes('/repair/new'));assert.equal(menu.replyForEvent({...event,postback:{data:'rtmenu:bad:0'}}),null);
 const replies=[];const {createLineWebhook}=require(path.join(dir,'line_webhook.js'));
 const handler=createLineWebhook({getConfig:()=>({secret:'secret'}),menuReply:menu.replyForEvent,reply:async(t,text)=>{replies.push(text);return {sent:true};}});
 const bytes=Buffer.from(JSON.stringify({events:[event,event]}));const res={status(c){assert.equal(c,200);return this;},end(){}};
 handler({body:bytes,headers:{'x-line-signature':crypto.createHmac('sha256','secret').update(bytes).digest('base64')}},res);
 await new Promise(setImmediate);assert.equal(replies.length,1);assert.ok(replies[0].includes('/repair/new'));assert.ok(!replies[0].includes('U-test'));
 }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
