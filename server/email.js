import { createHash, randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import { sayDate } from './delivery.js';
import { fill, splitAddresses } from './settings.js';

const MINUTE = 60 * 1000;
const RETRY_WINDOW = 3 * 24 * 60 * MINUTE;

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function describe(order, items, { timeZone, title, intro = '', contact = [] }) {
  const placed = new Date(order.created_at);
  const date = placed.toLocaleDateString('en-GB', { timeZone, day: 'numeric', month: 'short', year: 'numeric' });
  const time = placed.toLocaleTimeString('en-GB', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true });
  const { number } = order;
  const delivery = order.delivery_date && `Delivery on ${sayDate(order.delivery_date)}`;
  const totals = [['Total SKUs', items.length], ['Total quantity', items.reduce((sum, item) => sum + item.qty, 0)]];
  const code = (item) => item.sap_sku || item.sku;
  const about = (item) => [code(item), item.pack_size, item.mrp && `MRP ₹${item.mrp.toLocaleString('en-IN')}`].filter(Boolean).join(', ');

  const text = [
    title,
    `Order ${number} placed ${date}, ${time}`,
    ...(delivery ? [delivery] : []),
    ...contact,
    ...(intro ? ['', intro] : []),
    '',
    ...items.map((item) => `${item.name} (${code(item)}): ${item.qty}${item.unit ? ` ${item.unit}` : ''}`),
    '',
    ...totals.map(([label, value]) => `${label}: ${value}`),
    ...(order.note ? ['', `Note: ${order.note}`] : []),
  ].join('\n');

  const lines = (value) => escapeHtml(value).replaceAll('\n', '<br>');
  const cell = 'padding:9px 12px;border-bottom:1px solid #d6dad6;';
  const rows = items.map((item) => `<tr>
<td style="${cell}">${escapeHtml(item.name)}<br><span style="color:#646b64;font-size:13px">${escapeHtml(about(item))}</span></td>
<td style="${cell}text-align:right;white-space:nowrap"><strong style="font-size:18px">${item.qty}</strong> ${escapeHtml(item.unit)}</td>
</tr>`).join('\n');

  // BrandBridge KIT-v1.8 colours, written out because email apps don't read stylesheets.
  const html = `<div style="font-family:Montserrat,Arial,Helvetica,sans-serif;color:#282828;font-size:15px;line-height:1.45;max-width:560px">
<p style="margin:0;font-size:22px;font-weight:bold">${escapeHtml(title)}</p>
<p style="margin:4px 0 0">Order <strong style="color:#3b6420">${number}</strong> placed ${date}, ${time}</p>
${delivery ? `<p style="margin:4px 0 0"><strong>${delivery}</strong></p>` : ''}
${contact.map((line) => `<p style="margin:4px 0 0;color:#646b64">${lines(line)}</p>`).join('\n')}
${intro ? `<p style="margin:16px 0 0">${lines(intro)}</p>` : ''}
<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;margin:16px 0;border-top:2px solid #78c040">
${rows}
</table>
${totals.map(([label, value]) => `<p style="margin:0">${label}: <strong>${value}</strong></p>`).join('\n')}
${order.note ? `<p style="margin:16px 0 0;padding:10px 12px;background:#f1f8e9"><strong>Note:</strong> ${lines(order.note)}</p>` : ''}
</div>`;

  return { text, html };
}

const details = (order, values) => ({
  number: order.number,
  retailer: order.retailer_name,
  business: values.businessName,
  date: new Date(order.created_at).toLocaleDateString('en-GB', { timeZone: values.timeZone, day: 'numeric', month: 'short', year: 'numeric' }),
});

/** The email to the business about a new order. `values` are the portal's settings. */
export function buildOrderEmail(order, items, values) {
  const { text, html } = describe(order, items, {
    timeZone: values.timeZone,
    title: order.retailer_name,
    contact: [order.customer_code && `Customer code ${order.customer_code}`, order.retailer_phone, order.retailer_email, order.retailer_address,
      order.placed_by && `Placed for them by ${order.placed_by}`].filter(Boolean),
  });
  return { subject: fill(values.orderSubject, details(order, values)), text, html };
}

/** The retailer's own copy of the order. */
export function buildCopyEmail(order, items, values) {
  const { text, html } = describe(order, items, {
    timeZone: values.timeZone,
    title: values.businessName,
    intro: fill(values.copyMessage, details(order, values)),
  });
  return { subject: fill(values.copySubject, details(order, values)), text, html };
}

/** The email with a one-time code for signing in. */
export function buildCodeEmail(code, values) {
  const facts = { code, business: values.businessName, minutes: String(values.codeMinutes) };
  const message = fill(values.codeMessage, facts);
  return {
    subject: fill(values.codeSubject, facts),
    text: `${values.businessName}\n\n${code}\n\n${message}`,
    html: `<div style="font-family:Montserrat,Arial,Helvetica,sans-serif;color:#282828;font-size:15px;line-height:1.45;max-width:560px">
<p style="margin:0;font-size:22px;font-weight:bold">${escapeHtml(values.businessName)}</p>
<p style="margin:16px 0;padding:14px 16px;background:#f1f8e9;font-size:30px;font-weight:bold;letter-spacing:6px">${code}</p>
<p style="margin:0">${escapeHtml(message).replaceAll('\n', '<br>')}</p>
</div>`,
  };
}

/** Picks how email goes out: Resend's web API, an SMTP mailbox, or nowhere while sending is off. */
export function createTransport(values) {
  const to = splitAddresses(values.orderEmailTo);
  const from = values.emailFrom;

  if (values.emailService === 'resend') {
    return {
      kind: 'resend',
      from,
      to,
      async send({ replyTo, ...message }, key) {
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${values.resendKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': key,
          },
          body: JSON.stringify({ reply_to: replyTo, ...message }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(`Resend refused the email (${response.status}): ${body.message ?? 'no reason given'}`);
        }
      },
    };
  }

  if (values.emailService === 'smtp') {
    const port = values.smtpPort;
    const smtp = nodemailer.createTransport({
      host: values.smtpHost,
      port,
      secure: port === 465,
      auth: values.smtpUser ? { user: values.smtpUser, pass: values.smtpPassword } : undefined,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    });
    return {
      kind: 'smtp',
      from,
      to,
      send: (message) => smtp.sendMail(message),
    };
  }

  // Sending is off: the admin area shows what each email would say.
  return { kind: 'preview', from, to, send: async () => {} };
}

export function createMailer({ db, settings, makeTransport = createTransport, log = console }) {
  let transport;
  let madeFor;
  /** Saving the settings replaces `values`, so the next email uses them without a restart. */
  function current() {
    if (madeFor !== settings.values) {
      madeFor = settings.values;
      transport = makeTransport(madeFor);
    }
    return transport;
  }

  /** Writes an email exactly as it is sent. */
  function compose(email, order, items) {
    const transport = current();
    const isCopy = email.kind === 'copy';
    const build = isCopy ? buildCopyEmail : buildOrderEmail;
    // Replying to an order reaches the retailer, and replying to a copy reaches the business.
    const replyTo = isCopy ? transport.to : [order.retailer_email].filter(Boolean);
    return {
      from: transport.from,
      to: isCopy ? [email.recipient] : transport.to,
      ...(replyTo.length ? { replyTo } : {}),
      ...build(order, items, settings.values),
    };
  }

  /** An email as it went out, or as it would go out now if it hasn't been sent. */
  const show = (email, order, items) => (email.message ? JSON.parse(email.message) : compose(email, order, items));

  /** Sends one email. Claiming it first means two callers never both send it. */
  async function deliver(emailId, { again = false } = {}) {
    const transport = current();
    const claim = await db.run(
      `UPDATE order_emails SET status = 'sending', attempts = attempts + 1, next_at = ?
       WHERE id = ? AND ${again ? `status != 'sending'` : `status IN ('pending', 'failed')`}`,
      [new Date(Date.now() + 10 * MINUTE).toISOString(), emailId],
    );
    if (claim.rowsAffected !== 1) return;

    const email = await db.get('SELECT * FROM order_emails WHERE id = ?', [emailId]);
    const order = await db.get('SELECT * FROM orders WHERE id = ?', [email.order_id]);
    let status = transport.kind === 'preview' ? 'preview' : 'sent';
    let problem = '';
    let sent = '';
    try {
      const items = await db.all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', [order.id]);
      const message = compose(email, order, items);
      // The same message tried twice has the same key, so it arrives once. The order's unique id
      // is used because order numbers restart with a new database.
      const content = createHash('sha256').update(JSON.stringify(message)).digest('hex').slice(0, 16);
      await transport.send(message, `${order.request_id}-${email.kind}-${again ? randomUUID() : content}`);
      const { text, ...shown } = message;
      if (status === 'sent') sent = JSON.stringify(shown);
    } catch (error) {
      status = 'failed';
      problem = String(error?.message ?? error).slice(0, 300);
      log.error(`Email (${email.kind}) for order ${order.number} failed: ${problem}`);
    }
    // Wait 5, 10, 20... minutes between tries, up to 2 hours.
    const wait = Math.min(5 * 2 ** (email.attempts - 1), 120) * MINUTE;
    await db.run(`UPDATE order_emails SET status = ?, error = ?, next_at = ?, message = COALESCE(NULLIF(?, ''), message) WHERE id = ?`,
      [status, problem, new Date(Date.now() + wait).toISOString(), sent, emailId]);
  }

  /** Sends a new order's emails, the one to the business first. */
  async function deliverOrder(orderId) {
    const emails = await db.all('SELECT id FROM order_emails WHERE order_id = ? ORDER BY id', [orderId]);
    for (const { id } of emails) await deliver(id);
  }

  async function resend(orderId, kind) {
    const email = await db.get('SELECT id FROM order_emails WHERE order_id = ? AND kind = ?', [orderId, kind]);
    if (email) await deliver(email.id, { again: true });
  }

  /** Sign-in codes aren't kept on the Emails page, and aren't retried: people just ask for another. */
  async function sendCode(address, code) {
    const transport = current();
    if (transport.kind === 'preview') throw new Error('Sending email is off.');
    await transport.send({ from: transport.from, to: [address], ...buildCodeEmail(code, settings.values) }, randomUUID());
  }

  /** Retries unsent emails for three days, including any cut off by a restart. */
  async function retryDue() {
    const now = new Date().toISOString();
    await db.run(`UPDATE order_emails SET status = 'failed', error = 'Sending was interrupted.'
      WHERE status = 'sending' AND next_at < ?`, [now]);
    const due = await db.all(
      `SELECT e.id FROM order_emails e JOIN orders o ON o.id = e.order_id
       WHERE e.status IN ('pending', 'failed') AND e.next_at < ? AND o.created_at > ? ORDER BY e.id LIMIT 20`,
      [now, new Date(Date.now() - RETRY_WINDOW).toISOString()],
    );
    for (const { id } of due) await deliver(id);
  }

  return { get kind() { return current().kind; }, show, deliverOrder, resend, sendCode, retryDue };
}
