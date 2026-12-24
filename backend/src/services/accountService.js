/**
 * Account primitives — password hashing, JWT issuing, and the boot-time seed of
 * the single account that owns the data.
 *
 * Sign-in credentials themselves live in the environment (see routes/auth.js).
 * Hashing survives here because the seeded row still needs a `password_hash`
 * and because the column is `NOT NULL`; nothing verifies against it.
 *
 * Passwords use bcryptjs (pure JS) rather than the native `bcrypt` binding: the
 * production image already compiles better-sqlite3, and a second native build
 * on Alpine is avoidable cost for no security difference.
 */

const crypto = require('crypto');

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const userRepo = require('../repositories/userRepo');

const BCRYPT_ROUNDS = 12;
const DEFAULT_JWT_SECRET = 'change-me-in-production';
const PLACEHOLDER_PASSWORD = 'change-me'; // from .env.example

/** Used outside production when JWT_SECRET is unset or the published default. */
const EPHEMERAL_JWT_SECRET = crypto.randomBytes(48).toString('hex');

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------

function hashPassword(plain) {
  return bcrypt.hashSync(plain, BCRYPT_ROUNDS);
}

function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/**
 * The key sessions are signed with.
 *
 * Mixes in the login credentials, so rotating AUTH_PASSWORD also ends every
 * session opened with the old one. Otherwise a leaked password would stay
 * useful for as long as JWT_EXPIRES_IN after being changed.
 */
function jwtSecret() {
  const configured = process.env.JWT_SECRET;
  const secret =
    configured && configured !== DEFAULT_JWT_SECRET ? configured : EPHEMERAL_JWT_SECRET;

  return crypto
    .createHmac('sha256', secret)
    .update(JSON.stringify([process.env.AUTH_USERNAME || 'admin', process.env.AUTH_PASSWORD || '']))
    .digest('hex');
}

/**
 * Issue a session for the account that owns the data.
 *
 * The payload carries `userId` so `requireAuth` can load the row and every
 * owner-scoped query downstream keeps working without knowing that there is
 * only ever one account.
 */
function issueToken(user) {
  const expiresIn = process.env.JWT_EXPIRES_IN || '24h';
  const token = jwt.sign({ userId: user.id, email: user.email }, jwtSecret(), {
    algorithm: 'HS256',
    expiresIn,
  });
  return { token, expiresIn };
}

// ---------------------------------------------------------------------------
// Boot-time seeding
// ---------------------------------------------------------------------------

/**
 * Seed the account that owns everything, named after `AUTH_USERNAME`.
 *
 * Its stored password is not what anyone signs in with — `routes/auth.js`
 * compares against the environment — so the row exists purely to satisfy the
 * `owner_id` foreign keys on `websites`, `scan_results` and `schedules`.
 *
 * @returns {object|null} the user row, or null when AUTH_USERNAME is unusable
 */
function seedSuperadmin() {
  const rawUsername = process.env.AUTH_USERNAME || 'admin';

  // `AUTH_USERNAME` is a bare name ("admin"), but the column is an email with a
  // UNIQUE constraint, so anything without an "@" gets a local domain.
  const email = normalizeEmail(
    rawUsername.includes('@') ? rawUsername : `${rawUsername}@local`
  );
  if (!email) return null;

  const existing = userRepo.findByEmail(email);
  if (existing) return existing;

  return userRepo.create({
    email,
    // Never the real password: nothing checks this column, so a hash of it here
    // would only give a leaked database something to crack.
    passwordHash: hashPassword(randomFillerPassword()),
    name: 'Administrator',
  });
}

/** A value for the unused, but NOT NULL, `password_hash` column. */
function randomFillerPassword() {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * Warn loudly about insecure configuration, and refuse to run in production
 * with a default signing secret or no password at all.
 */
function assertSecureConfig() {
  const isProduction = process.env.NODE_ENV === 'production';
  const secret = process.env.JWT_SECRET;

  if (!secret || secret === DEFAULT_JWT_SECRET) {
    const message =
      'JWT_SECRET is unset or still the default value. Generate one with: ' +
      'node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"';
    if (isProduction) {
      throw new Error(`Refusing to start in production — ${message}`);
    }
    console.warn(`⚠️  ${message}`);
  }

  if (!process.env.AUTH_PASSWORD) {
    const message = 'AUTH_PASSWORD is not set — nobody can sign in until it is.';
    if (isProduction) {
      throw new Error(`Refusing to start in production — ${message}`);
    }
    console.warn(`⚠️  ${message}`);
  } else if (process.env.AUTH_PASSWORD === PLACEHOLDER_PASSWORD) {
    const message = 'AUTH_PASSWORD is still the example value, which is public. Choose another.';
    if (isProduction) {
      throw new Error(`Refusing to start in production — ${message}`);
    }
    console.warn(`⚠️  ${message}`);
  }
}

module.exports = {
  BCRYPT_ROUNDS,
  DEFAULT_JWT_SECRET,
  hashPassword,
  normalizeEmail,
  jwtSecret,
  issueToken,
  seedSuperadmin,
  assertSecureConfig,
};
