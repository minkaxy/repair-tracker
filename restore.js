const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TABLES = ['users', 'repairs', 'ticket_counter', 'repair_photos', 'site_settings', 'line_onboarding'];
const quote = name => '"' + name.replace(/"/g, '""') + '"';

// Import data only; never execute schema, triggers or SQL from an uploaded file.
// Keep the live connection and current schema, including newer column defaults.
function restoreDatabase(db, filename, backupDir) {
  let source;
  try {
    source = new Database(filename, { readonly: true, fileMustExist: true });
    source.pragma('trusted_schema = OFF');
    const check = source.pragma('integrity_check');
    if (check.length !== 1 || check[0].integrity_check !== 'ok') throw new Error('ไฟล์ฐานข้อมูลเสียหาย');
    const schema = source.prepare("SELECT name, type, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
    const tables = schema.filter(t => t.type === 'table');
    if (tables.some(t => !TABLES.includes(t.name)) || TABLES.filter(name=>name!=='line_onboarding').some(name => !tables.some(t => t.name === name)) || tables.some(t => /CREATE\s+VIRTUAL/i.test(t.sql))) {
      throw new Error('ไฟล์นี้ไม่ใช่ Backup ของ Repair Tracker ที่รองรับ');
    }
    const data = TABLES.filter(name=>tables.some(t=>t.name===name)).map(name => {
      const live = db.prepare(`PRAGMA table_info(${quote(name)})`).all();
      const incoming = source.prepare(`PRAGMA table_info(${quote(name)})`).all();
      if (incoming.some(c => !live.some(l => l.name === c.name))) throw new Error('Backup มาจากรุ่นใหม่กว่า กรุณาอัปเดตโปรแกรมก่อน Restore');
      if (live.some(c => (c.pk || (c.notnull && c.dflt_value === null)) && !incoming.some(i => i.name === c.name))) throw new Error('โครงสร้างข้อมูลใน Backup ไม่ครบถ้วน');
      const columns = incoming.map(c => c.name);
      return { name, columns, rows: source.prepare(`SELECT ${columns.map(quote).join(',')} FROM ${quote(name)}`).all() };
    });
    if (!data[0].rows.some(u => u.role === 'admin' && u.email && u.password_hash)) throw new Error('Backup ต้องมีบัญชี Admin อย่างน้อยหนึ่งบัญชี');
    const sequences = source.prepare("SELECT name FROM sqlite_master WHERE name='sqlite_sequence'").get()
      ? source.prepare('SELECT name, seq FROM sqlite_sequence').all().filter(r => TABLES.includes(r.name)) : [];
    source.close(); source = null;

    const safetyFilename = `before-restore-${Date.now()}-${crypto.randomUUID()}.db`;
    db.prepare('VACUUM INTO ?').run(path.join(backupDir, safetyFilename));
    const foreignKeys = db.pragma('foreign_keys', { simple: true });
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        for (const name of [...TABLES].reverse()) db.prepare(`DELETE FROM ${quote(name)}`).run();
        db.prepare('DELETE FROM sqlite_sequence').run();
        for (const { name, columns, rows } of data) {
          const insert = db.prepare(`INSERT INTO ${quote(name)} (${columns.map(quote).join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
          for (const row of rows) insert.run(...columns.map(c => row[c]));
        }
        // Preserve AUTOINCREMENT high-water marks even when the highest row was deleted.
        for (const { name, seq } of sequences) {
          const current = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(name);
          if (!current) db.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)').run(name,seq);
          else if (seq > current.seq) db.prepare('UPDATE sqlite_sequence SET seq=? WHERE name=?').run(seq,name);
        }
        // Restoring a backup must not revive previously consumed verification links.
        db.prepare('UPDATE users SET pending_email=NULL,email_token_hash=NULL,email_token_expires=NULL,email_token_old_email=NULL,email_token_sent_at=NULL').run();
        if (db.pragma('foreign_key_check').length) throw new Error('Backup มีข้อมูลอ้างอิงที่ไม่ครบถ้วน');
      })();
    } finally {
      db.pragma(`foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
    }
    // In-flight courier requests must not write stale results into restored rows.
    db.restoreGeneration = (db.restoreGeneration || 0) + 1;
    return safetyFilename;
  } finally {
    if (source) source.close();
  }
}
module.exports = { restoreDatabase };
