const { db } = require('./db');
const { notifyInboundArrived, notifyStatusChange, notifyTrackingException } = require('./notify');

const AFTERSHIP_API_KEY = process.env.AFTERSHIP_API_KEY;
const AFTERSHIP_BASE = 'https://api.aftership.com/v4';

// Statuses where the tracked leg is "finished" one way or another — no point polling further.
const TERMINAL_TAGS = new Set(['Delivered', 'Expired']);
const EXCEPTION_TAGS = new Set(['Exception', 'AttemptFail']);

async function afterShipRequest(method, path, body) {
  const res = await fetch(`${AFTERSHIP_BASE}${path}`, {
    method,
    headers: {
      'aftership-api-key': AFTERSHIP_API_KEY,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // ignore parse errors, handled below via !res.ok
  }
  if (!res.ok) {
    return { error: (json && json.meta && json.meta.message) || res.statusText, code: json && json.meta && json.meta.code };
  }
  return { data: json && json.data };
}

// Detects the courier and registers the tracking number with AfterShip, or reuses
// a previously-detected slug. Returns { slug } or { error }.
async function ensureTracked(trackingNumber, existingSlug) {
  if (existingSlug) {
    // Idempotent: if it's already registered this just no-ops (AfterShip returns an
    // "already exists" error we can safely ignore).
    await afterShipRequest('POST', '/trackings', { tracking: { tracking_number: trackingNumber, slug: existingSlug } });
    return { slug: existingSlug };
  }

  // No slug on file yet — create without one and let AfterShip auto-detect the
  // courier from the tracking number format, then read back the resolved slug.
  const created = await afterShipRequest('POST', '/trackings', { tracking: { tracking_number: trackingNumber } });
  if (created.data && created.data.tracking && created.data.tracking.slug) {
    return { slug: created.data.tracking.slug };
  }

  // Some AfterShip error responses (e.g. "tracking already exists") still imply a
  // courier was detected previously — fall back to the explicit detect endpoint.
  const detected = await afterShipRequest('POST', '/couriers/detect', { tracking: { tracking_number: trackingNumber } });
  const couriers = (detected.data && detected.data.couriers) || [];
  if (couriers.length) return { slug: couriers[0].slug };

  return { error: (created && created.error) || 'ไม่สามารถระบุบริษัทขนส่งจากเลข Tracking นี้ได้' };
}

async function fetchStatus(trackingNumber, slug) {
  const result = await afterShipRequest('GET', `/trackings/${slug}/${encodeURIComponent(trackingNumber)}`);
  if (result.error) return { error: result.error };
  const t = result.data && result.data.tracking;
  if (!t) return { error: 'ไม่พบข้อมูล tracking' };
  const checkpoints = t.checkpoints || [];
  const last = checkpoints[checkpoints.length - 1];
  return { tag: t.tag, subtag: t.subtag, message: (last && last.message) || t.subtag_message || null };
}

// Checks one leg (inbound or outbound) of a shipment. Returns null if there's
// nothing to check, { dryRun: true } if AfterShip isn't configured, or the
// resolved { slug, tag, subtag, message }.
async function checkLeg(trackingNumber, existingSlug) {
  if (!trackingNumber) return null;
  if (!AFTERSHIP_API_KEY) {
    console.log(`[AFTERSHIP:DRY-RUN] ยังไม่ได้ตั้งค่า AFTERSHIP_API_KEY — จำลองการเช็ค Tracking: ${trackingNumber}`);
    return { dryRun: true };
  }

  const { slug, error: slugError } = await ensureTracked(trackingNumber, existingSlug);
  if (!slug) return { error: slugError };

  const status = await fetchStatus(trackingNumber, slug);
  if (status.error) return { error: status.error, slug };
  return { slug, ...status };
}

// Checks both legs of one repair ticket, persists whatever changed, and fires
// the appropriate notifications / auto status transitions. Safe to call
// repeatedly (idempotent registration, only notifies on actual changes).
async function checkRepairTracking(repairId) {
  const generation = db.restoreGeneration || 0;
  const repair = db.prepare('SELECT * FROM repairs WHERE id = ?').get(repairId);
  if (!repair) return null;

  const updates = {};
  let inboundChanged = false;
  let outboundChanged = false;

  if (repair.inbound_tracking_no) {
    const result = await checkLeg(repair.inbound_tracking_no, repair.inbound_tracking_slug);
    if (result && !result.dryRun && !result.error) {
      inboundChanged = result.tag !== repair.inbound_tracking_status;
      updates.inbound_tracking_slug = result.slug || repair.inbound_tracking_slug;
      updates.inbound_tracking_status = result.tag || null;
      updates.inbound_tracking_message = result.message || null;
      updates.inbound_tracking_checked_at = new Date().toISOString();
    }
  }

  if (repair.tracking_no) {
    const result = await checkLeg(repair.tracking_no, repair.outbound_tracking_slug);
    if (result && !result.dryRun && !result.error) {
      outboundChanged = result.tag !== repair.outbound_tracking_status;
      updates.outbound_tracking_slug = result.slug || repair.outbound_tracking_slug;
      updates.outbound_tracking_status = result.tag || null;
      updates.outbound_tracking_message = result.message || null;
      updates.outbound_tracking_checked_at = new Date().toISOString();
    }
  }

  if ((db.restoreGeneration || 0) !== generation) return null;
  if (Object.keys(updates).length) {
    const setClause = Object.keys(updates)
      .map((k) => `${k} = @${k}`)
      .join(', ');
    db.prepare(`UPDATE repairs SET ${setClause} WHERE id = @id`).run({ ...updates, id: repair.id });
  }

  let updatedRepair = db.prepare('SELECT * FROM repairs WHERE id = ?').get(repairId);
  const customerUser = updatedRepair.is_walk_in ? (updatedRepair.walk_in_email ? {email:updatedRepair.walk_in_email,is_walk_in:true} : null) : db.prepare('SELECT * FROM users WHERE id = ?').get(updatedRepair.user_id);

  if (inboundChanged) {
    if (updatedRepair.inbound_tracking_status === 'Delivered') {
      await notifyInboundArrived(updatedRepair);
    } else if (EXCEPTION_TAGS.has(updatedRepair.inbound_tracking_status)) {
      await notifyTrackingException(updatedRepair, 'inbound');
    }
  }

  if ((db.restoreGeneration || 0) !== generation) return null;
  if (outboundChanged) {
    if (updatedRepair.outbound_tracking_status === 'Delivered' && updatedRepair.payment_status === 'confirmed' && !['completed', 'cancelled', 'cancelled_refunded'].includes(updatedRepair.status)) {
      db.prepare("UPDATE repairs SET status = 'completed', updated_at = datetime('now') WHERE id = ?").run(updatedRepair.id);
      updatedRepair = db.prepare('SELECT * FROM repairs WHERE id = ?').get(repairId);
      await notifyStatusChange(updatedRepair, customerUser);
    } else if (EXCEPTION_TAGS.has(updatedRepair.outbound_tracking_status)) {
      await notifyTrackingException(updatedRepair, 'outbound');
    }
  }

  return updatedRepair;
}

// Background poll target: every non-final ticket that has at least one tracking
// number on file. Skips legs already in a terminal state to save API calls.
async function pollAllActiveRepairs() {
  const repairs = db
    .prepare(
      `SELECT id, inbound_tracking_status, outbound_tracking_status FROM repairs
       WHERE status NOT IN ('cancelled', 'cancelled_refunded')
       AND (inbound_tracking_no IS NOT NULL OR tracking_no IS NOT NULL)`
    )
    .all();

  for (const r of repairs) {
    const inboundDone = r.inbound_tracking_status && TERMINAL_TAGS.has(r.inbound_tracking_status);
    const outboundDone = r.outbound_tracking_status && TERMINAL_TAGS.has(r.outbound_tracking_status);
    if (inboundDone && outboundDone) continue;

    try {
      await checkRepairTracking(r.id);
    } catch (e) {
      console.error(`pollAllActiveRepairs: error checking repair ${r.id}:`, e.message);
    }
    // Be gentle on API rate limits between repairs.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

module.exports = { checkRepairTracking, pollAllActiveRepairs };
