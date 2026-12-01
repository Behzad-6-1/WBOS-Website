// POST /api/edgebox/add-note   { token, box, note }  ->  { notes }
// Technicians, distributors and sales reps who may see this box can add a note. Customers cannot.
// Each note records date/time (UTC) and who wrote it (type, ID, number, name, email). Notes are never changed.
const eb = require('../shared/edgebox');

const MAX_NOTE = 2000;

module.exports = async function (context, req) {
    const ip = eb.clientIp(req);
    const ua = (req.headers || {})['user-agent'];
    try {
        const body = req.body || {};
        const me = eb.readToken(body.token);
        if (!me) return eb.reply(context, 401, { error: 'Your sign-in has expired. Request a new code.', signedOut: true });
        const box = eb.normaliseBox(body.box);
        const note = String(body.note || '').replace(/\r\n/g, '\n').trim();
        if (!box) return eb.reply(context, 400, { error: 'Bad request.' });
        if (!note) return eb.reply(context, 400, { error: 'Type a note first.' });
        if (note.length > MAX_NOTE) return eb.reply(context, 400, { error: `A note can be at most ${MAX_NOTE} characters.` });

        if (await eb.tooManyFromIp(ip)) return eb.reply(context, 429, { error: 'Too many requests. Please wait 15 minutes and try again.' });

        const boxRow = await eb.findBox(box);
        const who = boxRow ? await eb.findAccess(me.email, boxRow) : null;
        if (!eb.canUseNotes(who)) {
            await eb.log({ box, email: me.email, type: who ? who.type : me.type, personId: who ? who.id : me.id, event: 'NotAuthorised', ip, ua });
            return eb.reply(context, 403, { error: eb.NOT_AUTHORISED });
        }

        await eb.query(
            `INSERT INTO edgebox_note_table
             (Box_ID_Key, Author_Type, Author_ID_Key, Author_Number, Author_Name, Author_Email, Source, Note, Created_UTC, Ip_Address)
             VALUES (?, ?, ?, ?, ?, ?, 'Website', ?, UTC_TIMESTAMP(), ?)`,
            [boxRow.ID_Key, who.type, who.id, who.number != null ? Number(who.number) : null,
             (who.name || me.email).slice(0, 150), me.email, note, ip]);
        await eb.log({ box, email: me.email, type: who.type, personId: who.id, name: who.name, orgId: boxRow.Organisation_ID_Key, event: 'NoteAdded', ip, ua });

        return eb.reply(context, 200, { notes: await eb.listNotes(boxRow.ID_Key) });
    } catch (err) {
        context.log.error('edgebox add-note failed', err && err.message);
        return eb.reply(context, 500, { error: 'Something went wrong. Please try again in a minute.' });
    }
};
