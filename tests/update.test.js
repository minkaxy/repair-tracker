const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{execFileSync,spawn}=require('node:child_process');
const core=require('../update-core');
test('OTA ZIP validation excludes data, validates hashes and dependency lock; rollback restores files',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'repair-ota-unit-'));
 try{
 fs.writeFileSync(path.join(root,'package-lock.json'),'{}');fs.writeFileSync(path.join(root,'package.json'),'{}');
 const files=new Map(['server.js','db.js','launcher.js','update-core.js','update-routes.js'].map(n=>[n,Buffer.from('// code')]));files.set('package.json',Buffer.from('{}'));files.set('package-lock.json',Buffer.from('{}'));files.set('app-version.json',Buffer.from('{"version":"1.2.0"}'));
 const pack=()=>{files.set('release.json',Buffer.from(JSON.stringify({app:'repair-tracker',version:'1.2.0',files:Object.fromEntries([...files].filter(([n])=>n!=='release.json').map(([n,b])=>[n,core.hash(b)]))})));const b=core.zip(files);return [b,{version:'1.2.0',sha256:core.hash(b)}];};
 let [buf,m]=pack();assert.equal(core.uploadedManifest(buf,root).version,'1.2.0');assert.throws(()=>core.uploadedManifest(Buffer.from('bad'),root));assert.equal(core.validate(buf,m,root).size,files.size);
 assert.throws(()=>core.validate(Buffer.from('bad'),m,root),/SHA/);
 for(const n of ['../server.js','data/repair.db','.env','node_modules/a.js','views/../x','views/a\\b','public/CON.txt','public/a.'])assert.equal(core.allowed(n),false,n);
 assert.throws(()=>core.zip(new Map([['data/repair.db',Buffer.from('bad')]])));
 files.set('package-lock.json',Buffer.from('{"new":true}'));[buf,m]=pack();assert.throws(()=>core.validate(buf,m,root),/dependencies/);
 files.set('package-lock.json',Buffer.from('{}'));[buf,m]=pack();
 fs.mkdirSync(path.join(root,'data'));fs.writeFileSync(path.join(root,'data','keep'),'customer-data');fs.writeFileSync(path.join(root,'.env'),'secret');fs.writeFileSync(path.join(root,'server.js'),'old');
 const backup=path.join(root,'data','backup'),entries=core.apply(root,core.validate(buf,m,root),backup);
 assert.equal(fs.readFileSync(path.join(root,'server.js'),'utf8'),'// code');core.rollback(root,backup,entries);assert.equal(fs.readFileSync(path.join(root,'server.js'),'utf8'),'old');assert.equal(fs.existsSync(path.join(root,'launcher.js')),false);assert.equal(fs.readFileSync(path.join(root,'.env'),'utf8'),'secret');assert.equal(fs.readFileSync(path.join(root,'data','keep'),'utf8'),'customer-data');
 assert.equal(core.publicIp('127.0.0.1'),false);assert.equal(core.publicIp('10.0.0.1'),false);assert.equal(core.publicIp('::1'),false);assert.equal(core.publicIp('::ffff:127.0.0.1'),false);assert.equal(core.publicIp('8.8.8.8'),true);assert.throws(()=>core.sourceUrl('http://example.com'));assert.equal(core.newer('1.10.0','1.9.9'),true);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('supervisor applies staged release and rolls back failed boot including DB, preserving uploads',async()=>{
 const base=path.resolve(__dirname,'..'),root=fs.mkdtempSync(path.join(os.tmpdir(),'repair-ota-boot-'));
 let child;
 try{
 for(const name of ['launcher.js','update-core.js','update-routes.js','db.js','package.json','package-lock.json','app-version.json'])fs.copyFileSync(path.join(base,name),path.join(root,name));
 fs.symlinkSync(path.join(base,'node_modules'),path.join(root,'node_modules'),'dir');fs.mkdirSync(path.join(root,'data','updates'),{recursive:true});fs.writeFileSync(path.join(root,'data','upload.txt'),'KEEP');
 const Database=require('better-sqlite3'),db=new Database(path.join(root,'data','repair.db'));db.exec('CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES (\'original\')');db.close();
 const good="process.send({type:'server-ready'});process.on('message',m=>{});setInterval(()=>{},1000);";
 fs.writeFileSync(path.join(root,'server.js'),good);
 async function attempt(server,expected){
  const files=new Map(['launcher.js','update-core.js','update-routes.js','db.js','package.json','package-lock.json'].map(n=>[n,fs.readFileSync(path.join(root,n))]));files.set('server.js',Buffer.from(server));files.set('app-version.json',Buffer.from('{"version":"1.2.0"}'));files.set('release.json',Buffer.from(JSON.stringify({app:'repair-tracker',version:'1.2.0',files:Object.fromEntries([...files].map(([n,b])=>[n,core.hash(b)]))})));
  const b=core.zip(files),dir=path.join(root,'data','updates');fs.writeFileSync(path.join(dir,'staged.zip'),b);fs.writeFileSync(path.join(dir,'pending.json'),JSON.stringify({version:'1.2.0',sha256:core.hash(b)}));
  child=spawn(process.execPath,['launcher.js'],{cwd:root,stdio:'pipe'});let logs='';child.stderr.on('data',b=>logs+=b);child.stdout.resume();
  const deadline=Date.now()+10000;let status;
  while(Date.now()<deadline){try{status=JSON.parse(fs.readFileSync(path.join(dir,'status.json')));if(status.state===expected)break;}catch{}await new Promise(r=>setTimeout(r,50));}
  assert.equal(status?.state,expected,logs);child.kill('SIGTERM');await new Promise(r=>child.once('exit',r));child=null;
 }
 await attempt("const D=require('better-sqlite3'),d=new D('data/repair.db');d.exec(\"UPDATE sentinel SET value='migrated'\");d.close();process.exit(1);",'rolled-back');
 assert.equal(fs.readFileSync(path.join(root,'server.js'),'utf8'),good);const restored=new Database(path.join(root,'data','repair.db'));assert.equal(restored.prepare('SELECT value FROM sentinel').get().value,'original');restored.close();
 await attempt(good,'installed');assert.equal(JSON.parse(fs.readFileSync(path.join(root,'app-version.json'))).version,'1.2.0');assert.equal(fs.readFileSync(path.join(root,'data','upload.txt'),'utf8'),'KEEP');
 }finally{if(child)child.kill();fs.rmSync(root,{recursive:true,force:true});}
});
