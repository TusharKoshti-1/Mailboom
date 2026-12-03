// ─── Background Campaign Runner ───────────────────────────────────────────────
// Processes email campaigns inside the server process, independent of any HTTP
// request. A campaign keeps sending after the browser is closed and is resumed
// automatically when the server restarts. Pause / stop are honored promptly.

const nodemailer = require("nodemailer");
const crypto     = require("crypto");
const { pool }   = require("./db");
const { assembleMessage, renderTokens, classifySendError } = require("./mailUtils");
const bounceGuard = require("./bounceGuard");
const unsub = require("./unsubscribe");

// campaignId -> { stop: bool, pause: bool } — control flags for the active loop.
const controls = new Map();
// Set of campaign ids that currently have a running loop (prevents duplicates).
const active = new Set();

function createTransporter({ host, port, username, password }, extra = {}) {
  const p = parseInt(port, 10) || 587;
  return nodemailer.createTransport({
    host, port: p, secure: p === 465,
    auth: { user: username, pass: password },
    tls:  { rejectUnauthorized: false },
    ...extra,
  });
}

function pickRandom(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// ── Sender selection: random, but perfectly fair ──────────────────────────────
// Always picks (at random) among the accounts that have sent the FEWEST emails
// so far. The order looks random, yet totals never differ by more than 1 at any
// moment, so at the end every sender has sent the same number of emails
// (or one more/less when the total doesn't divide evenly).
const senderKey = (a) => String(a.from_email || a.username || "").trim().toLowerCase();

function pickSender(accounts, counts) {
  let min = Infinity;
  for (const a of accounts) min = Math.min(min, counts.get(senderKey(a)) || 0);
  return pickRandom(accounts.filter(a => (counts.get(senderKey(a)) || 0) === min));
}

// ── Linked subject + body (same link number = sent together) ──────────────────
// Each recipient gets one link number; the subject and the body that carry that
// number are used together. Numbers are dealt from a shuffled bag, so every pair
// is used equally often, in random order.
function buildLinked(subjectItems, bodyItems) {
  const subj = new Map(), body = new Map();
  for (const s of subjectItems) if (s.link_no != null) { if (!subj.has(s.link_no)) subj.set(s.link_no, []); subj.get(s.link_no).push(s); }
  for (const b of bodyItems)    if (b.link_no != null) { if (!body.has(b.link_no)) body.set(b.link_no, []); body.get(b.link_no).push(b); }
  const nums = [...subj.keys()].filter(n => body.has(n)).sort((a, b) => a - b);
  let bag = [];
  return { nums, subj, body, next() { if (bag.length === 0) bag = shuffle(nums); return bag.pop(); } };
}

// Loads everything a campaign (or a single email) needs to build messages.
// Returns { error } instead of throwing when something is missing.
async function loadPools(c) {
  const out = { senderAccounts: null, subjectItems: null, bodyItems: null, linked: null, attachmentItems: null, mailAttachments: [] };
  if (c.sender_group_id) {
    const r = await pool.query("SELECT * FROM sender_accounts WHERE group_id=$1 ORDER BY id ASC", [c.sender_group_id]);
    if (r.rows.length === 0) return { error: "Sender group has no accounts." };
    out.senderAccounts = r.rows;
  }
  if (c.subject_group_id) {
    const r = await pool.query("SELECT * FROM subject_items WHERE group_id=$1", [c.subject_group_id]);
    if (r.rows.length === 0) return { error: "Subject group has no subjects." };
    out.subjectItems = r.rows;
  }
  if (c.body_group_id) {
    const r = await pool.query("SELECT * FROM body_items WHERE group_id=$1", [c.body_group_id]);
    if (r.rows.length === 0) return { error: "Body group has no bodies." };
    out.bodyItems = r.rows;
  }
  if (c.link_mode) {
    if (!out.subjectItems || !out.bodyItems) return { error: "Linked mode needs both a Subject group and a Body group." };
    out.linked = buildLinked(out.subjectItems, out.bodyItems);
    if (out.linked.nums.length === 0) return { error: "Linked mode: no number is used in BOTH the subject group and the body group." };
  }
  const attachments = Array.isArray(c.attachments) ? c.attachments : [];
  out.mailAttachments = attachments.map(a => ({ filename: a.filename, path: a.path, contentType: a.contentType }));
  if (c.attachment_group_id) {
    const r = await pool.query("SELECT filename, path, content_type FROM attachment_items WHERE group_id=$1", [c.attachment_group_id]);
    if (r.rows.length > 0) out.attachmentItems = r.rows;
  }
  return out;
}

// Builds one complete email (subject, body, From, unsubscribe link, tracking, SES tag).
// Shared by the campaign loop and by "send a single email".
function composeEmail(c, pools, email, sender, trackingId, campaignId) {
  let subjectRaw, bodyRaw, bodyIsHtml, linkNo = null;
  if (pools.linked) {
    linkNo = pools.linked.next();
    subjectRaw = pickRandom(pools.linked.subj.get(linkNo)).subject;
    const b = pickRandom(pools.linked.body.get(linkNo));
    bodyRaw = b.body; bodyIsHtml = b.is_html;
  } else {
    subjectRaw = pools.subjectItems ? pickRandom(pools.subjectItems).subject : (c.subject || "");
    if (pools.bodyItems) { const b = pickRandom(pools.bodyItems); bodyRaw = b.body; bodyIsHtml = b.is_html; }
    else                 { bodyRaw = c.body || "";                 bodyIsHtml = c.is_html; }
  }
  const emailSubject = renderTokens(subjectRaw, email);
  const msg = assembleMessage([{ text: renderTokens(bodyRaw, email), isHtml: bodyIsHtml }]);

  // Visible From address: the explicit From email if set (needed for Amazon SES), otherwise the SMTP login.
  const fromAddr = (sender.from_email || sender.username || "").trim();
  const fromFull = sender.from_name ? `"${sender.from_name}" <${fromAddr}>` : fromAddr;

  // Our own Message-ID: a bounce notice quotes the original message, so this
  // id lets the bounce scanner match the notice to exactly this recipient.
  const senderDomain = fromAddr.includes("@") ? fromAddr.split("@").pop() : "localhost";
  const messageId = `<${trackingId}@${senderDomain}>`;
  const pixel = `<img src="${c.base_url}/api/track/open/${trackingId}" width="1" height="1" alt="" style="display:none;max-height:0;overflow:hidden" />`;

  // Unsubscribe link + RFC 8058 one-click headers (Gmail/Yahoo expect these for bulk mail).
  const unsubLink = c.unsubscribe_enabled !== false ? unsub.unsubscribeUrl(c.base_url, c.user_id, campaignId || 0, email) : null;
  const foot = unsubLink ? unsub.footer(unsubLink) : { html: "", text: "" };

  const mailOptions = { from: fromFull, to: email, subject: emailSubject, messageId, text: msg.text + foot.text, html: msg.html + foot.html + pixel, headers: {} };
  if (unsubLink) {
    mailOptions.headers["List-Unsubscribe"] = `<${unsubLink}>`;
    mailOptions.headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }
  // Amazon SES: tag the message so delivery/bounce events can be matched back to this recipient.
  if (/amazonaws\.com$/i.test(String(sender.host || "").trim())) mailOptions.headers["X-SES-MESSAGE-TAGS"] = `mb_tid=${trackingId}`;
  // A random-attachment group (if set) overrides the fixed attachments — one random file per recipient.
  if (pools.attachmentItems) {
    const a = pickRandom(pools.attachmentItems);
    mailOptions.attachments = [{ filename: a.filename, path: a.path, contentType: a.content_type }];
  } else if (pools.mailAttachments.length > 0) {
    mailOptions.attachments = pools.mailAttachments;
  }
  return { mailOptions, fromAddr, emailSubject, messageId, linkNo };
}

// Sleep that wakes early if the campaign is paused or stopped.
async function interruptibleDelay(seconds, campaignId) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const ctrl = controls.get(campaignId);
    if (!ctrl || ctrl.stop || ctrl.pause) return;
    await new Promise(r => setTimeout(r, Math.min(1000, end - Date.now())));
  }
}

// Begin (or resume) processing a campaign. Safe to call repeatedly.
function startCampaign(campaignId) {
  campaignId = Number(campaignId);
  if (active.has(campaignId)) {
    // Resume pressed while the previous loop is still winding down after a
    // pause: just cancel the pause flag so that loop carries on.
    const ctrl = controls.get(campaignId);
    if (ctrl && ctrl.pause && !ctrl.stop) ctrl.pause = false;
    return;
  }
  active.add(campaignId);
  controls.set(campaignId, { stop: false, pause: false });
  let crashed = false;
  runLoop(campaignId)
    .catch(err => { crashed = true; console.error(`Campaign ${campaignId} crashed:`, err.message); })
    .finally(async () => {
      active.delete(campaignId); controls.delete(campaignId);
      // If it was resumed in the instant the old loop was exiting, pick it back up.
      if (crashed) return;
      try {
        const r = await pool.query("SELECT status FROM campaigns WHERE id=$1", [campaignId]);
        if (r.rows[0] && r.rows[0].status === "running") startCampaign(campaignId);
      } catch {}
    });
}

function signalPause(campaignId) {
  const ctrl = controls.get(Number(campaignId));
  if (ctrl) ctrl.pause = true;
}

function signalStop(campaignId) {
  const ctrl = controls.get(Number(campaignId));
  if (ctrl) ctrl.stop = true;
}

// Marks the recipient as skipped when their address is on the unsubscribe list.
// total shrinks by one so progress still reaches 100%.
async function skipIfUnsubscribed(c, r) {
  let gone = false;
  try { gone = await unsub.isUnsubscribed(c.user_id, r.email); } catch { return false; }
  if (!gone) return false;
  const u = await pool.query("UPDATE campaign_recipients SET status='skipped', error='Unsubscribed' WHERE id=$1 AND status='pending'", [r.id]);
  if (u.rowCount > 0) await pool.query("UPDATE campaigns SET total = GREATEST(total - 1, 0) WHERE id=$1", [c.id]);
  console.log(`⏭ [campaign:${c.id}] skipped ${r.email} (unsubscribed)`);
  return true;
}

async function runLoop(campaignId) {
  const cRes = await pool.query("SELECT * FROM campaigns WHERE id=$1", [campaignId]);
  const c = cRes.rows[0];
  if (!c || c.status !== "running") return;

  const pools = await loadPools(c);
  if (pools.error) return fail(campaignId, pools.error);
  const senderAccounts = pools.senderAccounts;

  // How many emails each sender account has already sent in this campaign (survives pause / edit / restart).
  const senderCounts = new Map();
  if (senderAccounts) {
    const cr = await pool.query(
      "SELECT lower(from_addr) AS a, COUNT(*)::int AS n FROM campaign_recipients WHERE campaign_id=$1 AND status IN ('sent','failed') AND from_addr IS NOT NULL GROUP BY 1", [campaignId]);
    cr.rows.forEach(row => senderCounts.set(row.a, row.n));
  }

  const transporters = new Map(); // username -> transporter (reused across sends)

  const getTransporter = (sender) => {
    const key = `${sender.host}|${sender.username}`;
    if (!transporters.has(key)) transporters.set(key, createTransporter(sender));
    return transporters.get(key);
  };

  while (true) {
    const ctrl = controls.get(campaignId);
    if (!ctrl || ctrl.stop || ctrl.pause) break;

    // Re-read live status + processed count (status may have changed externally).
    const live = await pool.query("SELECT status, sent_count, failed_count FROM campaigns WHERE id=$1", [campaignId]);
    if (live.rows.length === 0 || live.rows[0].status !== "running") break;
    const processed = live.rows[0].sent_count + live.rows[0].failed_count;

    // Grab the next pending recipient.
    const next = await pool.query(
      "SELECT * FROM campaign_recipients WHERE campaign_id=$1 AND status='pending' ORDER BY idx ASC, id ASC LIMIT 1",
      [campaignId]
    );
    if (next.rows.length === 0) {
      const done = await pool.query("UPDATE campaigns SET status='completed', finished_at=NOW() WHERE id=$1 AND status='running' RETURNING id", [campaignId]);
      if (done.rowCount > 0) {
        // Tell the owner the campaign has ended (with the report attached). Never blocks or breaks the loop.
        require("./campaignNotice").sendCompletion(campaignId).catch(e => console.error("completion notice failed:", e.message));
      }
      break;
    }
    const r = next.rows[0];

    // Never email someone who has unsubscribed (even if they did so mid-campaign).
    if (await skipIfUnsubscribed(c, r)) continue;

    // Rate-limit: wait between sends (not before the very first send).
    if (processed > 0) {
      await interruptibleDelay(randBetween(c.min_delay, c.max_delay), campaignId);
      const c2 = controls.get(campaignId);
      if (!c2 || c2.stop || c2.pause) break;
      if (await skipIfUnsubscribed(c, r)) continue; // unsubscribed while we were waiting
    }

    // Sender: random but fair (single SMTP campaigns just use their one account).
    const sender = senderAccounts
      ? pickSender(senderAccounts, senderCounts)
      : { host: c.smtp_host, port: c.smtp_port, username: c.smtp_user, password: c.smtp_pass, from_name: c.from_name, from_email: c.from_email };

    const trackingId = crypto.randomUUID();
    const { mailOptions, fromAddr, emailSubject, messageId, linkNo } = composeEmail(c, pools, r.email, sender, trackingId, campaignId);

    // Record the ids BEFORE sending so a (very fast) bounce notice can always be matched.
    await pool.query(
      "UPDATE campaign_recipients SET tracking_id=$1, message_id=$2, from_addr=$3, subject=$4, link_no=$5 WHERE id=$6",
      [trackingId, messageId, fromAddr, emailSubject, linkNo, r.id]
    );
    senderCounts.set(senderKey(sender), (senderCounts.get(senderKey(sender)) || 0) + 1);

    try {
      const info = await getTransporter(sender).sendMail(mailOptions);
      await pool.query(
        "UPDATE campaign_recipients SET status='sent', from_addr=$1, subject=$2, smtp_response=$3, sent_at=NOW() WHERE id=$4",
        [fromAddr, emailSubject, String((info && info.response) || "").slice(0, 300), r.id]
      );
      await pool.query("UPDATE campaigns SET sent_count = sent_count + 1 WHERE id=$1", [campaignId]);
      try {
        await pool.query(
          "INSERT INTO sent_emails (user_id, tracking_id, recipient, subject, from_addr) VALUES ($1,$2,$3,$4,$5)",
          [c.user_id, trackingId, r.email, emailSubject, fromAddr]
        );
      } catch (e) { console.error("sent_emails insert failed:", e.message); }
      console.log(`✅ [campaign:${campaignId}] ${fromAddr} → ${r.email}`);
    } catch (err) {
      // Was this a refusal of the recipient/message (a bounce), or some other failure?
      const bounce = classifySendError(err);
      if (bounce) {
        await pool.query(
          `UPDATE campaign_recipients SET status='failed', from_addr=$1, subject=$2, error=$3, sent_at=NOW(),
                  bounce_type=$4, bounce_source='smtp', bounce_code=$5, bounce_reason=$6, bounce_detail=$7, bounced_at=NOW()
            WHERE id=$8`,
          [fromAddr, emailSubject, err.message, bounce.type, bounce.code, bounce.reason, bounce.response, r.id]
        );
      } else {
        await pool.query(
          "UPDATE campaign_recipients SET status='failed', from_addr=$1, subject=$2, error=$3, sent_at=NOW() WHERE id=$4",
          [fromAddr, emailSubject, err.message, r.id]
        );
      }
      await pool.query("UPDATE campaigns SET failed_count = failed_count + 1 WHERE id=$1", [campaignId]);
      console.error(`❌ [campaign:${campaignId}] ${fromAddr} → ${r.email}: ${err.message}`);

      // 3 (configurable) bounces in a row for one domain / sender → pause + alert.
      if (bounce) {
        try { await bounceGuard.evaluateAfterBounce(campaignId, { email: r.email, from_addr: fromAddr }); }
        catch (e) { console.error("bounce check failed:", e.message); }
      }
    }
  }

  transporters.forEach(t => { try { t.close(); } catch {} });
}

function randBetween(min, max) {
  const a = parseFloat(min); const b = parseFloat(max);
  const lo = isNaN(a) ? 10 : a; const hi = isNaN(b) ? 20 : b;
  return Math.random() * (Math.max(hi, lo) - lo) + lo;
}

async function fail(campaignId, message) {
  console.error(`Campaign ${campaignId} failed: ${message}`);
  await pool.query("UPDATE campaigns SET status='stopped', finished_at=NOW() WHERE id=$1", [campaignId]).catch(() => {});
}

// On server startup, resume every campaign left in the 'running' state.
async function resumeAll() {
  try {
    const r = await pool.query("SELECT id FROM campaigns WHERE status='running'");
    r.rows.forEach(row => startCampaign(row.id));
    if (r.rows.length > 0) console.log(`▶ Resumed ${r.rows.length} running campaign(s).`);
  } catch (err) {
    console.error("resumeAll failed:", err.message);
  }
}

module.exports = { startCampaign, signalPause, signalStop, resumeAll, loadPools, composeEmail, pickSender, createTransporter, senderKey };
