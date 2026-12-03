// ─── Campaign finished: acknowledgement e-mail with the full report attached ──
// Sent once when a campaign reaches "completed". Goes to the alert address from
// Settings (or the account e-mail) through the same SMTP route as bounce alerts.

const { pool } = require("./db");
const bounceGuard = require("./bounceGuard");
const campaignReport = require("./campaignReport");

const fmt = (d) => d ? new Date(d).toUTCString() : "-";

async function sendCompletion(campaignId) {
  const cRes = await pool.query("SELECT * FROM campaigns WHERE id=$1", [campaignId]);
  const c = cRes.rows[0];
  if (!c || c.status !== "completed") return;

  const settings = await bounceGuard.getUserSettings(c.user_id);
  if (!settings.completion_enabled) return;

  // Claim first, so a second trigger can never send a duplicate.
  const claim = await pool.query("UPDATE campaigns SET completion_notice_sent_at=NOW(), completion_notice_error=NULL WHERE id=$1 AND completion_notice_sent_at IS NULL RETURNING id", [campaignId]);
  if (claim.rowCount === 0) return;

  try {
    // Pick up bounce notices that have already arrived (short, best-effort) so the report is as fresh as possible.
    try {
      const scanner = require("./bounceScanner");
      await Promise.race([scanner.scan(campaignId), new Promise(r => setTimeout(r, 25000))]);
    } catch {}

    const u = await pool.query("SELECT name, email FROM users WHERE id=$1", [c.user_id]);
    const user = u.rows[0];
    if (!user) throw new Error("User not found");
    const to = (settings.alert_to || "").trim() || user.email;

    const smtp = await bounceGuard.resolveAlertSmtp(c, null);
    if (!smtp) throw new Error("No SMTP account available to send the notice");

    const [stats, report, per] = await Promise.all([
      campaignReport.getStats(campaignId),
      campaignReport.buildReport(c),
      pool.query(`SELECT lower(from_addr) AS a, COUNT(*)::int AS n FROM campaign_recipients
                   WHERE campaign_id=$1 AND status IN ('sent','failed') AND from_addr IS NOT NULL GROUP BY 1 ORDER BY 1`, [campaignId]),
    ]);

    const name = c.name || `Campaign #${c.id}`;
    const base = String(c.base_url || "").replace(/\/+$/, "");
    const lines = [
      `Hi ${user.name || ""},`, "",
      `Your campaign "${name}" has finished.`, "",
      `Total recipients ........ ${stats.total}`,
      `Accepted by server ...... ${c.sent_count}`,
      `Delivered (confirmed) ... ${stats.confirmed}`,
      `Opened .................. ${stats.opened}`,
      `Bounced ................. ${stats.bounced}`,
      `Not sent (errors) ....... ${stats.failed}`,
      `Unconfirmed ............. ${stats.unknown}`,
    ];
    if (stats.skipped > 0) lines.push(`Skipped (unsubscribed) .. ${stats.skipped}`);
    lines.push("", `Started:  ${fmt(c.created_at)}`, `Finished: ${fmt(c.finished_at)}`);
    if (per.rows.length > 1) { lines.push("", "Emails sent per sender:"); per.rows.forEach(r => lines.push(`  ${r.a}: ${r.n}`)); }
    lines.push("", "The full report (Excel) is attached.",
      "Note: some bounces arrive minutes or hours after sending. Download the report again later for the final picture" + (base ? `:\n${base}/campaigns/${c.id}` : "."),
      "", "— MailBlast");

    const fromAddr = smtp.from_email || smtp.username;
    const t = bounceGuard.transportFor(smtp);
    try {
      await t.sendMail({
        from: smtp.from_name ? `"${smtp.from_name}" <${fromAddr}>` : fromAddr,
        to,
        subject: `✅ Campaign "${name}" finished — ${stats.attempted - stats.failed - stats.bounced} sent, ${stats.bounced} bounced`,
        text: lines.join("\n"),
        attachments: [{ filename: report.filename, content: report.buffer,
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }],
      });
    } finally { try { t.close(); } catch {} }
    console.log(`📧 [campaign:${campaignId}] completion notice + report sent to ${to}`);
  } catch (err) {
    await pool.query("UPDATE campaigns SET completion_notice_error=$2 WHERE id=$1", [campaignId, String(err.message).slice(0, 300)]).catch(() => {});
    throw err;
  }
}

module.exports = { sendCompletion };
