const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const github=require('../github-update'),core=require('../update-core');
const source='https://github.com/demo/project/releases/latest/download/update.json';
const token='github_pat_'+'a'.repeat(30);
const m={app:'repair-tracker',version:'1.1.4',sha256:'1'.repeat(64),url:'https://github.com/demo/project/releases/download/v1.1.4/a.zip'};
test('private updates use GitHub asset IDs, reject mismatches and delete local credentials',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ota-secret-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const secrets=github.credentials(dir);
 assert.throws(()=>secrets.save(source.replace('github.com','github.com.example.org'),token));
 secrets.save(source,token);
 secrets.save(source,'');
 assert.throws(()=>secrets.save(source+'x',''));
 const calls=[];
 const api=async(url,limit,depth,auth)=>{
   assert.equal(auth.token,token);
   assert.ok(url.startsWith('https://api.github.com/repos/demo/project/releases/'));
   calls.push(url.split('/').pop());
   return [JSON.stringify({assets:[{name:'update.json',id:1},{name:'a.zip',id:2,browser_download_url:m.url}]}),JSON.stringify(m),'zip'][calls.length-1];
 };
 assert.equal((await github.check(source,secrets.read(),'1.1.3',api)).archive,'zip');
 assert.deepEqual(calls,['latest','1','2']);
 await assert.rejects(github.check(source+'x',secrets.read(),'1.1.3',api),/Source/);
 secrets.save(source,'',true);
 assert.equal(secrets.read(),null);
});
test('public check skips older versions without fetching ZIP',async()=>{
 await assert.rejects(github.check(source,null,'1.1.4',async url=>{assert.equal(url,source);return JSON.stringify(m)}),/1.1.4/);
});
test('redirect never forwards Authorization',async t=>{
 const https=require('node:https'),{EventEmitter}=require('node:events');
 const seen=[];
 t.mock.method(https,'get',(url,opts,callback)=>{
   seen.push(opts.headers.Authorization);
   const req=new EventEmitter(),res=new EventEmitter();
   queueMicrotask(()=>{
     callback(Object.assign(res,{statusCode:seen.length===1?302:200,headers:{location:'https://example.org/file'},resume(){}}));
     res.emit('end');req.emit('close');
   });
   return req;
 });
 await core.download('https://api.github.com/repos/demo/project/releases/assets/1',1024,0,{token,accept:'application/octet-stream'});
 assert.deepEqual(seen,['Bearer '+token,undefined]);
});
