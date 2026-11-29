// POST /api/edgebox/verify-code   { box, email, code }  ->  { token } (30 minutes)
const crypto = require('crypto');
const eb = require('../shared/edgebox');

module.exports = async function (context, req) {
    const ip = eb.clientIp(req);
    const ua = (req.headers || {})['user-agent'];
    try {
        const body = req.body || {};
        const box = eb.normaliseBox(body.box);
        const email = eb.normaliseEmail(body.email);
        const code = String(body.code || '').replace(/\s+/g, '');
        if (!box || !email || !/^\d{6}$/.test(code)) return eb.reply(context, 400, { error: 'Enter the 6-digit code from the email.' });

        if (await eb.tooManyFromIp(ip)) {
            await eb.log({ box, email, event: 'TooManyTries', ip, ua });
            return eb.reply(context, 429, { error: 'Too many requests. Please wait 15 minutes and try again.' });
        }

        // Newest unused code for this email + box.
        const rows = await eb.query(
            `SELECT ID_Key, Code_Hash, Person_Type, Person_ID_Key, Attempts, (Expires_UTC > UTC_TIMESTAMP()) AS Live
             FROM edgebox_login_code_table WHERE Email = ? AND Box_Number = ? AND Used_UTC IS NULL
             ORDER BY ID_Key DESC LIMIT 1`, [email, box]);
        const row = rows[0];
        if (!row || !Number(row.Live) || row.Attempts >= eb.CODE_TRIES) {
            await eb.log({ box, email, event: 'CodeExpired', ip, ua });
            return eb.reply(context, 400, { error: 'That code has expired or was used up. Request a new code.' });
        }

        const given = Buffer.from(eb.hashCode(email, box, code));
        const stored = Buffer.from(String(row.Code_Hash));
        if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
            await eb.query(`UPDATE edgebox_login_code_table SET Attempts = Attempts + 1 WHERE ID_Key = ?`, [row.ID_Key]);
            await eb.log({ box, email, type: row.Person_Type, personId: row.Person_ID_Key, event: 'CodeWrong', ip, ua });
            const left = eb.CODE_TRIES - row.Attempts - 1;
            return eb.reply(context, 400, { error: left > 0 ? `That code isn't right. ${left} tr${left === 1 ? 'y' : 'ies'} left.` : 'Too many wrong codes. Request a new code.' });
        }

        await eb.query(`UPDATE edgebox_login_code_table SET Used_UTC = UTC_TIMESTAMP() WHERE ID_Key = ?`, [row.ID_Key]);
        // The token says who you are; every box is still checked again when it is opened.
        const token = eb.signToken({ email, type: row.Person_Type, id: row.Person_ID_Key });
        return eb.reply(context, 200, { token, minutes: 30 });
    } catch (err) {
        context.log.error('edgebox verify-code failed', err && err.message);
        return eb.reply(context, 500, { error: 'Something went wrong. Please try again in a minute.' });
    }
};
