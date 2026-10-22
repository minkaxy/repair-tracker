const Database = require('better-sqlite3');
const path = require('path');

const db = new Database(path.join(__dirname, 'data', 'repair.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS line_onboarding (
  user_id TEXT PRIMARY KEY,
  sent_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer', -- 'customer' | 'staff' | 'admin' (admin = supervisor)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS repairs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_no TEXT UNIQUE NOT NULL,
  user_id INTEGER NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  address TEXT NOT NULL,
  issue TEXT NOT NULL,
  return_address TEXT NOT NULL,
  -- Outbound shipment: shop -> customer, filled in by admin once the repair ships back
  tracking_no TEXT,
  carrier TEXT,
  -- Inbound shipment: customer -> shop, filled in by the customer when they submit the ticket
  inbound_tracking_no TEXT,
  inbound_carrier TEXT,
  status TEXT NOT NULL DEFAULT 'received', -- received | in_repair | shipped | completed | cancelled
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS ticket_counter (
  day_key TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS repair_photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repair_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  original_name TEXT,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (repair_id) REFERENCES repairs(id)
);

CREATE TABLE IF NOT EXISTS site_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
`);

// --- Lightweight migrations for columns added after initial release ---
function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  const exists = cols.some((c) => c.name === column);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

ensureColumn('users', 'can_receive_payment', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'account_active', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('users', 'email_verified_for', 'TEXT');
ensureColumn('users', 'email_verified_at', 'TEXT');
ensureColumn('users', 'pending_email', 'TEXT');
ensureColumn('users', 'email_token_hash', 'TEXT');
ensureColumn('users', 'email_token_expires', 'INTEGER');
ensureColumn('users', 'email_token_sent_at', 'INTEGER');
ensureColumn('users', 'email_token_old_email', 'TEXT');
ensureColumn('users', 'line_user_id', 'TEXT');
ensureColumn('users', 'theme_preference', "TEXT NOT NULL DEFAULT 'auto'"); // 'light' | 'dark' | 'auto'
ensureColumn('users', 'contact_defaults', 'TEXT');
ensureColumn('users', 'return_shipping_method', "TEXT NOT NULL DEFAULT 'standard'");
ensureColumn('users', 'return_preferred_dropoff_carrier', 'TEXT');
ensureColumn('users', 'address', 'TEXT'); // default return-shipping address, editable in profile
ensureColumn('repairs', 'inbound_tracking_no', 'TEXT');
ensureColumn('repairs', 'inbound_carrier', 'TEXT');
ensureColumn('repairs', 'social_channel', 'TEXT');
ensureColumn('repairs', 'social_other', 'TEXT');
ensureColumn('repairs', 'social_contact_name', 'TEXT');
ensureColumn('repairs', 'work_status', 'TEXT'); // in_progress | contact_customer | done
ensureColumn('repairs', 'work_result', 'TEXT'); // success | failed (only meaningful when work_status = done)

// Drop-off shipping (staff takes the parcel to a courier branch/point themselves,
// as opposed to a rider pickup) — only relevant to the outbound (shop -> customer) leg,
// set by the admin when they ship the repaired item back.
ensureColumn('repairs', 'outbound_is_dropoff', 'INTEGER'); // 0 | 1
ensureColumn('repairs', 'outbound_dropoff_carrier', 'TEXT');

// Customer's requested method for the return shipment (set at ticket creation /
// editable while status = received). This is the customer's preference; the
// admin's outbound_is_dropoff/outbound_dropoff_carrier above record what was
// actually arranged once the item ships.
ensureColumn('repairs', 'return_shipping_method', "TEXT NOT NULL DEFAULT 'standard'"); // 'standard' | 'dropoff'
ensureColumn('repairs', 'return_preferred_dropoff_carrier', 'TEXT');

// repair_photos.photo_type distinguishes ordinary product photos from the
// drop-off waybill/label photo so they can be shown in separate sections.
ensureColumn('repair_photos', 'photo_type', "TEXT NOT NULL DEFAULT 'product'"); // 'product' | 'dropoff_label' | 'return_dropoff_label' | 'payment_slip'

// ---------- Team assignment ----------
// users.role now supports 'customer' | 'staff' | 'admin' (admin = supervisor:
// can assign tickets to anyone; staff can only self-assign unassigned tickets).
ensureColumn('repairs', 'assigned_to', 'INTEGER REFERENCES users(id)');
ensureColumn('repairs', 'assigned_at', 'TEXT');

// ---------- Diagnosis + customer approval (before repair work proceeds) ----------
ensureColumn('repairs', 'diagnosis_cause', 'TEXT'); // สาเหตุ
ensureColumn('repairs', 'diagnosis_solution', 'TEXT'); // วิธีแก้ไขที่เสนอ
ensureColumn('repairs', 'diagnosis_sent_at', 'TEXT');
ensureColumn('repairs', 'customer_approval_status', 'TEXT'); // null | pending | approved | rejected
ensureColumn('repairs', 'customer_approved_at', 'TEXT');
ensureColumn('repairs', 'work_outcome_notes', 'TEXT'); // free-text description of what was actually done / result

// ---------- Report + payment ----------
ensureColumn('repairs', 'repair_fee', 'INTEGER'); // THB, whole baht
ensureColumn('repairs', 'report_summary', 'TEXT');
ensureColumn('repairs', 'report_sent_at', 'TEXT');
ensureColumn('repairs', 'payment_status', "TEXT NOT NULL DEFAULT 'unpaid'"); // unpaid | submitted | confirmed
ensureColumn('repairs', 'payment_submitted_at', 'TEXT');
ensureColumn('repairs', 'payment_confirmed_at', 'TEXT');
ensureColumn('repairs', 'payment_confirmed_by', 'INTEGER REFERENCES users(id)');
ensureColumn('repairs', 'refund_amount', 'INTEGER');
ensureColumn('repairs', 'refunded_at', 'TEXT');

// ---------- Return-shipping audit trail ----------
// Recorded automatically the first time staff fills in the outbound tracking
// number, so there's a clear record of when/by whom it was entered.
ensureColumn('repairs', 'outbound_tracking_filled_at', 'TEXT');
ensureColumn('repairs', 'outbound_tracking_filled_by', 'INTEGER REFERENCES users(id)');

// AfterShip courier-tracking cache: slug is the AfterShip-resolved courier code
// (auto-detected, not hand-mapped, so it stays correct even if a carrier's slug changes).
ensureColumn('repairs', 'inbound_tracking_slug', 'TEXT');
ensureColumn('repairs', 'inbound_tracking_status', 'TEXT'); // AfterShip tag, e.g. InTransit / Delivered
ensureColumn('repairs', 'inbound_tracking_message', 'TEXT'); // latest checkpoint message
ensureColumn('repairs', 'inbound_tracking_checked_at', 'TEXT');
ensureColumn('repairs', 'outbound_tracking_slug', 'TEXT');
ensureColumn('repairs', 'outbound_tracking_status', 'TEXT');
ensureColumn('repairs', 'outbound_tracking_message', 'TEXT');
ensureColumn('repairs', 'outbound_tracking_checked_at', 'TEXT');

// For walk-ins user_id records the staff creator, never a customer account.
ensureColumn('repairs', 'walk_in_email', 'TEXT');
ensureColumn('repairs', 'is_walk_in', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('repairs', 'claim_note', 'TEXT');
ensureColumn('repairs', 'claim_recorded_at', 'TEXT');
ensureColumn('repairs', 'claim_recorded_by', 'INTEGER');
ensureColumn('repairs', 'payment_closes_job', 'INTEGER NOT NULL DEFAULT 0');

// Keep the paid/tracking lifecycle consistent for every write path, including edits.
// Cancellation/refunds remain terminal and are never auto-completed.
db.exec(`
DROP TRIGGER IF EXISTS repairs_paid_lifecycle_update;
DROP TRIGGER IF EXISTS repairs_paid_lifecycle_insert;
CREATE TRIGGER repairs_paid_lifecycle_update
AFTER UPDATE OF payment_status, tracking_no, status, payment_closes_job ON repairs
WHEN NEW.payment_status IN ('confirmed','claimed')
 AND NEW.status NOT IN ('cancelled', 'cancelled_refunded')
 AND NEW.status != CASE WHEN NEW.payment_closes_job = 1 OR length(trim(coalesce(NEW.tracking_no, ''))) > 0 THEN 'completed' ELSE 'paid' END
BEGIN
 UPDATE repairs SET status = CASE WHEN NEW.payment_closes_job = 1 OR length(trim(coalesce(NEW.tracking_no, ''))) > 0 THEN 'completed' ELSE 'paid' END WHERE id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS repairs_paid_lifecycle_insert
AFTER INSERT ON repairs
WHEN NEW.payment_status IN ('confirmed','claimed') AND NEW.status NOT IN ('cancelled', 'cancelled_refunded')
BEGIN
 UPDATE repairs SET status = CASE WHEN NEW.payment_closes_job = 1 OR length(trim(coalesce(NEW.tracking_no, ''))) > 0 THEN 'completed' ELSE 'paid' END WHERE id = NEW.id;
END;
UPDATE repairs SET status = CASE WHEN payment_closes_job = 1 OR length(trim(coalesce(tracking_no, ''))) > 0 THEN 'completed' ELSE 'paid' END
WHERE payment_status IN ('confirmed','claimed') AND status NOT IN ('cancelled', 'cancelled_refunded')
AND status != CASE WHEN payment_closes_job = 1 OR length(trim(coalesce(tracking_no, ''))) > 0 THEN 'completed' ELSE 'paid' END;
`);

// ---------- Site settings (logo / favicon) helpers ----------
function getSetting(key) {
  const row = db.prepare('SELECT value FROM site_settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setSetting(key, value) {
  db.prepare(
    `INSERT INTO site_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, value);
}

// Common Thai couriers, used to populate the carrier <select> in the UI
const CARRIERS = [
  'Kerry Express',
  'Flash Express',
  'ไปรษณีย์ไทย (Thailand Post)',
  'J&T Express',
  'Ninja Van',
  'DHL',
  'SCG Express',
  'Best Express',
  'อื่นๆ / มาส่งเอง',
];

// Generate a ticket number like RP-20260718-0001, atomic per day.
function generateTicketNo() {
  const now = new Date();
  const dayKey = now.toISOString().slice(0, 10).replace(/-/g, '');

  const tx = db.transaction((key) => {
    const row = db.prepare('SELECT last_seq FROM ticket_counter WHERE day_key = ?').get(key);
    let nextSeq;
    if (row) {
      nextSeq = row.last_seq + 1;
      db.prepare('UPDATE ticket_counter SET last_seq = ? WHERE day_key = ?').run(nextSeq, key);
    } else {
      nextSeq = 1;
      db.prepare('INSERT INTO ticket_counter (day_key, last_seq) VALUES (?, ?)').run(key, nextSeq);
    }
    return nextSeq;
  });

  const seq = tx(dayKey);
  return `RP-${dayKey}-${String(seq).padStart(4, '0')}`;
}

// Shipment/lifecycle status of the overall ticket
const STATUS_LABELS = {
  received: 'รับเรื่องแล้ว',
  in_repair: 'กำลังซ่อม',
  shipped: 'จัดส่งแล้ว',
  paid: 'รับเงินแล้ว',
  completed: 'ซ่อมเสร็จสิ้น',
  cancelled: 'ยกเลิก',
  cancelled_refunded: 'ยกเลิก/คืนเงิน',
};

// Work status: technician-facing progress on the actual repair job,
// independent from the shipment/lifecycle `status` field above.
const WORK_STATUS_LABELS = {
  in_progress: 'กำลังดำเนินการ',
  contact_customer: 'ติดต่อลูกค้าเพื่อขอคำแนะนำเพิ่ม',
  done: 'ดำเนินการเสร็จสิ้น',
};

const WORK_RESULT_LABELS = {
  success: 'ซ่อมสำเร็จ',
  failed: 'ซ่อมไม่สำเร็จ',
};

const APPROVAL_STATUS_LABELS = {
  pending: 'รอลูกค้าอนุมัติ',
  approved: 'ลูกค้าอนุมัติแล้ว',
  rejected: 'ลูกค้าไม่อนุมัติ',
};

const PAYMENT_STATUS_LABELS = {
  claimed: 'เคลม — ไม่เก็บเงิน',
  unpaid: 'ยังไม่ชำระเงิน',
  submitted: 'แจ้งโอนแล้ว รอตรวจสอบ',
  confirmed: 'รับเงินแล้ว',
  refunded: 'คืนเงินแล้ว',
};

// AfterShip's standardized "tag" values, translated for display
const TRACKING_STATUS_LABELS = {
  Pending: 'รอรับพัสดุจากขนส่ง',
  InfoReceived: 'ขนส่งได้รับข้อมูลพัสดุแล้ว',
  InTransit: 'อยู่ระหว่างขนส่ง',
  OutForDelivery: 'กำลังนำจ่าย',
  AttemptFail: 'นำจ่ายไม่สำเร็จ',
  Delivered: 'จัดส่งสำเร็จ',
  AvailableForPickup: 'พร้อมให้รับที่สาขา',
  Exception: 'พบปัญหาการจัดส่ง',
  Expired: 'หมดอายุการติดตาม (ไม่มีอัปเดตนาน)',
};

// Maps each AfterShip tag to a badge color group so the status reads clearly
// at a glance (used as a CSS class suffix: badge-track-<group>).
const TRACKING_STATUS_BADGE_GROUP = {
  Pending: 'pending',
  InfoReceived: 'pending',
  InTransit: 'transit',
  OutForDelivery: 'transit',
  AvailableForPickup: 'transit',
  Delivered: 'delivered',
  AttemptFail: 'exception',
  Exception: 'exception',
  Expired: 'exception',
};

module.exports = {
  db,
  generateTicketNo,
  CARRIERS,
  getSetting,
  setSetting,
  STATUS_LABELS,
  WORK_STATUS_LABELS,
  WORK_RESULT_LABELS,
  APPROVAL_STATUS_LABELS,
  PAYMENT_STATUS_LABELS,
  TRACKING_STATUS_LABELS,
  TRACKING_STATUS_BADGE_GROUP,
};
