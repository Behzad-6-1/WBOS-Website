// POST /api/edgebox/request-code   { box, email }
// Emails a 6-digit code if this email may see this box. The reply is the same either way (no guessing).
const crypto = require('crypto');
const eb = require('../shared/edgebox');

module.exports = async function (context, req) {
    const ip = eb.clientIp(req);
    const ua = (req.headers || {})['user-agent'];
    try {
        const body = req.body || {};
        const box = eb.normaliseBox(body.box);
        const email = eb.normaliseEmail(body.email);
        if (!box) return eb.reply(context, 400, { error: 'Enter the box number from the plate, e.g. WBE000123.' });
        if (!email) return eb.reply(context, 400, { error: 'Enter a valid email address.' });

        if (await eb.tooManyFromIp(ip)) {
            await eb.log({ box, email, event: 'TooManyTries', ip, ua });
            return eb.reply(context, 429, { error: 'Too many requests. Please wait 15 minutes and try again.' });
        }

        const boxRow = await eb.findBox(box);
        const who = boxRow ? await eb.findAccess(email, boxRow) : null;
        if (!who) {
            await eb.log({ box, email, event: 'NotAuthorised', ip, ua });
            return eb.reply(context, 200, { message: eb.GENERIC_SENT });
        }

        const recent = await eb.query(
            `SELECT COUNT(*) AS n FROM edgebox_login_code_table WHERE Email = ? AND Created_UTC > UTC_TIMESTAMP() - INTERVAL 15 MINUTE`, [email]);
        if (Number(recent[0].n) >= eb.CODES_PER_EMAIL) {
            await eb.log({ box, email, type: who.type, personId: who.id, name: who.name, orgId: boxRow.Organisation_ID_Key, event: 'TooManyTries', ip, ua });
            // Only allowed people ever get here (codes are only counted for them), so saying it plainly gives nothing away.
            return eb.reply(context, 429, { error: eb.TOO_MANY_CODES });
        }

        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        await eb.query(
            `INSERT INTO edgebox_login_code_table (Email, Code_Hash, Person_Type, Person_ID_Key, Box_Number, Created_UTC, Expires_UTC, Attempts, Ip_Address)
             VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP() + INTERVAL ? MINUTE, 0, ?)`,
            [email, eb.hashCode(email, box, code), who.type, who.id, box, eb.CODE_MINUTES, ip]);
        await eb.sendCodeEmail(email, box, code);
        await eb.log({ box, email, type: who.type, personId: who.id, name: who.name, orgId: boxRow.Organisation_ID_Key, event: 'CodeSent', ip, ua });
        return eb.reply(context, 200, { message: eb.GENERIC_SENT });
    } catch (err) {
        context.log.error('edgebox request-code failed', err && err.message);
        return eb.reply(context, 500, { error: 'Something went wrong. Please try again in a minute.' });
    }
};
