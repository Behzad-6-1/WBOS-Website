// Edge-Box QR lookup - shared logic for the api/edgebox-* functions.
// Plan: 00 Doc and designs/Features/Edge-Box/EDGE_BOX_PLAN.md (section 5).
//
// Rules (agreed with the owner):
//   * Person types box number + email -> a 6-digit code is emailed (from info@logixis.com.au) -> code -> box.
//   * Allowed: any active technician (all boxes); any active user of the box's organisation; the distributor linked
//     to that organisation (Contact / Accounts / Support email); a sales rep linked to it (once those tables exist).
//   * The reply to "send me a code" is ALWAYS the same, so nobody can test which emails or boxes exist.
//   * Only serial-tracked parts and documents ticked "Show on QR lookup" are ever sent to the browser.
//   * Every request is logged in edgebox_lookup_log_table.
//
// Azure settings (website -> Environment variables), never in the repo:
//   EDGEBOX_DB_HOST, EDGEBOX_DB_USER (edgebox_lookup), EDGEBOX_DB_PASSWORD, EDGEBOX_DB_NAME (live_db)
//   EDGEBOX_SECRET   long random text: signs the 30-minute sign-in token and hashes the emailed codes
//   SMTP_USER / SMTP_PASSWORD   (already used by the contact form)   EDGEBOX_MAIL_FROM (default info@logixis.com.au)

const crypto = require('crypto');

const CODE_MINUTES = 10;        // a code is valid for 10 minutes
const CODE_TRIES = 5;           // wrong tries before the code is cancelled
const CODES_PER_EMAIL = 5;      // codes per email per 15 minutes (was 3 - too tight for a technician on site, 2026-12-01)
const REQUESTS_PER_IP = 20;     // requests per IP per 15 minutes (all steps together)
const TOKEN_MINUTES = 30;       // signed in for 30 minutes after a correct code

const GENERIC_SENT = 'If this email is allowed to see this box, a 6-digit code has been sent to it. It is valid for 10 minutes.';
const NOT_AUTHORISED = 'Not authorised.';
// Shown only to people who ARE allowed (codes are only counted for them), so it gives nothing away to others.
const TOO_MANY_CODES = 'Too many codes have been requested for this email. Please use the last code you received, or wait 15 minutes and try again.';

// ---------------------------------------------------------------- database (swappable for local tests)

let queryImpl = null;

function setQuery(fn) { queryImpl = fn; }

async function query(sql, params = []) {
    if (!queryImpl) {
        const mysql = require('mysql2/promise');
        const pool = mysql.createPool({
            host: process.env.EDGEBOX_DB_HOST,
            user: process.env.EDGEBOX_DB_USER,
            password: process.env.EDGEBOX_DB_PASSWORD,
            database: process.env.EDGEBOX_DB_NAME || 'live_db',
            ssl: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
            connectionLimit: 4,
            timezone: 'Z',
            dateStrings: false
        });
        queryImpl = async (s, p) => { const [rows] = await pool.query(s, p); return rows; };
    }
    return queryImpl(sql, params);
}

// ---------------------------------------------------------------- small helpers

function normaliseBox(input) {
    if (!input) return null;
    let s = String(input).trim().toUpperCase().replace(/\s+/g, '');
    if (s.startsWith('WBE')) s = s.slice(3);
    if (!/^\d{1,6}$/.test(s)) return null;
    return 'WBE' + s.padStart(6, '0');
}

function normaliseEmail(input) {
    const e = String(input || '').trim().toLowerCase();
    return e.length > 3 && e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

function clientIp(req) {
    const h = req.headers || {};
    const fwd = h['x-forwarded-for'] || h['x-client-ip'] || '';
    return String(fwd).split(',')[0].trim().replace(/:\d+$/, '').slice(0, 64) || null;
}

function secret() {
    const s = process.env.EDGEBOX_SECRET;
    if (!s || s.length < 24) throw new Error('EDGEBOX_SECRET is not set (needs 24+ characters).');
    return s;
}

function hashCode(email, box, code) {
    return crypto.createHmac('sha256', secret()).update(`${email}|${box}|${code}`).digest('hex');
}

const b64 = s => Buffer.from(s).toString('base64url');

function signToken(payload) {
    const body = b64(JSON.stringify({ ...payload, exp: Date.now() + TOKEN_MINUTES * 60000 }));
    const sig = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
    return `${body}.${sig}`;
}

function readToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [body, sig] = token.split('.');
    const good = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
    if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
    try {
        const p = JSON.parse(Buffer.from(body, 'base64url').toString());
        return p.exp > Date.now() ? p : null;
    } catch { return null; }
}

function reply(context, status, body, extraHeaders) {
    context.res = {
        status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(extraHeaders || {}) },
        body: JSON.stringify(body)
    };
}

async function log(entry) {
    try {
        await query(
            `INSERT INTO edgebox_lookup_log_table
             (Box_Number, Email_Entered, Person_Type, Person_ID_Key, Person_Name, Organisation_ID_Key, Event, Ip_Address, User_Agent, Created_UTC)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
            [entry.box || null, entry.email ? entry.email.slice(0, 200) : null, entry.type || 'Unknown', entry.personId || null,
             entry.name ? entry.name.slice(0, 150) : null, entry.orgId || null, entry.event, entry.ip || null,
             entry.ua ? String(entry.ua).slice(0, 300) : null]);
    } catch { /* never let logging break a lookup */ }
}

async function tooManyFromIp(ip) {
    if (!ip) return false;
    const rows = await query(
        `SELECT COUNT(*) AS n FROM edgebox_lookup_log_table WHERE Ip_Address = ? AND Created_UTC > UTC_TIMESTAMP() - INTERVAL 15 MINUTE`, [ip]);
    return Number(rows[0].n) >= REQUESTS_PER_IP;
}

// ---------------------------------------------------------------- the box and who may see it

async function findBox(boxNumber) {
    const rows = await query(
        `SELECT ID_Key, Box_Number, Organisation_ID_Key, Site_ID_Key, Status FROM edgebox_table WHERE Box_Number = ?`, [boxNumber]);
    return rows[0] || null;
}

const fullName = r => [r.Name, r.Surname].filter(Boolean).join(' ').trim() || null;

/**
 * Who this email is for this box, or null. The widest access wins:
 * technician (all boxes) > user of the box's organisation > its distributor > its sales rep.
 */
async function findAccess(email, box) {
    const tech = await query(
        `SELECT ID_Key, Technician_ID, Name, Surname FROM site_technician_table
         WHERE LOWER(TRIM(Email)) = ? AND Active = 1 AND Deleted = 0 LIMIT 1`, [email]);
    if (tech[0]) return { type: 'Technician', id: tech[0].ID_Key, number: tech[0].Technician_ID, name: fullName(tech[0]) };

    const orgId = box && box.Organisation_ID_Key;
    if (!orgId) return null; // box still in the workshop: technicians only

    const user = await query(
        `SELECT ID_Key, Name, Surname FROM organisation_user_table
         WHERE LOWER(TRIM(Email)) = ? AND Organisation_ID_Key = ? AND Active = 1 AND Deleted = 0 LIMIT 1`, [email, orgId]);
    if (user[0]) return { type: 'OrgUser', id: user[0].ID_Key, name: fullName(user[0]) };

    const dist = await query(
        `SELECT d.ID_Key, d.Distributor_Name FROM distributor_table d
         JOIN distributor_org_link_table l ON l.Distributor_ID_Key = d.ID_Key
         WHERE l.Organisation_ID_Key = ? AND l.Active = 1 AND l.Deleted = 0 AND d.Active = 1 AND d.Deleted = 0
           AND (LOWER(TRIM(d.Contact_Email)) = ? OR LOWER(TRIM(d.Accounts_Email)) = ? OR LOWER(TRIM(d.Support_Email)) = ?)
         LIMIT 1`, [orgId, email, email, email]);
    if (dist[0]) return { type: 'Distributor', id: dist[0].ID_Key, name: dist[0].Distributor_Name };

    // Sales reps: their tables don't exist yet (Master User plan section 5). Until they do, this quietly finds nobody.
    try {
        const rep = await query(
            `SELECT r.ID_Key, r.Name, r.Surname FROM sales_rep_table r
             JOIN sales_rep_org_link_table l ON l.Sales_Rep_ID_Key = r.ID_Key
             WHERE l.Organisation_ID_Key = ? AND l.Active = 1 AND l.Deleted = 0 AND r.Active = 1 AND r.Deleted = 0
               AND LOWER(TRIM(r.Email)) = ? LIMIT 1`, [orgId, email]);
        if (rep[0]) return { type: 'SalesRep', id: rep[0].ID_Key, name: fullName(rep[0]) };
    } catch { /* tables not there yet, or no permission */ }

    return null;
}

// ---------------------------------------------------------------- notes
// Technicians, distributors and sales reps may read and add notes. Customers (OrgUser) never see them.
// (Master / Edge-Box builder accounts add and read notes in Master User.)

const NOTE_TYPES = ['Technician', 'Distributor', 'SalesRep'];
const canUseNotes = who => !!who && NOTE_TYPES.includes(who.type);

async function listNotes(boxId) {
    const rows = await query(
        `SELECT ID_Key, Author_Type, Author_Number, Author_Name, Source, Note, Created_UTC
         FROM edgebox_note_table WHERE Box_ID_Key = ? ORDER BY ID_Key DESC LIMIT 200`, [boxId]);
    return rows.map(n => ({
        id: Number(n.ID_Key), type: n.Author_Type, number: n.Author_Number != null ? Number(n.Author_Number) : null,
        name: n.Author_Name, source: n.Source, note: n.Note,
        at: utcIso(n.Created_UTC)
    }));
}

/** DATETIME stored as UTC -> ISO string (mysql2 gives a Date with timezone 'Z'; plain text 'yyyy-mm-dd hh:mm:ss' also accepted). */
function utcIso(v) {
    if (v instanceof Date) return v.toISOString();
    const s = String(v).trim().replace(' ', 'T');
    return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z').toISOString();
}

// ---------------------------------------------------------------- email

async function sendCodeEmail(to, box, code) {
    if (module.exports.sendMailImpl) return module.exports.sendMailImpl(to, box, code); // local tests
    const nodemailer = require('nodemailer');
    const t = nodemailer.createTransport({
        host: 'smtp.office365.com', port: 587, secure: false,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
    });
    const from = process.env.EDGEBOX_MAIL_FROM || 'info@logixis.com.au';
    await t.sendMail({
        from: `"Logixis Edge-Box" <${from}>`,
        to,
        subject: `Your Edge-Box code: ${code}`,
        text: `Your code to view Edge-Box ${box} is ${code}\n\nIt is valid for 10 minutes. If you didn't ask for it, ignore this email.\n\nLogixis - www.logixis.com.au`,
        html: `<div style="font-family:Arial,sans-serif;max-width:520px">
                 <h2 style="color:#1f2d3d">Edge-Box ${box}</h2>
                 <p>Your code is:</p>
                 <p style="font-size:30px;font-weight:bold;letter-spacing:6px;margin:8px 0">${code}</p>
                 <p>It is valid for <strong>10 minutes</strong>. If you didn't ask for it, you can ignore this email.</p>
                 <p style="color:#888;font-size:12px">Logixis &middot; <a href="https://www.logixis.com.au">www.logixis.com.au</a></p>
               </div>`
    });
}

module.exports = {
    CODE_MINUTES, CODE_TRIES, CODES_PER_EMAIL, GENERIC_SENT, NOT_AUTHORISED, TOO_MANY_CODES,
    setQuery, query, normaliseBox, normaliseEmail, clientIp, hashCode, signToken, readToken, reply, log,
    tooManyFromIp, findBox, findAccess, canUseNotes, listNotes, sendCodeEmail, sendMailImpl: null
};
