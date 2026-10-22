const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const Database=require('better-sqlite3');
const {restoreDatabase}=require('../restore');

test('restore validates backups, rolls back broken references and supports older columns', async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'restore-validation-'));
 fs.copyFileSync(path.resolve(__dirname,'../db.js'),path.join(dir,'db.js'));
 fs.symlinkSync(path.resolve(__dirname,'../node_modules'),path.join(dir,'node_modules'),'dir');
 fs.mkdirSync(path.join(dir,'data'));
 const {db}=require(path.join(dir,'db.js'));
 try {
  db.prepare("INSERT INTO users(email,password_hash,first_name,last_name,phone,role) VALUES ('admin','hash','A','B','0','admin')").run();
  db.prepare("INSERT INTO repairs(ticket_no,user_id,first_name,last_name,phone,address,issue,return_address) VALUES ('T1',1,'A','B','0','A','Original','A')").run();
  db.prepare("INSERT INTO line_onboarding(user_id) VALUES ('U-known')").run();
  const file=path.join(dir,'backup.db'); await db.backup(file);
  let source=new Database(file);
  source.pragma('foreign_keys = OFF');
  source.prepare('UPDATE repairs SET user_id=999').run(); source.close();
  assert.throws(()=>restoreDatabase(db,file,dir),/ข้อมูลอ้างอิง/);
  assert.equal(db.prepare('SELECT user_id FROM repairs').get().user_id,1);
  assert.equal(db.prepare('SELECT issue FROM repairs').get().issue,'Original');
  source=new Database(file); source.prepare('UPDATE repairs SET user_id=1').run();
  source.exec('ALTER TABLE repairs DROP COLUMN social_channel; ALTER TABLE repairs DROP COLUMN social_other; ALTER TABLE repairs DROP COLUMN social_contact_name;'); source.close();
  restoreDatabase(db,file,dir);
  assert.equal(db.prepare('SELECT social_channel FROM repairs').get().social_channel,null);
  assert.ok(db.prepare("SELECT 1 FROM line_onboarding WHERE user_id='U-known'").get());
  source=new Database(file);source.exec('DROP TABLE line_onboarding');source.close();
  restoreDatabase(db,file,dir);
  assert.equal(db.prepare('SELECT count(*) n FROM line_onboarding').get().n,0);
  source=new Database(file); source.exec("UPDATE users SET role='customer'"); source.close();
  assert.throws(()=>restoreDatabase(db,file,dir),/Admin/);
  assert.equal(db.prepare('SELECT role FROM users').get().role,'admin');
  const unrelated=path.join(dir,'unrelated.db'); source=new Database(unrelated); source.exec('CREATE TABLE other(value TEXT)'); source.close();
  assert.throws(()=>restoreDatabase(db,unrelated,dir),/ไม่ใช่ Backup/);
 } finally { db.close(); fs.rmSync(dir,{recursive:true,force:true}); }
});
