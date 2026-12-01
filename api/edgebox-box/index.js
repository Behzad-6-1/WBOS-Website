// POST /api/edgebox/box   { token, box }
// Box details for a signed-in person who may see this box: serial-tracked parts only, and documents ticked
// "Show on QR lookup" only (owner's rules). Nothing else about the box is sent.
const eb = require('../shared/edgebox');

module.exports = async function (context, req) {
    const ip = eb.clientIp(req);
    const ua = (req.headers || {})['user-agent'];
    try {
        const body = req.body || {};
        const me = eb.readToken(body.token);
        if (!me) return eb.reply(context, 401, { error: 'Your sign-in has expired. Request a new code.', signedOut: true });
        const box = eb.normaliseBox(body.box);
        if (!box) return eb.reply(context, 400, { error: 'Enter the box number from the plate, e.g. WBE000123.' });

        if (await eb.tooManyFromIp(ip)) return eb.reply(context, 429, { error: 'Too many requests. Please wait 15 minutes and try again.' });

        const boxRow = await eb.findBox(box);
        const who = boxRow ? await eb.findAccess(me.email, boxRow) : null;
        if (!who) {
            await eb.log({ box, email: me.email, type: me.type, personId: me.id, event: 'NotAuthorised', ip, ua });
            return eb.reply(context, 403, { error: eb.NOT_AUTHORISED });
        }

        const [orgRows, siteRows, parts, docs] = await Promise.all([
            boxRow.Organisation_ID_Key
                ? eb.query(`SELECT Organisation_Name FROM organisation_table WHERE ID_Key = ?`, [boxRow.Organisation_ID_Key]) : [],
            boxRow.Site_ID_Key
                ? eb.query(`SELECT Site_Name FROM organisation_site_table WHERE ID_Key = ?`, [boxRow.Site_ID_Key]) : [],
            // Serial-tracked parts ONLY (terminals, lugs, wire... are never sent).
            eb.query(
                `SELECT s.Stock_Code, s.Name, s.Make, s.Model, i.Serial_Number
                 FROM edgebox_item_table i JOIN edgebox_stock_item_table s ON s.ID_Key = i.Stock_Item_ID_Key
                 WHERE i.Box_ID_Key = ? AND s.Requires_Serial = 1 AND i.Serial_Number IS NOT NULL
                 ORDER BY s.Stock_Code, i.Serial_Number`, [boxRow.ID_Key]),
            // Documents ticked "Show on QR lookup" ONLY - details, not the file.
            eb.query(
                `SELECT d.ID_Key, d.Title, d.Doc_Type, d.Revision, d.File_Name, d.Size_Bytes
                 FROM edgebox_box_document_table l JOIN edgebox_document_table d ON d.ID_Key = l.Document_ID_Key
                 WHERE l.Box_ID_Key = ? AND d.Show_On_Lookup = 1 AND d.Deleted = 0
                 ORDER BY d.Doc_Type, d.Title`, [boxRow.ID_Key])
        ]);

        // Notes: technicians, distributors and sales reps only - never sent to customers.
        const notes = eb.canUseNotes(who) ? await eb.listNotes(boxRow.ID_Key) : null;

        await eb.log({ box, email: me.email, type: who.type, personId: who.id, name: who.name, orgId: boxRow.Organisation_ID_Key, event: 'Viewed', ip, ua });

        return eb.reply(context, 200, {
            box: boxRow.Box_Number,
            status: boxRow.Status,
            organisation: orgRows[0] ? orgRows[0].Organisation_Name : null,
            site: siteRows[0] ? siteRows[0].Site_Name : null,
            viewer: { name: who.name, type: who.type },
            parts: parts.map(p => ({ code: p.Stock_Code, name: p.Name, make: p.Make, model: p.Model, serial: p.Serial_Number })),
            documents: docs.map(d => ({ id: d.ID_Key, title: d.Title, type: d.Doc_Type, revision: d.Revision, fileName: d.File_Name, size: Number(d.Size_Bytes) })),
            canNote: notes !== null,
            notes: notes || []
        });
    } catch (err) {
        context.log.error('edgebox box failed', err && err.message);
        return eb.reply(context, 500, { error: 'Something went wrong. Please try again in a minute.' });
    }
};
