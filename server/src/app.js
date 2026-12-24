const { createDispatcher } = require('./http/dispatch');

/**
 * Express adapter. Deliberately thin: all behaviour lives in http/dispatch.js (tested). Needs `npm install` (express).
 * NOT exercised in the development sandbox - verified by `npm run smoke` on your machine / the deployed service.
 */
function createApp({ express, auth, store, config, agency, staff, activity, attendance, tasks, chat, documents, email, onError }) {
  const { dispatch } = createDispatcher({ auth, store, config, agency, staff, activity, attendance, tasks, chat, documents, email, onError });
  const app = express();
  app.disable('x-powered-by');
  app.set('json escape',true);
  app.use('/api',(req,res,next)=>{
    res.set('Cache-Control','private, no-store');
    res.set('Permissions-Policy','camera=(), microphone=(), geolocation=()');
    next();
  });
  app.set('trust proxy', 1);                                   // Render terminates TLS and forwards x-forwarded-proto / client ip
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' });
    if (config.production) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });
  app.use('/api/documents/upload', express.json({ limit: '12mb' }));                                  // 8 MB file as base64
  app.use('/api/agency',express.json({limit:'24mb'}));
  app.use(['/api/activity', '/api/attendance', '/api/tasks'], express.json({ limit: '5mb' }));      // a batch of changes is larger than a login request
  app.use(express.json({ limit: '100kb' }));
  app.use((err, _req, res, next) => (err && err.type ? res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Invalid request body.' } }) : next(err)));
  app.all('/api/*', async (req, res) => {
    const out = await dispatch({ method: req.method, path: req.path, headers: req.headers, body: req.body, query: req.query, ip: req.ip });
    if (out.html) return res.status(out.status).set({ ...(out.headers || {}), 'Content-Type': 'text/html; charset=utf-8' }).send(out.html);
    if (out.file) {      // a file download: always an attachment, type fixed by the server (never guessed by the browser), never cached
      const safe = out.file.name.replace(/[^\w.\- ]+/g, '_');
      return res.status(out.status).set({ 'Content-Type': out.file.mime, 'Content-Disposition': `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(out.file.name)}`, 'Cache-Control': 'private, no-store', 'Content-Length': String(out.file.buffer.length) }).send(out.file.buffer);
    }
    res.status(out.status).set(out.headers || {}).json(out.body);
  });
  app.use((_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found.' } }));
  return app;
}
module.exports = { createApp };
