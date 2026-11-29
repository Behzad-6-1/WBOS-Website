// POST /api/edgebox/document   { token, box, id }  ->  the file
// Only for a person allowed to see the box, a document attached to that box, and ticked "Show on QR lookup".
const eb = require('../shared/edgebox');

module.exports = async function (context, req) {
    const ip = eb.clientIp(req);
    const ua = (req.headers || {})['user-agent'];
    try {
        const body = req.body || {};
        const me = eb.readToken(body.token);
        if (!me) return eb.reply(context, 401, { error: 'Your sign-in has expired. Request a new code.', signedOut: true });
        const box = eb.normaliseBox(body.box);
        const id = Number(body.id);
        if (!box || !Number.isInteger(id) || id <= 0) return eb.reply(context, 400, { error: 'Bad request.' });

        if (await eb.tooManyFromIp(ip)) return eb.reply(context, 429, { error: 'Too many requests. Please wait 15 minutes and try again.' });

        const boxRow = await eb.findBox(box);
        const who = boxRow ? await eb.findAccess(me.email, boxRow) : null;
        if (!who) {
            await eb.log({ box, email: me.email, type: me.type, personId: me.id, event: 'NotAuthorised', ip, ua });
            return eb.reply(context, 403, { error: eb.NOT_AUTHORISED });
        }

        const rows = await eb.query(
            `SELECT d.Title, d.File_Name, d.Content_Type, d.Content
             FROM edgebox_box_document_table l JOIN edgebox_document_table d ON d.ID_Key = l.Document_ID_Key
             WHERE l.Box_ID_Key = ? AND d.ID_Key = ? AND d.Show_On_Lookup = 1 AND d.Deleted = 0`, [boxRow.ID_Key, id]);
        const doc = rows[0];
        if (!doc) return eb.reply(context, 404, { error: 'That document is not available.' });

        await eb.log({ box, email: me.email, type: who.type, personId: who.id, name: who.name, orgId: boxRow.Organisation_ID_Key, event: 'DrawingDownloaded', ip, ua });

        const safeName = String(doc.File_Name).replace(/[^\w.\- ()]/g, '_');
        context.res = {
            status: 200,
            isRaw: true,
            headers: {
                'Content-Type': doc.Content_Type || 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${safeName}"`,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff'
            },
            body: Buffer.isBuffer(doc.Content) ? doc.Content : Buffer.from(doc.Content)
        };
    } catch (err) {
        context.log.error('edgebox document failed', err && err.message);
        return eb.reply(context, 500, { error: 'Something went wrong. Please try again in a minute.' });
    }
};
