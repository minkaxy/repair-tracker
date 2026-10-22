const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../public/line-menu-editor.js'),'utf8');
function editor(response,encode){
 let submit,request,redirect;const encodings=[];
 const status={textContent:''},buttons=[{},{}];
 const form={action:{toString:()=>'[object RadioNodeList]'},getAttribute:key=>key==='action'?'/admin/line-menu':null,
 elements:Object.fromEntries([0,1,2,3].map(i=>['name'+i,{value:'Menu '+i}])),querySelectorAll:q=>q==='button'?buttons:[],addEventListener:(type,fn)=>{if(type==='submit')submit=fn;}};
 const ctx={clearRect(){},fillRect(){},fillText(){},strokeRect(){},measureText:()=>({width:100})};
 const canvas={dataset:{},getContext:()=>ctx,toBlob:(fn,type,quality)=>{encodings.push({type,quality});fn(encode?encode(type,quality):{size:100,type});}};
 const document={getElementById:id=>({'menu-form':form,'menu-preview':canvas,'menu-status':status}[id]||{addEventListener(){}})};
 class Data{constructor(){this.values=new Map();}set(k,v){this.values.set(k,v);}}
 vm.runInNewContext(source,{document,FormData:Data,confirm:()=>true,fetch:async(url,options)=>{request={url,options};return response;},window:{location:{assign:url=>redirect=url}},DOMParser:class{parseFromString(){return {querySelector:()=>null};}}});
 return {run:async action=>{await submit({preventDefault(){},submitter:{value:action}});return {request,redirect,status:status.textContent,buttons,encodings};}};
}
for(const action of ['save','publish'])test('editor posts '+action+' to explicit endpoint despite named action controls',async()=>{
 const result=await editor({redirected:true,url:'https://example.com/admin/line-menu?saved='+action}).run(action);
 assert.equal(result.request.url,'/admin/line-menu');assert.equal(result.request.options.method,'POST');assert.equal(result.request.options.body.values.get('action'),action);assert.ok(result.request.options.body.values.has('image'));assert.ok(result.redirect.endsWith('saved='+action));assert.ok(result.buttons.every(b=>!b.disabled));
});
test('editor shows useful HTTP error and allows retry',async()=>{
 const result=await editor({redirected:false,status:404,text:async()=>'<pre>Cannot POST</pre>'}).run('save');assert.match(result.status,/HTTP 404/);assert.match(result.status,/อัปเดต/);assert.ok(result.buttons.every(b=>!b.disabled));
});

test('oversized PNG is compressed to JPEG before submission',async()=>{
 const result=await editor({redirected:true,url:'/admin/line-menu?saved=save'},(type,q)=>({type,size:type==='image/png'?2400000:q>.75?1100000:450000})).run('save');
 assert.equal(result.request.options.body.values.get('image').type,'image/jpeg');
 assert.equal(result.request.options.body.values.get('image').size,450000);
 assert.deepEqual(result.encodings.map(x=>x.type),['image/png','image/jpeg','image/jpeg','image/jpeg']);
});
test('failed canvas encoding or unsupported JPEG never uploads an oversized image',async()=>{
 for(const encoder of [()=>null,()=>({size:2000000,type:'image/png'})]){
 const result=await editor({},encoder).run('save');assert.equal(result.request,undefined);assert.ok(result.status);assert.ok(result.buttons.every(b=>!b.disabled));
 }
});
