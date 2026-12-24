require('dotenv').config();

const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');

// Initialize DB (runs schema migrations on import), then seed the account that
// owns the data and run the ownership migration.
require('./db');
const { bootstrap } = require('./bootstrap');

bootstrap();

const websitesRouter = require('./routes/websites');
const scansRouter = require('./routes/scans');
const uploadRouter = require('./routes/upload');
const databaseRouter = require('./routes/database');
const groupsRouter = require('./routes/groups');
const settingsRouter = require('./routes/settings');
const authRouter = require('./routes/auth');
const schedulesRouter = require('./routes/schedules');

const { requireAuth } = require('./middleware/auth');
const { authLimiter, apiLimiter } = require('./middleware/rateLimit');
const { getLLMInfo } = require('./services/llmService');
const { resolveScraperProvider } = require('./services/scraper');
const scheduler = require('./services/scheduler');

const app = express();
const PORT = process.env.PORT || 3001;

// Behind one reverse proxy (Railway's, or Caddy in docker-compose.yml), so the
// client IP the rate limiter keys on comes from X-Forwarded-For rather than the
// socket.
app.set('trust proxy', 1);

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
app.use(
  helmet({
    // The session token is in localStorage, so injected script is the whole
    // game: only this origin's own bundle may run. Reports are written by a
    // model reading third-party pages, so images are same-origin too — a remote
    // one in a report would tell its host who read it, and when.
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"], // index.html and style props
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        // helmet's default would break the plain-HTTP (DOMAIN=:80) deployment
        // by rewriting every asset URL to https.
        upgradeInsecureRequests: null,
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);

// The frontend is served from this same origin (through Vite's proxy in
// development), so no browser needs a cross-origin grant. APP_URL opens it up
// for a split deployment.
app.use(
  cors({
    origin: process.env.APP_URL || false,
  })
);

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Public — no token required
app.use('/api/auth', authLimiter, express.json({ limit: '10kb' }), authRouter);

// Health check is public so Railway's healthcheck works without a token. The LLM
// base URL is left out for that reason: it can name an internal host.
app.get('/api/health', (req, res) => {
  const llm = getLLMInfo();
  const scraper = resolveScraperProvider();
  res.json({
    status: 'ok',
    llmProvider: llm.provider,
    llmModel: llm.model,
    scraperMethod: scraper,
    schedulerEnabled: scheduler.isEnabled(),
  });
});

// Protected — all routes below require a valid JWT. The body is parsed last, so
// nobody can make the server buffer 10 MB of JSON without signing in first.
const authenticated = [requireAuth, apiLimiter, express.json({ limit: '10mb' })];

app.use('/api/websites', ...authenticated, websitesRouter);
app.use('/api/scans', ...authenticated, scansRouter);
app.use('/api/schedules', ...authenticated, schedulesRouter);
app.use('/api/upload', ...authenticated, uploadRouter);
app.use('/api/database', ...authenticated, databaseRouter);
app.use('/api/groups', ...authenticated, groupsRouter);
app.use('/api/settings', ...authenticated, settingsRouter);

// Website-specific scans shortcut
app.use('/api/websites/:websiteId/scans', ...authenticated, (req, res, next) => {
  req.url = `/website/${req.params.websiteId}`;
  scansRouter(req, res, next);
});

// ---------------------------------------------------------------------------
// Serve built React frontend in production
// (Dockerfile copies frontend/dist → /app/public inside the container)
// ---------------------------------------------------------------------------
if (process.env.NODE_ENV === 'production') {
  const distPath = path.join(__dirname, '../public');
  app.use(express.static(distPath));
  // SPA fallback — let React Router handle all non-API routes
  app.get('*', (req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

// ---------------------------------------------------------------------------
// Global error handler
// ---------------------------------------------------------------------------
app.use((err, req, res, next) => {
  // multer reports a rejected upload without a status of its own.
  const status =
    err.status || err.statusCode ||
    (err.code === 'LIMIT_FILE_SIZE' ? 413 : err.name === 'MulterError' ? 400 : 500);

  // Expected, actionable failures (an unconfigured gateway, a rejected upload)
  // are not incidents — only log a stack for the ones we did not anticipate.
  if (status >= 500) console.error(err);
  else console.warn(`${status} ${req.method} ${req.originalUrl}: ${err.message}`);

  // An unanticipated error's message can name files, SQL or upstream hosts. It is
  // in the log; the client is told only that something failed.
  const expected = status < 500 || err.status || err.statusCode;
  res.status(status).json({ error: (expected && err.message) || 'Internal server error' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    const llm = getLLMInfo();
    const scraperLabels = {
      firecrawl: 'Firecrawl API',
      brave: 'Brave Search API',
      serper: 'Serper Search API',
      direct: 'Direct (axios+parse5)',
    };
    const scraper = scraperLabels[resolveScraperProvider()];

    console.log(`\n🚀 Website Monitor backend running on http://localhost:${PORT}`);
    console.log(`   LLM provider : ${llm.provider}`);
    console.log(`   LLM model    : ${llm.model}`);
    console.log(`   LLM base URL : ${llm.baseUrl}`);
    console.log(`   Scraper      : ${scraper}`);
    console.log(`   Email        : ${require('./services/mailer').isConfigured() ? 'SMTP configured' : 'not configured (logging only)'}`);

    scheduler.start();
    console.log('');
  });
}

module.exports = app;
