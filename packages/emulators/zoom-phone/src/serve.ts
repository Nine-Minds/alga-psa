import express, { type Router } from 'express';
import { audio, credentials, type ZoomPhoneCore } from './core';

export function wire(router: Router, core: ZoomPhoneCore) {
  router.get('/', (_req, res) => { res.json({ ok: true, emulator: 'zoom-phone' }); });
  router.post('/oauth/token', express.urlencoded({ extended: false }), (req, res) => {
    const auth = Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64');
    if (req.headers.authorization !== 'Basic ' + auth || req.body?.grant_type !== 'account_credentials'
        || req.body.account_id !== credentials.accountId) {
      res.status(400).json({ error: 'invalid_client' });
      return;
    }
    res.json({ access_token: core.issueToken(), token_type: 'bearer', expires_in: 3600 });
  });
  router.use((req, res, next) => {
    if (!core.authorized(req.headers.authorization)) res.sendStatus(401);
    else next();
  });
  router.get('/v2/phone/users', (req, res) => {
    const users = Array.from(core.users, ([extension_number, email]) => ({ extension_number, email }));
    const offset = Number(req.query.next_page_token ?? 0);
    const end = offset + Number(req.query.page_size ?? 30);
    res.json({ users: users.slice(offset, end), next_page_token: end < users.length ? String(end) : '' });
  });
  router.get('/v2/phone/call_element/:id', (req, res) => {
    const element = core.elements.get(req.params.id);
    if (element) res.json(element);
    else res.sendStatus(404);
  });
  router.get('/v2/phone/voice_mails/:id', (req, res) => {
    const voicemail = core.voicemails.get(req.params.id);
    if (voicemail) res.json(voicemail);
    else res.sendStatus(404);
  });
  router.get('/audio/:id', (_req, res) => { res.type('audio/wav').send(audio()); });
  // Zoom redirects transcript downloads to a JSON file.
  router.get('/transcript/:id', (req, res) => { res.redirect(302, `/files/transcript/${encodeURIComponent(req.params.id)}`); });
  router.get('/files/transcript/:id', (req, res) => {
    res.json({
      type: 'zoom_transcript', ver: 1, recording_id: req.params.id, account_id: credentials.accountId,
      timeline: [
        { text: 'Please call back.', raw_text: 'please call back', ts: '00:00:00.000', end_ts: '00:00:01.000',
          users: [], userId: '101', userIds: [], channelMark: 'L' },
        { text: 'Will do.', raw_text: 'will do', ts: '00:00:01.200', end_ts: '00:00:02.000',
          users: [], userIds: [], channelMark: 'R' },
      ],
    });
  });
}
