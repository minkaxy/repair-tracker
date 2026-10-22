// node scripts/build-update.js 1.1.1 https://host/releases/repair-tracker-1.1.1.zip
const fs=require('node:fs'),path=require('node:path'),core=require('../update-core');
const root=path.resolve(__dirname,'..'),[version,url]=process.argv.slice(2);
if(!core.version(version)||!url){console.error('Usage: node scripts/build-update.js 1.1.1 https://host/repair-tracker-1.1.1.zip');process.exit(1);}core.sourceUrl(url);
const files=new Map();
function visit(dir=''){for(const entry of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){const name=(dir?dir+'/':'')+entry.name;if(entry.isSymbolicLink())continue;if(entry.isDirectory()){if(['views','public','scripts','tests'].includes(name)||dir)visit(name);}else if(core.allowed(name)&&name!=='release.json')files.set(name,fs.readFileSync(path.join(root,name)));}}
visit();files.set('app-version.json',Buffer.from(JSON.stringify({version},null,2)+'\n'));
const release={app:'repair-tracker',version,files:Object.fromEntries([...files].map(([name,data])=>[name,core.hash(data)]))};files.set('release.json',Buffer.from(JSON.stringify(release,null,2)));
const archive=core.zip(files),m={app:'repair-tracker',version,url,sha256:core.hash(archive),notes:'อัปเดต Repair Tracker '+version};
// Validate exactly what will be published; no database or uploads are included.
core.validate(archive,m,root);
const out=path.join(root,'data','releases',version);fs.mkdirSync(out,{recursive:true});fs.writeFileSync(path.join(out,'repair-tracker-'+version+'.zip'),archive);fs.writeFileSync(path.join(out,'update.json'),JSON.stringify(m,null,2)+'\n');console.log('Release files: '+out);
