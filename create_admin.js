// Usage: node create_admin.js admin@example.com password123 "ชื่อ" "นามสกุล" "0812345678"
const bcrypt = require('bcryptjs');
const { db } = require('./db');

const [, , email, password, first_name, last_name, phone] = process.argv;

if (!email || !password || !first_name || !last_name || !phone) {
  console.log('Usage: node create_admin.js <email> <password> <first_name> <last_name> <phone>');
  process.exit(1);
}

const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
if (existing) {
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run('admin', existing.id);
  console.log(`มีบัญชีนี้อยู่แล้ว — ตั้งค่าเป็นแอดมินเรียบร้อย: ${email}`);
  process.exit(0);
}

const hash = bcrypt.hashSync(password, 10);
db.prepare(
  `INSERT INTO users (email, password_hash, first_name, last_name, phone, role)
   VALUES (?, ?, ?, ?, ?, 'admin')`
).run(email.toLowerCase(), hash, first_name, last_name, phone);

console.log(`สร้างบัญชีแอดมินเรียบร้อย: ${email}`);
