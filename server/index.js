import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import pg from 'pg';
import QRCode from 'qrcode';
import { createCertificatesPdf } from './certificate-pdf.js';
import { createTrainingResultsPdf, createTrainingResultsXlsx } from './certificate-results-export.js';
import { createPowerpointDiagnostics } from './powerpoint-diagnostics.js';
import { consolidateParticipants, groupPerformedQuizIds, groupQuizAverage, latestRecord, matchingParticipantProfiles, participantIdentityKey } from './participant-consolidation.js';
import { normalizeTrainingGroupGrading, weightedGlobalScore } from './training-group-grading.js';
import { certificateScoreSnapshot } from './certificate-score.js';

const { Pool } = pg;
const scrypt = promisify(crypto.scrypt);
const port = Number(process.env.PORT || 3000);
const publicDir = process.env.PUBLIC_DIR || path.resolve('public');
const cookieSecure = String(process.env.COOKIE_SECURE || 'false').toLowerCase() === 'true';
const setupToken = process.env.SETUP_TOKEN || '';
const maxInstructors = Math.max(1, Math.min(50, Number(process.env.MAX_INSTRUCTORS || 5)));
let privacyNoticeVersion = process.env.PRIVACY_NOTICE_VERSION || '2026-09-04-v1';
let dataProcessingNoticeVersion = process.env.DATA_PROCESSING_NOTICE_VERSION || 'not-configured-v1';
const maxLogoBytes = 2 * 1024 * 1024;
const maxQuestionImageBytes = 4 * 1024 * 1024;
const maxPrivacyDocumentBytes = 5 * 1024 * 1024;

const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  max: 10,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000
});

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const fail = (status, message) => { throw new HttpError(status, message); };
// PostgreSQL accepts canonical UUIDs independently of their RFC version bits.
// The demo catalogue uses deterministic UUIDs, so validate the canonical shape
// here and let the database type perform the final validation.
const isUuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
const requiredText = (value, label, max = 500) => {
  const normalized = String(value || '').trim();
  if (!normalized) fail(400, `${label} requis.`);
  if (normalized.length > max) fail(400, `${label} trop long.`);
  return normalized;
};
const assertUuid = (value, label = 'Identifiant') => {
  if (!isUuid(value)) fail(400, `${label} invalide.`);
  return value;
};

function logoPayload(body) {
  const encoded = String(body?.data_base64 || '').replace(/\s+/g, '');
  if (!encoded || encoded.length > Math.ceil(maxLogoBytes * 4 / 3) + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    fail(400, 'Fichier de logo invalide.');
  }
  const data = Buffer.from(encoded, 'base64');
  if (!data.length || data.length > maxLogoBytes) fail(400, 'Le logo doit peser au maximum 2 Mo.');
  const isPng = data.length > 24 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isJpeg = data.length > 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (!isPng && !isJpeg) fail(400, 'Utilisez uniquement un logo PNG ou JPEG valide.');
  const mimeType = isPng ? 'image/png' : 'image/jpeg';
  if (body?.mime_type && body.mime_type !== mimeType) fail(400, 'Le type du fichier ne correspond pas à son contenu.');
  const rawName = path.basename(String(body?.file_name || 'logo')).replace(/[\r\n]/g, '').slice(0, 200);
  return { data, mimeType, fileName: rawName || 'logo' };
}
function questionImagePayload(body) {
  const encoded = String(body?.data_base64 || '').replace(/\s+/g, '');
  if (!encoded || encoded.length > Math.ceil(maxQuestionImageBytes * 4 / 3) + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    fail(400, 'Fichier image invalide.');
  }
  const data = Buffer.from(encoded, 'base64');
  if (!data.length || data.length > maxQuestionImageBytes) fail(400, 'L’image doit peser au maximum 4 Mo.');
  const isPng = data.length > 24 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isJpeg = data.length > 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (!isPng && !isJpeg) fail(400, 'Utilisez uniquement une image PNG ou JPEG valide.');
  const mimeType = isPng ? 'image/png' : 'image/jpeg';
  if (body?.mime_type && body.mime_type !== mimeType) fail(400, 'Le type du fichier ne correspond pas à son contenu.');
  const rawName = path.basename(String(body?.file_name || 'question-image')).replace(/[\r\n]/g, '').slice(0, 200);
  return { data, mimeType, fileName: rawName || 'question-image' };
}
function privacyDocumentPayload(body, documentType) {
  const isPolicy = documentType === 'privacy_policy';
  const label = isPolicy ? 'politique de confidentialité' : 'notice relative au traitement des données';
  const defaultName = isPolicy ? 'privacy-policy.pdf' : 'data-processing-notice.pdf';
  const encoded = String(body?.data_base64 || '').replace(/\s+/g, '');
  if (!encoded || encoded.length > Math.ceil(maxPrivacyDocumentBytes * 4 / 3) + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    fail(400, `Fichier de ${label} invalide.`);
  }
  const data = Buffer.from(encoded, 'base64');
  if (!data.length || data.length > maxPrivacyDocumentBytes) fail(400, `La ${label} doit peser au maximum 5 Mo.`);
  if (data.length < 5 || data.subarray(0, 5).toString('ascii') !== '%PDF-') fail(400, 'Utilisez uniquement un fichier PDF valide.');
  const rawName = path.basename(String(body?.file_name || defaultName)).replace(/[\r\n]/g, '').slice(0, 200);
  return { data, mimeType: 'application/pdf', fileName: rawName || defaultName };
}
async function currentPrivacyDocumentVersions(client = pool) {
  const result = await client.query(
    `SELECT policy.sha256 AS privacy_policy_version,
            processing.sha256 AS data_processing_notice_version
     FROM organization_settings os
     LEFT JOIN branding_assets policy ON policy.id=os.privacy_policy_asset_id
     LEFT JOIN branding_assets processing ON processing.id=os.data_processing_notice_asset_id
     WHERE os.id=1`
  );
  if (result.rows[0]?.privacy_policy_version) privacyNoticeVersion = result.rows[0].privacy_policy_version;
  if (result.rows[0]?.data_processing_notice_version) dataProcessingNoticeVersion = result.rows[0].data_processing_notice_version;
  return {
    privacy_policy: privacyNoticeVersion,
    data_processing_notice: dataProcessingNoticeVersion
  };
}
function privacyAcknowledgementsValid(user, versions) {
  return Boolean(
    user?.data_processing_informed_at && user?.privacy_policy_acknowledged_at
    && (user.privacy_policy_version || user.privacy_notice_version) === versions.privacy_policy
    && user.data_processing_notice_version === versions.data_processing_notice
  );
}
async function recordPrivacyAcknowledgements(client, userId, versions) {
  await client.query(
    `UPDATE app_users SET data_processing_informed_at=now(),privacy_policy_acknowledged_at=now(),
       privacy_notice_version=$2,privacy_policy_version=$2,data_processing_notice_version=$3
     WHERE id=$1`,
    [userId, versions.privacy_policy, versions.data_processing_notice]
  );
  await client.query(
    `INSERT INTO privacy_acknowledgements(user_id,document_type,document_version,acknowledged_at)
     VALUES($1,'privacy_policy',$2,now()),($1,'data_processing_notice',$3,now())
     ON CONFLICT(user_id,document_type,document_version) DO NOTHING`,
    [userId, versions.privacy_policy, versions.data_processing_notice]
  );
}
const tokenHash = token => crypto.createHash('sha256').update(token).digest('hex');
const participantAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const answerLabels = 'ABCDEF';
const cookieOptions = maxAge => ({
  httpOnly: true,
  secure: cookieSecure,
  sameSite: 'strict',
  path: '/',
  maxAge
});

async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 12) {
    fail(400, 'Le mot de passe doit contenir au moins 12 caractères.');
  }
  if (password.length > 200) fail(400, 'Mot de passe trop long.');
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${Buffer.from(derived).toString('hex')}`;
}

async function verifyPassword(password, stored) {
  try {
    const [algorithm, n, r, p, saltHex, hashHex] = String(stored || '').split('$');
    if (algorithm !== 'scrypt') return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = Buffer.from(await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length, {
      N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024
    }));
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function safeTokenMatch(received, expected) {
  const a = Buffer.from(String(received || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

async function issueSession(res, userId, kind) {
  const raw = crypto.randomBytes(32).toString('base64url');
  const hours = kind === 'staff' ? 8 : 5 * 24;
  await pool.query(
    `INSERT INTO auth_sessions(token_hash,user_id,kind,expires_at)
     VALUES($1,$2,$3,now()+($4 || ' hours')::interval)`,
    [tokenHash(raw), userId, kind, String(hours)]
  );
  const cookieName = kind === 'staff' ? 'quiz_staff' : 'quiz_learner';
  res.cookie(cookieName, raw, cookieOptions(hours * 60 * 60 * 1000));
}

async function findSession(req, kind) {
  const cookieName = kind === 'staff' ? 'quiz_staff' : 'quiz_learner';
  const raw = req.cookies?.[cookieName];
  if (!raw) return null;
  const result = await pool.query(
    `SELECT u.id,u.email,u.participant_code,u.first_name,u.last_name,u.role,
      u.data_processing_informed_at,u.privacy_policy_acknowledged_at,u.privacy_notice_version,
      u.privacy_policy_version,u.data_processing_notice_version,u.podium_alias,u.podium_opt_in,u.podium_preference_set_at,
      s.id AS auth_session_id
     FROM auth_sessions s JOIN app_users u ON u.id=s.user_id
     WHERE s.token_hash=$1 AND s.kind=$2 AND s.expires_at>now() AND u.archived_at IS NULL`,
    [tokenHash(raw), kind]
  );
  return result.rows[0] || null;
}

function normalizeParticipantCode(value) {
  const compact = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^TS(?:[A-Z0-9]{4}|[A-Z0-9]{8})$/.test(compact)) fail(400, 'Code personnel invalide.');
  return compact.length === 6
    ? `TS-${compact.slice(2)}`
    : `TS-${compact.slice(2, 6)}-${compact.slice(6)}`;
}

async function generateParticipantCode(client = pool) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const bytes = crypto.randomBytes(4);
    const randomPart = Array.from(bytes, byte => participantAlphabet[byte % participantAlphabet.length]).join('');
    const code = `TS-${randomPart}`;
    const existing = await client.query('SELECT 1 FROM app_users WHERE participant_code=$1', [code]);
    if (!existing.rows[0]) return code;
  }
  throw new Error('Impossible de générer un code personnel unique.');
}

async function generateExamCode(client = pool) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const bytes = crypto.randomBytes(8);
    const code = Array.from(bytes, byte => participantAlphabet[byte % participantAlphabet.length]).join('');
    const existing = await client.query('SELECT 1 FROM final_exams WHERE code=$1', [code]);
    if (!existing.rows[0]) return code;
  }
  throw new Error('Impossible de générer un code d’examen unique.');
}

function normalizePodiumAlias(value, required = false) {
  const alias = String(value || '').trim().replace(/\s+/g, ' ');
  if (!alias) {
    if (required) fail(400, 'Choisissez un pseudonyme pour apparaître dans le classement.');
    return null;
  }
  if (alias.length < 2 || alias.length > 40) fail(400, 'Le pseudonyme doit contenir entre 2 et 40 caractères.');
  if (/^Joueur-[A-F0-9]{6}$/i.test(alias)) fail(400, 'Choisissez un pseudonyme personnel.');
  return alias;
}

function requirePrivacyAcknowledgements(body, status = 400) {
  if (body?.data_processing_informed !== true) fail(status, 'Confirmez avoir pris connaissance de la notice relative au traitement de vos données personnelles.');
  if (body?.privacy_policy_acknowledged !== true) fail(status, 'Confirmez avoir pris connaissance de la politique de confidentialité.');
}

const requireStaff = asyncRoute(async (req, _res, next) => {
  const user = await findSession(req, 'staff');
  if (!user || !['instructor', 'superadmin'].includes(user.role)) fail(401, 'Connexion instructeur requise.');
  req.user = user;
  next();
});

const requireSuperadmin = asyncRoute(async (req, _res, next) => {
  const user = await findSession(req, 'staff');
  if (!user || user.role !== 'superadmin') fail(403, 'Accès réservé au superadministrateur.');
  req.user = user;
  next();
});

function auditIpHash(req) {
  const salt = setupToken || 'ts-quiz-audit';
  return crypto.createHash('sha256').update(`${salt}:${req.ip || ''}`).digest('hex').slice(0, 16);
}

async function writeAudit({ req, actor = req?.user || null, action, entityType = null, entityId = null, summary, outcome = 'success', metadata = {} }) {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ts-quiz-audit-retention'))");
    await client.query(
      `INSERT INTO audit_logs(actor_user_id,actor_role,action,entity_type,entity_id,summary,outcome,metadata,ip_hash)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
      [actor?.id || null, actor?.role || null, action, entityType, entityId, summary, outcome, JSON.stringify(metadata || {}), req ? auditIpHash(req) : null]
    );
    await client.query(
      `DELETE FROM audit_logs WHERE id IN (
         SELECT id FROM audit_logs ORDER BY created_at DESC,id DESC OFFSET 300
       )`
    );
    await client.query('COMMIT');
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => undefined);
    console.error('[audit]', error.message);
  } finally {
    client?.release();
  }
}

function auditDescriptor(req) {
  const pathName = String(req.originalUrl || req.path).split('?')[0];
  const entityId = pathName.match(/[0-9a-f]{8}-[0-9a-f-]{27,}/i)?.[0] || null;
  const rules = [
    [/^\/api\/auth\/login$/, 'staff.login', 'authentication', 'Connexion au panneau du personnel'],
    [/^\/api\/auth\/logout$/, 'staff.logout', 'authentication', 'Déconnexion du panneau du personnel'],
    [/^\/api\/superadmin\/instructors(?:\/|$)/, 'instructor.manage', 'instructor', 'Gestion d’un compte instructeur'],
    [/^\/api\/themes(?:\/|$)/, 'catalog.theme', 'theme', 'Modification d’un thème'],
    [/^\/api\/(?:quizzes\/[^/]+\/)?questions(?:\/|$)/, 'catalog.question', 'question', 'Modification d’une question'],
    [/^\/api\/options(?:\/|$)/, 'catalog.option', 'answer_option', 'Modification d’une proposition'],
    [/^\/api\/training-groups(?:\/|$)/, 'training_group.manage', 'training_group', 'Modification d’un groupe de formation'],
    [/^\/api\/live-sessions(?:\/|$)/, 'live_session.manage', 'live_session', 'Modification d’une session live'],
    [/^\/api\/live-participants(?:\/|$)/, 'live_participant.manage', 'session_participant', 'Modification d’un stagiaire de session'],
    [/^\/api\/participants(?:\/|$)/, 'participant.manage', 'participant', 'Modification d’un stagiaire'],
    [/^\/api\/final-exams(?:\/|$)/, 'final_exam.manage', 'final_exam', 'Modification d’un examen final'],
    [/^\/api\/final-exam-questions(?:\/|$)/, 'final_exam.question', 'final_exam_question', 'Modification d’une question d’examen'],
    [/^\/api\/practical-experiences(?:\/|$)/, 'experience.manage', 'practical_experience', 'Modification d’une expérience pratique'],
    [/^\/api\/certificates(?:\/|$)/, 'certificate.manage', 'certificate', 'Modification d’un certificat'],
    [/^\/api\/completion-attestations(?:\/|$)/, 'completion_attestation.manage', 'completion_attestation_batch', 'Gestion des documents de fin de formation'],
    [/^\/api\/archives(?:\/|$)/, 'archive.manage', 'archive', 'Modification des archives'],
    [/^\/api\/branding(?:\/|$)/, 'branding.manage', 'branding', 'Modification de l’identité visuelle']
  ];
  const match = rules.find(([pattern]) => pattern.test(pathName));
  if (!match) return { action: 'staff.change', entityType: null, entityId, summary: `${req.method} ${pathName}` };
  return { action: match[1], entityType: match[2], entityId, summary: match[3] };
}

const requireLearner = asyncRoute(async (req, _res, next) => {
  const user = await findSession(req, 'learner');
  if (!user || user.role !== 'learner') fail(401, 'Session du stagiaire expirée. Rejoignez à nouveau le quiz.');
  req.user = user;
  next();
});

async function withTransaction(handler) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await handler(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function closeExpiredQuestions() {
  const candidate = await pool.query(
    `SELECT 1 FROM live_sessions
     WHERE status='live' AND current_question_id IS NOT NULL
       AND question_ends_at IS NOT NULL AND question_ends_at<=now()
     LIMIT 1`
  );
  if (!candidate.rows[0]) return;
  await withTransaction(async client => {
    const expired = await client.query(
      `SELECT ls.id,ls.current_question_id,ls.quiz_id FROM live_sessions ls
       WHERE status='live' AND current_question_id IS NOT NULL
         AND question_ends_at IS NOT NULL AND question_ends_at<=now()
       FOR UPDATE`
    );
    for (const session of expired.rows) {
      await client.query(
        `INSERT INTO live_answers(session_id,question_id,participant_id,option_id)
         SELECT d.session_id,d.question_id,d.participant_id,d.option_id
         FROM live_answer_drafts d
         JOIN session_participants sp ON sp.id=d.participant_id AND sp.status='joined'
         LEFT JOIN live_answer_submissions las
           ON las.session_id=d.session_id AND las.question_id=d.question_id AND las.participant_id=d.participant_id
         WHERE d.session_id=$1 AND d.question_id=$2 AND las.id IS NULL
         ON CONFLICT DO NOTHING`,
        [session.id, session.current_question_id]
      );
      await client.query(
        `INSERT INTO live_answer_submissions(session_id,question_id,participant_id,is_correct,points_earned)
         SELECT $1,$2,sp.id,
           NOT EXISTS (
             SELECT 1 FROM answer_options correct_option
             WHERE correct_option.question_id=$2 AND correct_option.is_correct
               AND NOT EXISTS (
                 SELECT 1 FROM live_answer_drafts d
                 WHERE d.session_id=$1 AND d.question_id=$2
                   AND d.participant_id=sp.id AND d.option_id=correct_option.id
               )
           )
           AND NOT EXISTS (
             SELECT 1 FROM live_answer_drafts d
             JOIN answer_options selected_option ON selected_option.id=d.option_id
             WHERE d.session_id=$1 AND d.question_id=$2
               AND d.participant_id=sp.id AND NOT selected_option.is_correct
           ),
           CASE WHEN qz.partial_credit_enabled THEN
             COALESCE((
               SELECT count(*) FILTER (WHERE selected_option.is_correct)::numeric /
                 NULLIF((SELECT count(*) FROM answer_options WHERE question_id=$2 AND is_correct),0)
               FROM live_answer_drafts d
               JOIN answer_options selected_option ON selected_option.id=d.option_id
               WHERE d.session_id=$1 AND d.question_id=$2 AND d.participant_id=sp.id
             ),0)
           ELSE CASE WHEN NOT EXISTS (
             SELECT 1 FROM answer_options correct_option
             WHERE correct_option.question_id=$2 AND correct_option.is_correct
               AND NOT EXISTS (
                 SELECT 1 FROM live_answer_drafts d
                 WHERE d.session_id=$1 AND d.question_id=$2
                   AND d.participant_id=sp.id AND d.option_id=correct_option.id
               )
           ) AND NOT EXISTS (
             SELECT 1 FROM live_answer_drafts d
             JOIN answer_options selected_option ON selected_option.id=d.option_id
             WHERE d.session_id=$1 AND d.question_id=$2
               AND d.participant_id=sp.id AND NOT selected_option.is_correct
           ) THEN 1 ELSE 0 END END
         FROM session_participants sp
         JOIN quizzes qz ON qz.id=$3
         WHERE sp.session_id=$1 AND sp.status='joined'
           AND EXISTS (
             SELECT 1 FROM live_answer_drafts d
             WHERE d.session_id=$1 AND d.question_id=$2 AND d.participant_id=sp.id
           )
         ON CONFLICT(session_id,question_id,participant_id) DO NOTHING`,
        [session.id, session.current_question_id, session.quiz_id]
      );
      await client.query(
        'DELETE FROM live_answer_drafts WHERE session_id=$1 AND question_id=$2',
        [session.id, session.current_question_id]
      );
      await client.query(
        "UPDATE live_sessions SET status='polling' WHERE id=$1 AND status='live'",
        [session.id]
      );
    }
  });
}

function staffScope(user, startIndex = 1) {
  return user.role === 'superadmin'
    ? { clause: '', values: [] }
    : { clause: ` WHERE instructor_id=$${startIndex}`, values: [user.id] };
}

const app = express();
const powerpointDiagnostics = createPowerpointDiagnostics({ pool, salt:setupToken });
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(helmet({
  hsts: false,
  frameguard: false,
  crossOriginOpenerPolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://appsforoffice.microsoft.com'],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: [
        "'self'",
        'https://*.office.com',
        'https://*.office.net',
        'https://*.officeapps.live.com',
        'https://*.microsoft365.com',
        'https://*.sharepoint.com'
      ],
      upgradeInsecureRequests: null
    }
  }
}));
app.use(cookieParser());
const standardJsonParser = express.json({ limit: '100kb' });
const logoJsonParser = express.json({ limit: '3mb' });
const questionImageJsonParser = express.json({ limit: '6mb' });
const privacyDocumentJsonParser = express.json({ limit: '8mb' });
app.use((req, res, next) => {
  const parser = req.method === 'PUT' && req.path === '/api/branding/logo'
    ? logoJsonParser
    : req.method === 'POST' && req.path === '/api/completion-attestations/batches'
      ? logoJsonParser
    : req.method === 'PUT' && /^\/api\/questions\/[^/]+\/image$/.test(req.path)
      ? questionImageJsonParser
    : req.method === 'PUT' && ['/api/privacy-policy', '/api/data-processing-notice'].includes(req.path)
      ? privacyDocumentJsonParser
      : standardJsonParser;
  parser(req, res, next);
});

app.use('/api', (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin) return next();
  try {
    const expectedHost = req.get('x-forwarded-host') || req.get('host');
    if (new URL(origin).host !== expectedHost) fail(403, 'Origine de la requête refusée.');
  } catch (error) {
    return next(error);
  }
  next();
});

// Observe PowerPoint calls without storing session codes, answers or full IP addresses.
app.use(powerpointDiagnostics.middleware);

// Central business audit. Request bodies are deliberately excluded so that
// passwords, answer content and session tokens can never reach the journal.
app.use('/api', (req, res, next) => {
  const shouldTrackMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  res.on('finish', () => {
    if (res.locals.skipAudit) return;
    const staffAction = req.user && ['instructor', 'superadmin'].includes(req.user.role);
    const pathName = String(req.originalUrl || req.path).split('?')[0];
    const authenticationAction = ['/api/auth/login', '/api/auth/logout', '/api/setup'].includes(pathName);
    if (!shouldTrackMethod || (!staffAction && !authenticationAction)) return;
    const descriptor = res.locals.audit || auditDescriptor(req);
    void writeAudit({
      req,
      actor: req.user || null,
      action: descriptor.action,
      entityType: descriptor.entityType,
      entityId: descriptor.entityId,
      summary: descriptor.summary,
      outcome: res.statusCode < 400 ? 'success' : 'failure',
      metadata: { method: req.method, path: pathName, status: res.statusCode, ...(descriptor.metadata || {}) }
    });
  });
  next();
});

const sensitiveLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false });
const joinLimiter = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false });
const presentationLimiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false });
const presentationDiagnosticLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false });

app.post('/api/presentation/diagnostics', presentationDiagnosticLimiter, asyncRoute(async (req, res) => {
  res.locals.skipAudit = true;
  const result = await powerpointDiagnostics.ingestClientEvents(req);
  res.status(202).json(result);
}));

app.get('/api/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ status: 'ok' });
}));

app.get('/api/branding', asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT os.logo_asset_id,os.privacy_policy_asset_id,os.data_processing_notice_asset_id,os.updated_at,
            logo.file_name AS logo_file_name,logo.mime_type AS logo_mime_type,logo.sha256 AS logo_sha256,
            policy.file_name AS policy_file_name,policy.sha256 AS policy_sha256,
            processing.file_name AS processing_file_name,processing.sha256 AS processing_sha256
     FROM organization_settings os
     LEFT JOIN branding_assets logo ON logo.id=os.logo_asset_id
     LEFT JOIN branding_assets policy ON policy.id=os.privacy_policy_asset_id
     LEFT JOIN branding_assets processing ON processing.id=os.data_processing_notice_asset_id
     WHERE os.id=1`
  );
  const branding = result.rows[0] || {};
  res.set('Cache-Control', 'no-store').json({
    has_logo: Boolean(branding.logo_asset_id),
    file_name: branding.logo_file_name || null,
    mime_type: branding.logo_mime_type || null,
    updated_at: branding.updated_at || null,
    logo_url: `/api/branding/logo?v=${encodeURIComponent(branding.logo_sha256 || 'default')}`,
    has_privacy_policy: Boolean(branding.privacy_policy_asset_id),
    privacy_policy_file_name: branding.policy_file_name || null,
    privacy_policy_updated_at: branding.updated_at || null,
    privacy_policy_url: `/api/privacy-policy.pdf?v=${encodeURIComponent(branding.policy_sha256 || privacyNoticeVersion)}`,
    has_data_processing_notice: Boolean(branding.data_processing_notice_asset_id),
    data_processing_notice_file_name: branding.processing_file_name || null,
    data_processing_notice_updated_at: branding.updated_at || null,
    data_processing_notice_url: `/api/data-processing-notice.pdf?v=${encodeURIComponent(branding.processing_sha256 || dataProcessingNoticeVersion)}`
  });
}));

app.get('/api/branding/logo', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT ba.data,ba.mime_type,ba.sha256 FROM organization_settings os
     JOIN branding_assets ba ON ba.id=os.logo_asset_id WHERE os.id=1`
  );
  const logo = result.rows[0];
  if (!logo) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="24" fill="#005477"/><text x="64" y="79" text-anchor="middle" font-family="Arial,sans-serif" font-size="48" font-weight="700" fill="#8ad6d9">TS</text></svg>';
    return res.set({ 'Cache-Control': 'public, max-age=3600', 'Content-Type': 'image/svg+xml; charset=utf-8' }).send(svg);
  }
  const etag = `"${logo.sha256}"`;
  if (req.get('if-none-match') === etag) return res.status(304).end();
  res.set({
    'Cache-Control': 'public, max-age=3600',
    'Content-Type': logo.mime_type,
    'Content-Length': String(logo.data.length),
    ETag: etag
  }).send(logo.data);
}));

app.put('/api/branding/logo', requireStaff, sensitiveLimiter, asyncRoute(async (req, res) => {
  if (req.user.role !== 'superadmin') fail(403, 'Seul le superadministrateur peut modifier le logo global.');
  const logo = logoPayload(req.body);
  const sha256 = crypto.createHash('sha256').update(logo.data).digest('hex');
  const saved = await withTransaction(async client => {
    const asset = await client.query(
      `INSERT INTO branding_assets(sha256,mime_type,file_name,data,created_by)
       VALUES($1,$2,$3,$4,$5) ON CONFLICT(sha256) DO UPDATE SET file_name=EXCLUDED.file_name RETURNING id`,
      [sha256, logo.mimeType, logo.fileName, logo.data, req.user.id]
    );
    await client.query(
      `INSERT INTO organization_settings(id,logo_asset_id,updated_by,updated_at) VALUES(1,$1,$2,now())
       ON CONFLICT(id) DO UPDATE SET logo_asset_id=EXCLUDED.logo_asset_id,updated_by=EXCLUDED.updated_by,updated_at=now()`,
      [asset.rows[0].id, req.user.id]
    );
    return asset.rows[0];
  });
  res.json({ ...saved, logo_url: `/api/branding/logo?v=${sha256}` });
}));

app.delete('/api/branding/logo', requireStaff, sensitiveLimiter, asyncRoute(async (req, res) => {
  if (req.user.role !== 'superadmin') fail(403, 'Seul le superadministrateur peut supprimer le logo global.');
  await pool.query('UPDATE organization_settings SET logo_asset_id=NULL,updated_by=$1,updated_at=now() WHERE id=1', [req.user.id]);
  res.status(204).end();
}));

async function sendPrivacyDocument(req, res, documentType) {
  const isPolicy = documentType === 'privacy_policy';
  const settingsColumn = isPolicy ? 'privacy_policy_asset_id' : 'data_processing_notice_asset_id';
  const defaultName = isPolicy ? 'privacy-policy.pdf' : 'data-processing-notice.pdf';
  const result = await pool.query(
    `SELECT ba.data,ba.sha256,ba.file_name FROM organization_settings os
     JOIN branding_assets ba ON ba.id=os.${settingsColumn} WHERE os.id=1`
  );
  const document = result.rows[0];
  if (!document) {
    if (isPolicy) return res.redirect(302, '/privacy-policy.pdf');
    fail(404, 'La notice relative au traitement des données n’a pas encore été publiée.');
  }
  const etag = `"${document.sha256}"`;
  if (req.get('if-none-match') === etag) return res.status(304).end();
  res.set({
    'Cache-Control': 'no-cache',
    'Content-Type': 'application/pdf',
    'Content-Length': String(document.data.length),
    ETag: etag,
    'Content-Disposition': `inline; filename="${String(document.file_name || defaultName).replace(/["\r\n]/g, '')}"`
  }).send(document.data);
}

async function savePrivacyDocument(req, res, documentType) {
  if (req.user.role !== 'superadmin') fail(403, 'Seul le superadministrateur peut modifier les documents de confidentialité.');
  const isPolicy = documentType === 'privacy_policy';
  const settingsColumn = isPolicy ? 'privacy_policy_asset_id' : 'data_processing_notice_asset_id';
  const url = isPolicy ? '/api/privacy-policy.pdf' : '/api/data-processing-notice.pdf';
  const document = privacyDocumentPayload(req.body, documentType);
  const sha256 = crypto.createHash('sha256').update(document.data).digest('hex');
  const saved = await withTransaction(async client => {
    const asset = await client.query(
      `INSERT INTO branding_assets(sha256,mime_type,file_name,data,created_by)
       VALUES($1,$2,$3,$4,$5) ON CONFLICT(sha256) DO UPDATE SET file_name=EXCLUDED.file_name RETURNING id,sha256,file_name`,
      [sha256, document.mimeType, document.fileName, document.data, req.user.id]
    );
    await client.query(
      `INSERT INTO organization_settings(id,${settingsColumn},updated_by,updated_at) VALUES(1,$1,$2,now())
       ON CONFLICT(id) DO UPDATE SET ${settingsColumn}=EXCLUDED.${settingsColumn},updated_by=EXCLUDED.updated_by,updated_at=now()`,
      [asset.rows[0].id, req.user.id]
    );
    await client.query(
      `INSERT INTO privacy_document_versions(document_type,asset_id,version,file_name,published_by)
       VALUES($1,$2,$3,$4,$5) ON CONFLICT(document_type,version) DO NOTHING`,
      [documentType, asset.rows[0].id, sha256, document.fileName, req.user.id]
    );
    return asset.rows[0];
  });
  if (isPolicy) privacyNoticeVersion = sha256;
  else dataProcessingNoticeVersion = sha256;
  res.locals.audit = {
    action: `privacy_document.${isPolicy ? 'policy' : 'processing_notice'}_published`,
    entityType: 'privacy_document', entityId: saved.id,
    summary: `${isPolicy ? 'Politique de confidentialité' : 'Notice relative au traitement des données'} publiée`,
    metadata: { document_type: documentType, version: sha256, file_name: document.fileName }
  };
  res.json({ ...saved, document_type: documentType, version: sha256, url: `${url}?v=${sha256}` });
}

app.get('/api/privacy-policy.pdf', asyncRoute((req, res) => sendPrivacyDocument(req, res, 'privacy_policy')));
app.get('/api/data-processing-notice.pdf', asyncRoute((req, res) => sendPrivacyDocument(req, res, 'data_processing_notice')));

app.put('/api/privacy-policy', requireStaff, sensitiveLimiter, asyncRoute(async (req, res) => {
  await savePrivacyDocument(req, res, 'privacy_policy');
}));

app.put('/api/data-processing-notice', requireStaff, sensitiveLimiter, asyncRoute(async (req, res) => {
  await savePrivacyDocument(req, res, 'data_processing_notice');
}));

app.get('/api/setup/status', asyncRoute(async (_req, res) => {
  const result = await pool.query("SELECT count(*)::integer AS count FROM app_users WHERE role IN ('instructor','superadmin') AND password_hash IS NOT NULL");
  res.json({ required: result.rows[0].count === 0 });
}));

app.post('/api/setup', sensitiveLimiter, asyncRoute(async (req, res) => {
  if (!setupToken || !safeTokenMatch(req.body?.token, setupToken)) fail(403, 'Jeton d’installation invalide.');
  const email = requiredText(req.body?.email, 'Adresse e-mail', 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Adresse e-mail invalide.');
  const firstName = requiredText(req.body?.first_name, 'Prénom', 100);
  const lastName = requiredText(req.body?.last_name, 'Nom', 100);
  const passwordHash = await hashPassword(req.body?.password);
  const user = await withTransaction(async client => {
    await client.query('LOCK TABLE app_users IN SHARE ROW EXCLUSIVE MODE');
    const count = await client.query("SELECT count(*)::integer AS count FROM app_users WHERE role IN ('instructor','superadmin') AND password_hash IS NOT NULL");
    if (count.rows[0].count > 0) fail(409, 'Le compte administrateur existe déjà.');
    const created = await client.query(
      `INSERT INTO app_users(email,first_name,last_name,role,password_hash)
       VALUES($1,$2,$3,'superadmin',$4)
       ON CONFLICT(email) DO UPDATE SET
         first_name=EXCLUDED.first_name,
         last_name=EXCLUDED.last_name,
         role='superadmin',
         password_hash=EXCLUDED.password_hash
       RETURNING id,email,first_name,last_name,role`,
      [email, firstName, lastName, passwordHash]
    );
    return created.rows[0];
  });
  req.user = user;
  res.locals.audit = { action: 'superadmin.setup', entityType: 'superadmin', entityId: user.id, summary: 'Création du compte superadministrateur initial' };
  await issueSession(res, user.id, 'staff');
  res.status(201).json({ user });
}));

app.post('/api/auth/login', sensitiveLimiter, asyncRoute(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const result = await pool.query(
    `SELECT id,email,first_name,last_name,role,password_hash FROM app_users
     WHERE email=$1 AND role IN ('instructor','superadmin') AND archived_at IS NULL`,
    [email]
  );
  const user = result.rows[0];
  if (!user || !(await verifyPassword(password, user.password_hash))) fail(401, 'Adresse e-mail ou mot de passe incorrect.');
  await pool.query('DELETE FROM auth_sessions WHERE expires_at<=now()');
  await pool.query('UPDATE app_users SET last_login_at=now() WHERE id=$1', [user.id]);
  req.user = user;
  await issueSession(res, user.id, 'staff');
  delete user.password_hash;
  res.json({ user });
}));

app.post('/api/auth/logout', asyncRoute(async (req, res) => {
  const raw = req.cookies?.quiz_staff;
  req.user = await findSession(req, 'staff');
  if (raw) await pool.query('DELETE FROM auth_sessions WHERE token_hash=$1', [tokenHash(raw)]);
  res.clearCookie('quiz_staff', { path: '/', sameSite: 'strict', secure: cookieSecure });
  res.status(204).end();
}));

app.get('/api/auth/me', requireStaff, (req, res) => res.json({ user: req.user }));
app.get('/api/instructor/profile', requireStaff, (req, res) => res.json(req.user));

app.get('/api/superadmin/instructors', requireSuperadmin, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT id,email,first_name,last_name,role,created_at,last_login_at,archived_at
     FROM app_users WHERE role='instructor'
     ORDER BY archived_at NULLS FIRST,last_name,first_name,email`
  );
  const activeCount = result.rows.filter(item => !item.archived_at).length;
  res.set('Cache-Control', 'no-store').json({ instructors: result.rows, active_count: activeCount, maximum: maxInstructors });
}));

app.post('/api/superadmin/instructors', requireSuperadmin, sensitiveLimiter, asyncRoute(async (req, res) => {
  const email = requiredText(req.body?.email, 'Adresse e-mail', 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Adresse e-mail invalide.');
  const firstName = requiredText(req.body?.first_name, 'Prénom', 100);
  const lastName = requiredText(req.body?.last_name, 'Nom', 100);
  const passwordHash = await hashPassword(req.body?.password);
  const created = await withTransaction(async client => {
    await client.query("LOCK TABLE app_users IN SHARE ROW EXCLUSIVE MODE");
    const count = await client.query("SELECT count(*)::integer AS count FROM app_users WHERE role='instructor' AND archived_at IS NULL");
    if (count.rows[0].count >= maxInstructors) fail(409, `La limite de ${maxInstructors} instructeurs actifs est atteinte.`);
    const existing = await client.query('SELECT id FROM app_users WHERE lower(email)=lower($1)', [email]);
    if (existing.rows[0]) fail(409, 'Cette adresse e-mail est déjà utilisée.');
    const result = await client.query(
      `INSERT INTO app_users(email,first_name,last_name,role,password_hash)
       VALUES($1,$2,$3,'instructor',$4)
       RETURNING id,email,first_name,last_name,role,created_at,last_login_at,archived_at`,
      [email, firstName, lastName, passwordHash]
    );
    return result.rows[0];
  });
  res.locals.audit = {
    action: 'instructor.create', entityType: 'instructor', entityId: created.id,
    summary: `Création du compte instructeur ${created.first_name} ${created.last_name}`,
    metadata: { email: created.email }
  };
  res.status(201).json(created);
}));

app.patch('/api/superadmin/instructors/:id/status', requireSuperadmin, sensitiveLimiter, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Instructeur');
  const active = req.body?.active;
  if (typeof active !== 'boolean') fail(400, 'État du compte invalide.');
  const updated = await withTransaction(async client => {
    const current = await client.query("SELECT id,email,first_name,last_name,archived_at FROM app_users WHERE id=$1 AND role='instructor' FOR UPDATE", [id]);
    const instructor = current.rows[0];
    if (!instructor) fail(404, 'Compte instructeur introuvable.');
    if (active && instructor.archived_at) {
      const count = await client.query("SELECT count(*)::integer AS count FROM app_users WHERE role='instructor' AND archived_at IS NULL");
      if (count.rows[0].count >= maxInstructors) fail(409, `La limite de ${maxInstructors} instructeurs actifs est atteinte.`);
    }
    const result = await client.query(
      `UPDATE app_users SET archived_at=CASE WHEN $2::boolean THEN NULL ELSE now() END,
       archived_by=CASE WHEN $2::boolean THEN NULL ELSE $3 END
       WHERE id=$1 RETURNING id,email,first_name,last_name,role,created_at,last_login_at,archived_at`,
      [id, active, req.user.id]
    );
    if (!active) await client.query('DELETE FROM auth_sessions WHERE user_id=$1', [id]);
    return result.rows[0];
  });
  res.locals.audit = {
    action: active ? 'instructor.enable' : 'instructor.disable', entityType: 'instructor', entityId: id,
    summary: `${active ? 'Réactivation' : 'Désactivation'} du compte instructeur ${updated.first_name} ${updated.last_name}`,
    metadata: { email: updated.email }
  };
  res.json(updated);
}));

app.post('/api/superadmin/instructors/:id/reset-password', requireSuperadmin, sensitiveLimiter, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Instructeur');
  const passwordHash = await hashPassword(req.body?.password);
  const result = await withTransaction(async client => {
    const updated = await client.query(
      `UPDATE app_users SET password_hash=$2 WHERE id=$1 AND role='instructor'
       RETURNING id,email,first_name,last_name`,
      [id, passwordHash]
    );
    if (!updated.rows[0]) fail(404, 'Compte instructeur introuvable.');
    await client.query('DELETE FROM auth_sessions WHERE user_id=$1', [id]);
    return updated.rows[0];
  });
  res.locals.audit = {
    action: 'instructor.password_reset', entityType: 'instructor', entityId: id,
    summary: `Réinitialisation du mot de passe de ${result.first_name} ${result.last_name}`,
    metadata: { email: result.email }
  };
  res.status(204).end();
}));

app.get('/api/superadmin/privacy-documents', requireSuperadmin, asyncRoute(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query?.page, 10) || 1);
  const pageSize = 25;
  const offset = (page - 1) * pageSize;
  const [currentResult, versionsResult, acknowledgementsResult, countResult] = await Promise.all([
    pool.query(
      `SELECT policy.sha256 AS privacy_policy_version,policy.file_name AS privacy_policy_file_name,
              policy.created_at AS privacy_policy_published_at,
              processing.sha256 AS data_processing_notice_version,processing.file_name AS data_processing_notice_file_name,
              processing.created_at AS data_processing_notice_published_at
       FROM organization_settings os
       LEFT JOIN branding_assets policy ON policy.id=os.privacy_policy_asset_id
       LEFT JOIN branding_assets processing ON processing.id=os.data_processing_notice_asset_id
       WHERE os.id=1`
    ),
    pool.query(
      `SELECT version.id,version.document_type,version.version,version.file_name,version.published_at,
              concat_ws(' ',publisher.first_name,publisher.last_name) AS published_by_name
       FROM privacy_document_versions version
       LEFT JOIN app_users publisher ON publisher.id=version.published_by
       ORDER BY version.published_at DESC,version.document_type`
    ),
    pool.query(
      `SELECT acknowledgement.id,acknowledgement.document_type,acknowledgement.document_version,
              acknowledgement.acknowledged_at,u.id AS user_id,u.first_name,u.last_name,u.participant_code
       FROM privacy_acknowledgements acknowledgement
       JOIN app_users u ON u.id=acknowledgement.user_id
       ORDER BY acknowledgement.acknowledged_at DESC,acknowledgement.id DESC
       LIMIT $1 OFFSET $2`,
      [pageSize, offset]
    ),
    pool.query('SELECT count(*)::integer AS total FROM privacy_acknowledgements')
  ]);
  const current = currentResult.rows[0] || {};
  if (!current.privacy_policy_version) {
    current.privacy_policy_version = privacyNoticeVersion;
    current.privacy_policy_file_name = 'privacy-policy.pdf (version intégrée)';
    current.privacy_policy_builtin = true;
  }
  res.set('Cache-Control', 'no-store').json({
    current,
    versions: versionsResult.rows,
    acknowledgements: acknowledgementsResult.rows,
    page,
    page_size: pageSize,
    total: countResult.rows[0].total
  });
}));

app.get('/api/superadmin/audit-logs', requireSuperadmin, asyncRoute(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query?.page, 10) || 1);
  const pageSize = 25;
  const offset = (page - 1) * pageSize;
  const search = String(req.query?.search || '').trim().slice(0, 100);
  const dateFrom = String(req.query?.date_from || '').trim();
  const dateTo = String(req.query?.date_to || '').trim();
  const values = [];
  const clauses = [];
  if (search) {
    values.push(`%${search}%`);
    clauses.push(`(al.summary ILIKE $${values.length} OR al.action ILIKE $${values.length} OR concat_ws(' ',u.first_name,u.last_name,u.email) ILIKE $${values.length})`);
  }
  if (dateFrom) {
    const parsed = new Date(dateFrom);
    if (Number.isNaN(parsed.getTime())) fail(400, 'Date de début invalide.');
    values.push(parsed.toISOString());
    clauses.push(`al.created_at >= $${values.length}::timestamptz`);
  }
  if (dateTo) {
    const parsed = new Date(dateTo);
    if (Number.isNaN(parsed.getTime())) fail(400, 'Date de fin invalide.');
    values.push(parsed.toISOString());
    clauses.push(`al.created_at < $${values.length}::timestamptz`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const count = await pool.query(`SELECT count(*)::integer AS count FROM audit_logs al LEFT JOIN app_users u ON u.id=al.actor_user_id ${where}`, values);
  values.push(pageSize, offset);
  const rows = await pool.query(
    `SELECT al.id,al.actor_role,al.action,al.entity_type,al.entity_id,al.summary,al.outcome,al.metadata,al.created_at,
      concat_ws(' ',u.first_name,u.last_name) AS actor_name,u.email AS actor_email
     FROM audit_logs al LEFT JOIN app_users u ON u.id=al.actor_user_id
     ${where} ORDER BY al.created_at DESC,al.id DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  res.set('Cache-Control', 'no-store').json({ items: rows.rows, page, page_size: pageSize, total: count.rows[0].count });
}));

app.get('/api/superadmin/powerpoint-diagnostics', requireSuperadmin, asyncRoute(async (req, res) => {
  const result = await powerpointDiagnostics.report(req.query?.hours);
  res.set('Cache-Control', 'no-store').json(result);
}));

app.delete('/api/superadmin/audit-logs', requireSuperadmin, asyncRoute(async (req, res) => {
  res.locals.skipAudit = true;
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids)] : [];
  if (!ids.length || ids.length > 100 || ids.some(id => !isUuid(id))) fail(400, 'Sélection du journal invalide.');
  const deleted = await pool.query('DELETE FROM audit_logs WHERE id=ANY($1::uuid[]) RETURNING id', [ids]);
  res.json({ deleted_count: deleted.rowCount });
}));

async function participantsForStaff(user) {
  const ownershipClause = user.role === 'superadmin' ? '' : ' AND ls.instructor_id=$1';
  const ownershipValues = user.role === 'superadmin' ? [] : [user.id];
  const usersResult = await pool.query(
    `SELECT u.id,u.first_name,u.last_name,u.participant_code,u.created_at
     FROM app_users u
     WHERE u.role='learner' AND u.archived_at IS NULL AND EXISTS (
       SELECT 1 FROM session_participants sp
       JOIN live_sessions ls ON ls.id=sp.session_id
       WHERE sp.user_id=u.id${ownershipClause}
     )
     ORDER BY lower(u.last_name),lower(u.first_name),u.created_at`,
    ownershipValues
  );
  if (!usersResult.rows.length) return [];
  const userIds = usersResult.rows.map(row => row.id);
  const detailOwnershipClause = user.role === 'superadmin' ? '' : ' AND ls.instructor_id=$2';
  const detailValues = user.role === 'superadmin' ? [userIds] : [userIds, user.id];
  const participationsResult = await pool.query(
    `SELECT sp.user_id,sp.joined_at,ls.id AS session_id,ls.code AS session_code,
      qz.id AS quiz_id,qz.title AS quiz_title,c.id AS chapter_id,c.title AS chapter_title,
      t.id AS theme_id,t.name AS theme_name,
      COALESCE(max(las.submitted_at),sp.joined_at) AS last_activity
     FROM session_participants sp
     JOIN live_sessions ls ON ls.id=sp.session_id
     JOIN quizzes qz ON qz.id=ls.quiz_id
     JOIN chapters c ON c.id=qz.chapter_id
     JOIN themes t ON t.id=c.theme_id
     LEFT JOIN live_answer_submissions las ON las.participant_id=sp.id
     WHERE sp.user_id=ANY($1::uuid[])${detailOwnershipClause}
     GROUP BY sp.user_id,sp.joined_at,ls.id,ls.code,qz.id,qz.title,c.id,c.title,t.id,t.name
     ORDER BY sp.joined_at DESC`,
    detailValues
  );
  return usersResult.rows.map(learner => {
    const participations = participationsResult.rows.filter(row => row.user_id === learner.id);
    const activityDates = [learner.created_at, ...participations.map(row => row.last_activity)].filter(Boolean).map(value => new Date(value).getTime());
    return {
      ...learner,
      last_activity: new Date(Math.max(...activityDates)).toISOString(),
      participations
    };
  });
}

function csvCell(value) {
  return `"${String(value ?? '').replace(/"/g, '""').replace(/[\r\n]+/g, ' ')}"`;
}

async function trainingGroupForStaff(groupId, user) {
  const values = user.role === 'superadmin' ? [groupId] : [groupId, user.id];
  const ownership = user.role === 'superadmin' ? '' : ' AND tg.instructor_id=$2';
  const result = await pool.query(
    `SELECT tg.*,t.name AS theme_name,concat_ws(' ',i.first_name,i.last_name) AS instructor_name,
      (EXISTS(SELECT 1 FROM live_sessions ls WHERE ls.group_id=tg.id AND (ls.current_question_id IS NOT NULL OR ls.status<>'waiting'))
       OR EXISTS(SELECT 1 FROM final_exams fe JOIN final_exam_attempts fea ON fea.exam_id=fe.id WHERE fe.group_id=tg.id)
       OR EXISTS(SELECT 1 FROM practical_experiences pe WHERE pe.group_id=tg.id)
       OR EXISTS(SELECT 1 FROM certificates cert WHERE cert.training_group_id=tg.id)) AS has_results
     FROM training_groups tg JOIN themes t ON t.id=tg.theme_id JOIN app_users i ON i.id=tg.instructor_id
     WHERE tg.id=$1 AND tg.archived_at IS NULL${ownership}`,
    values
  );
  if (!result.rows[0]) fail(404, 'Groupe de formation introuvable ou non autorisé.');
  return result.rows[0];
}

async function trainingGroupResults(groupId, user) {
  const group = await trainingGroupForStaff(groupId, user);
  const [quizzesResult, learnersResult, attemptsResult, certificatesResult, policyResult, examResult, experienceExamResult, experiencesResult, overridesResult, commentsResult] = await Promise.all([
    pool.query(
      `SELECT q.id,q.title,c.title AS chapter_title,c.position,
        count(qu.id)::integer AS question_count
       FROM chapters c JOIN quizzes q ON q.chapter_id=c.id LEFT JOIN questions qu ON qu.quiz_id=q.id
       WHERE c.theme_id=$1 AND c.is_active AND q.is_active
       GROUP BY q.id,q.title,c.title,c.position ORDER BY c.position,q.title`,
      [group.theme_id]
    ),
    pool.query(
      `SELECT u.id,u.first_name,u.last_name,u.participant_code,u.created_at,tgp.joined_at
       FROM training_group_participants tgp JOIN app_users u ON u.id=tgp.user_id
       WHERE tgp.group_id=$1 AND u.archived_at IS NULL ORDER BY lower(u.last_name),lower(u.first_name),u.created_at`,
      [groupId]
    ),
    pool.query(
      `SELECT sp.user_id,ls.quiz_id,ls.id AS session_id,ls.created_at,
        (count(las.id) FILTER (WHERE las.is_correct))::integer AS correct_count
       FROM live_sessions ls JOIN session_participants sp ON sp.session_id=ls.id
       LEFT JOIN live_answer_submissions las ON las.session_id=ls.id AND las.participant_id=sp.id
       WHERE ls.group_id=$1
       GROUP BY sp.user_id,ls.quiz_id,ls.id,ls.created_at ORDER BY ls.created_at DESC`,
      [groupId]
    ),
    pool.query(
      `SELECT id,user_id,certificate_number,public_token,global_score,status,issued_at,revoked_at,grading_snapshot
       FROM certificates WHERE training_group_id=$1 AND archived_at IS NULL`,
      [groupId]
    ),
    pool.query('SELECT * FROM training_group_grading WHERE group_id=$1', [groupId]),
    pool.query(
      `SELECT fe.id,fe.title,fe.status,fea.user_id,fea.score_percent,fea.submitted_at
       FROM final_exams fe LEFT JOIN final_exam_attempts fea ON fea.exam_id=fe.id AND fea.archived_at IS NULL
       WHERE fe.group_id=$1 AND fe.exam_type='final' AND fe.archived_at IS NULL
       ORDER BY fe.created_at,fe.id`,
      [groupId]
    ),
    pool.query(
      `SELECT fe.id,fe.title,fe.status,fea.user_id,fea.score_percent,fea.submitted_at
       FROM final_exams fe LEFT JOIN final_exam_attempts fea ON fea.exam_id=fe.id AND fea.archived_at IS NULL
       WHERE fe.group_id=$1 AND fe.exam_type='experience' AND fe.archived_at IS NULL
       ORDER BY fe.created_at,fe.id`,
      [groupId]
    ),
    pool.query(
      `SELECT user_id,sum(score)::numeric AS score_total,sum(max_score)::numeric AS max_total,count(*)::integer AS evaluation_count
       FROM practical_experiences WHERE group_id=$1 AND archived_at IS NULL GROUP BY user_id`,
      [groupId]
    ),
    pool.query(
      `SELECT user_id,evaluation_key,score_percent::numeric AS score_percent,
        original_score_percent::numeric AS original_score_percent,updated_at
       FROM training_result_overrides WHERE group_id=$1`,
      [groupId]
    ),
    pool.query(
      `SELECT user_id,comment,updated_at
       FROM training_result_comments WHERE group_id=$1`,
      [groupId]
    )
  ]);
  const quizzes = quizzesResult.rows;
  const policy = normalizeTrainingGroupGrading(policyResult.rows[0], groupId);
  const performedQuizIds = groupPerformedQuizIds(attemptsResult.rows, overridesResult.rows);
  const consolidatedLearners = consolidateParticipants(learnersResult.rows);
  const overridesByLearner = new Map();
  for (const override of overridesResult.rows) {
    if (!overridesByLearner.has(override.user_id)) overridesByLearner.set(override.user_id, new Map());
    overridesByLearner.get(override.user_id).set(override.evaluation_key, override);
  }
  const participants = consolidatedLearners.map(learner => {
    const profileIds = learner.profile_ids;
    const profileIdSet = new Set(profileIds);
    const overrides = overridesByLearner.get(learner.id) || new Map();
    const quiz_scores = quizzes.map(quiz => {
      const attempt = latestRecord(
        attemptsResult.rows.filter(item => profileIdSet.has(item.user_id) && item.quiz_id === quiz.id),
        ['created_at']
      );
      const questionCount = Number(quiz.question_count || 0);
      const correctCount = Number(attempt?.correct_count || 0);
      const calculatedScore = questionCount ? Math.round(correctCount * 10000 / questionCount) / 100 : 0;
      const override = overrides.get(`quiz:${quiz.id}`);
      return {
        quiz_id: quiz.id, chapter_title: quiz.chapter_title, question_count: questionCount,
        correct_count: correctCount, taken: Boolean(attempt) || Boolean(override),
        calculated_score: calculatedScore,
        score: override ? Number(override.score_percent) : calculatedScore,
        manual_override: override || null
      };
    });
    const individualQuizIds = new Set(
      quiz_scores.filter(quiz => quiz.taken).map(quiz => quiz.quiz_id)
    );
    const quizScore = groupQuizAverage(quiz_scores, individualQuizIds);
    const examAttempt = latestRecord(examResult.rows.filter(item => item.user_id && profileIdSet.has(item.user_id)), ['submitted_at']);
    const examCalculatedScore = Number(examAttempt?.score_percent || 0);
    const examKey = examResult.rows[0]?.id ? `final_exam:${examResult.rows[0].id}` : null;
    const examOverride = examKey ? overrides.get(examKey) : null;
    const examScore = examOverride ? Number(examOverride.score_percent) : examCalculatedScore;
    const experiences = experiencesResult.rows.filter(item => profileIdSet.has(item.user_id));
    const experienceTotals = experiences.reduce((total, item) => ({
      score_total:total.score_total + Number(item.score_total || 0),
      max_total:total.max_total + Number(item.max_total || 0),
      evaluation_count:total.evaluation_count + Number(item.evaluation_count || 0)
    }), { score_total:0,max_total:0,evaluation_count:0 });
    const practiceCalculatedScore = experienceTotals.max_total
      ? Math.round(experienceTotals.score_total * 10000 / experienceTotals.max_total) / 100
      : 0;
    const practiceOverride = overrides.get('practice');
    const practiceScore = practiceOverride ? Number(practiceOverride.score_percent) : practiceCalculatedScore;
    const experienceExamAttempt = latestRecord(experienceExamResult.rows.filter(item => item.user_id && profileIdSet.has(item.user_id)), ['submitted_at']);
    const experienceExamCalculatedScore = Number(experienceExamAttempt?.score_percent || 0);
    const experienceExamKey = experienceExamResult.rows[0]?.id ? `experience_exam:${experienceExamResult.rows[0].id}` : null;
    const experienceExamOverride = experienceExamKey ? overrides.get(experienceExamKey) : null;
    const experienceExamScore = experienceExamOverride ? Number(experienceExamOverride.score_percent) : experienceExamCalculatedScore;
    const experienceScore = Math.round((practiceScore + experienceExamScore) * 50) / 100;
    const globalScore = weightedGlobalScore(policy, { quizScore, practiceScore, experienceExamScore, examScore });
    const certificate = latestRecord(certificatesResult.rows.filter(item => profileIdSet.has(item.user_id)), ['issued_at']);
    const savedComment = latestRecord(commentsResult.rows.filter(item => profileIdSet.has(item.user_id)), ['updated_at']);
    return {
      ...learner, profiles:undefined, profile_ids:profileIds, quiz_scores, quiz_score: quizScore,
      exam_score: examScore, exam_calculated_score:examCalculatedScore,
      exam_submitted: Boolean(examAttempt?.submitted_at) || Boolean(examOverride), exam_manual_override:examOverride || null,
      practice_score: practiceScore, practice_calculated_score:practiceCalculatedScore,
      practice_manual_override:practiceOverride || null, experience_count: experienceTotals.evaluation_count,
      experience_exam_score: experienceExamScore, experience_exam_calculated_score:experienceExamCalculatedScore,
      experience_exam_submitted: Boolean(experienceExamAttempt?.submitted_at) || Boolean(experienceExamOverride),
      experience_exam_manual_override:experienceExamOverride || null,
      experience_score: experienceScore,
      global_score: globalScore,
      eligible: globalScore >= Number(group.passing_score),
      certificate,
      comment:savedComment?.comment || ''
    };
  });
  return {
    group, quizzes, policy, performed_quiz_count:performedQuizIds.size,
    final_exam: examResult.rows[0] || null,
    experience_exam: experienceExamResult.rows[0] || null,
    participants
  };
}

function verificationBaseUrl(req) {
  const protocol = req.get('x-forwarded-proto') || req.protocol;
  const host = req.get('x-forwarded-host') || req.get('host');
  return `${protocol}://${host}`;
}

async function certificateScoreForParticipant(groupId, userId, user) {
  const results = await trainingGroupResults(groupId, user);
  if (results.group.status !== 'finished') fail(409, 'Terminez le groupe avant de délivrer les certificats.');
  const learner = results.participants.find(item => item.id === userId || item.profile_ids?.includes(userId));
  if (!learner) fail(404, 'Stagiaire introuvable dans ce groupe.');
  const bonus = await pool.query(
    'SELECT bonus_points FROM training_group_bonus_points WHERE group_id=$1 AND user_id=$2',
    [groupId, learner.id]
  );
  return certificateScoreSnapshot(results, learner, bonus.rows[0]?.bonus_points);
}

function certificateFileData(row, req) {
  return { ...row, verification_url: `${verificationBaseUrl(req)}/certificate.html?token=${encodeURIComponent(row.public_token)}` };
}

async function certificatesForGroup(groupId, user, req, certificateId = null) {
  await trainingGroupForStaff(groupId, user);
  const values = certificateId ? [groupId, certificateId] : [groupId];
  const filter = certificateId ? ' AND cert.id=$2' : '';
  const result = await pool.query(
    `SELECT cert.*,u.first_name,u.last_name,u.created_at AS participant_created_at,tg.name AS group_name,tg.start_date,tg.end_date,
      t.name AS theme_name,concat_ws(' ',issuer.first_name,issuer.last_name) AS issuer_name,
      logo.data AS logo_data,logo.mime_type AS logo_mime_type
     FROM certificates cert JOIN app_users u ON u.id=cert.user_id
     JOIN training_groups tg ON tg.id=cert.training_group_id JOIN themes t ON t.id=tg.theme_id
     JOIN app_users issuer ON issuer.id=cert.issued_by
     LEFT JOIN branding_assets logo ON logo.id=cert.logo_asset_id
     WHERE cert.training_group_id=$1 AND cert.status='issued' AND cert.archived_at IS NULL${filter}
     ORDER BY lower(u.last_name),lower(u.first_name)`,
    values
  );
  if (certificateId) return result.rows.map(row => certificateFileData(row, req));
  return consolidateParticipants(result.rows.map(row => ({
    ...row,id:row.user_id,certificate_id:row.id,created_at:row.participant_created_at
  }))).map(group => {
    const selected = latestRecord(group.profiles, ['issued_at']);
    return certificateFileData({
      ...selected,id:selected.certificate_id,user_id:group.id,
      first_name:group.first_name,last_name:group.last_name
    }, req);
  });
}

app.get('/api/training-groups', requireStaff, asyncRoute(async (req, res) => {
  const ownership = req.user.role === 'superadmin' ? ' WHERE tg.archived_at IS NULL' : ' WHERE tg.archived_at IS NULL AND tg.instructor_id=$1';
  const values = req.user.role === 'superadmin' ? [] : [req.user.id];
  const result = await pool.query(
    `SELECT tg.*,t.name AS theme_name,concat_ws(' ',i.first_name,i.last_name) AS instructor_name,
      count(DISTINCT tgp.user_id)::integer AS participant_count,count(DISTINCT ls.id)::integer AS session_count,
      (EXISTS(SELECT 1 FROM live_sessions used_ls WHERE used_ls.group_id=tg.id AND (used_ls.current_question_id IS NOT NULL OR used_ls.status<>'waiting'))
       OR EXISTS(SELECT 1 FROM final_exams used_fe JOIN final_exam_attempts used_fea ON used_fea.exam_id=used_fe.id WHERE used_fe.group_id=tg.id)
       OR EXISTS(SELECT 1 FROM practical_experiences used_pe WHERE used_pe.group_id=tg.id)
       OR EXISTS(SELECT 1 FROM certificates used_cert WHERE used_cert.training_group_id=tg.id)) AS has_results
     FROM training_groups tg JOIN themes t ON t.id=tg.theme_id JOIN app_users i ON i.id=tg.instructor_id
     LEFT JOIN training_group_participants tgp ON tgp.group_id=tg.id LEFT JOIN live_sessions ls ON ls.group_id=tg.id AND ls.archived_at IS NULL
     ${ownership} GROUP BY tg.id,t.name,i.first_name,i.last_name ORDER BY tg.start_date DESC,tg.created_at DESC`,
    values
  );
  const groupIds = result.rows.map(group => group.id);
  const members = groupIds.length ? await pool.query(
    `SELECT tgp.group_id,u.id,u.first_name,u.last_name,u.created_at,tgp.joined_at
     FROM training_group_participants tgp JOIN app_users u ON u.id=tgp.user_id
     WHERE tgp.group_id=ANY($1::uuid[]) AND u.archived_at IS NULL`,
    [groupIds]
  ) : { rows:[] };
  res.json(result.rows.map(group => ({
    ...group,
    participant_count:consolidateParticipants(members.rows.filter(member => member.group_id === group.id)).length
  })));
}));

app.post('/api/training-groups', requireStaff, asyncRoute(async (req, res) => {
  const themeId = assertUuid(req.body?.theme_id, 'Thème');
  const name = requiredText(req.body?.name, 'Nom du groupe', 200);
  const startDate = requiredText(req.body?.start_date, 'Date de début', 10);
  const endDate = requiredText(req.body?.end_date, 'Date de fin', 10);
  const passingScore = Number(req.body?.passing_score ?? 70);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate) fail(400, 'Période de formation invalide.');
  if (!Number.isFinite(passingScore) || passingScore < 0 || passingScore > 100) fail(400, 'Seuil de réussite invalide.');
  const theme = await pool.query('SELECT id FROM themes WHERE id=$1 AND is_active', [themeId]);
  if (!theme.rows[0]) fail(404, 'Thème introuvable.');
  const created = await pool.query(
    `INSERT INTO training_groups(theme_id,instructor_id,name,client_name,start_date,end_date,location,modality,passing_score,status)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'planned') RETURNING *`,
    [themeId, req.user.id, name, String(req.body?.client_name || '').trim() || null, startDate, endDate,
      String(req.body?.location || '').trim() || null, String(req.body?.modality || '').trim() || null, passingScore]
  );
  res.status(201).json(created.rows[0]);
}));

app.patch('/api/training-groups/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Groupe');
  const group = await trainingGroupForStaff(id, req.user);
  const allowed = ['name', 'client_name', 'start_date', 'end_date', 'location', 'modality', 'passing_score', 'status'];
  const protectedFields = ['name', 'start_date', 'end_date', 'passing_score'];
  if (group.has_results && protectedFields.some(key => key in (req.body || {}))) {
    fail(409, 'Ce groupe possède déjà des résultats. Son nom, ses dates et son seuil sont désormais verrouillés.');
  }
  const fields = [];
  const values = [];
  for (const key of allowed) {
    if (!(key in (req.body || {}))) continue;
    let value = req.body[key];
    if (key === 'name') value = requiredText(value, 'Nom du groupe', 200);
    if (['client_name', 'location', 'modality'].includes(key)) value = String(value || '').trim() || null;
    if (key === 'status' && !['planned', 'active', 'finished'].includes(value)) fail(400, 'État du groupe invalide.');
    if (key === 'passing_score') {
      value = Number(value);
      if (!Number.isFinite(value) || value < 0 || value > 100) fail(400, 'Seuil de réussite invalide.');
    }
    if (['start_date', 'end_date'].includes(key) && !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) fail(400, 'Date invalide.');
    values.push(value);
    fields.push(`${key}=$${values.length}`);
  }
  if (!fields.length) fail(400, 'Aucune modification valide.');
  if (['start_date', 'end_date'].some(key => key in (req.body || {}))) {
    // PostgreSQL DATE values are parsed at local midnight; preserve their calendar day.
    const dateOnly = value => value instanceof Date
      ? `${String(value.getFullYear()).padStart(4, '0')}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
      : String(value).slice(0, 10);
    const nextStart = req.body?.start_date || dateOnly(group.start_date);
    const nextEnd = req.body?.end_date || dateOnly(group.end_date);
    if (nextEnd < nextStart) fail(400, 'La date de fin doit suivre la date de début.');
  }
  values.push(id);
  await pool.query(`UPDATE training_groups SET ${fields.join(',')} WHERE id=$${values.length}`, values);
  res.status(204).end();
}));

app.get('/api/training-groups/:id/results', requireStaff, asyncRoute(async (req, res) => {
  res.json(await trainingGroupResults(assertUuid(req.params.id, 'Groupe'), req.user));
}));

app.put('/api/training-groups/:groupId/result-comments/:userId', requireStaff, asyncRoute(async (req, res) => {
  const groupId = assertUuid(req.params.groupId, 'Groupe');
  const userId = assertUuid(req.params.userId, 'Stagiaire');
  const comment = String(req.body?.comment || '').trim();
  if (comment.length > 2000) fail(400, 'Le commentaire doit contenir au maximum 2 000 caractères.');
  const results = await trainingGroupResults(groupId, req.user);
  const participant = results.participants.find(item => item.id === userId || item.profile_ids?.includes(userId));
  if (!participant) fail(404, 'Stagiaire introuvable dans ce groupe.');
  if (!comment) {
    await pool.query('DELETE FROM training_result_comments WHERE group_id=$1 AND user_id=ANY($2::uuid[])', [groupId,participant.profile_ids]);
  } else {
    await pool.query('DELETE FROM training_result_comments WHERE group_id=$1 AND user_id=ANY($2::uuid[]) AND user_id<>$3', [groupId,participant.profile_ids,participant.id]);
    await pool.query(
      `INSERT INTO training_result_comments(group_id,user_id,comment,updated_by,updated_at)
       VALUES($1,$2,$3,$4,now())
       ON CONFLICT(group_id,user_id) DO UPDATE SET
         comment=EXCLUDED.comment,updated_by=EXCLUDED.updated_by,updated_at=now()`,
      [groupId,participant.id,comment,req.user.id]
    );
  }
  res.locals.audit = {
    action:'result.comment',entityType:'participant',entityId:participant.id,
    summary:comment ? 'Mise à jour du commentaire de résultat' : 'Suppression du commentaire de résultat',
    metadata:{group_id:groupId}
  };
  res.json({comment});
}));

app.get('/api/training-groups/:id/results.xlsx', requireStaff, asyncRoute(async (req, res) => {
  const results = await trainingGroupResults(assertUuid(req.params.id, 'Groupe'), req.user);
  const buffer = createTrainingResultsXlsx(results);
  res.set({
    'Cache-Control':'no-store',
    'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition':'attachment; filename="resultats-certificats.xlsx"'
  });
  res.send(buffer);
}));

app.get('/api/training-groups/:id/results.pdf', requireStaff, asyncRoute(async (req, res) => {
  const results = await trainingGroupResults(assertUuid(req.params.id, 'Groupe'), req.user);
  const buffer = createTrainingResultsPdf(results);
  res.set({
    'Cache-Control':'no-store',
    'Content-Type':'application/pdf',
    'Content-Disposition':'attachment; filename="resultats-certificats.pdf"'
  });
  res.send(buffer);
}));

function manualResultTarget(results, userId, evaluationKey) {
  const participant = results.participants.find(item => item.id === userId || item.profile_ids?.includes(userId));
  if (!participant) fail(404, 'Stagiaire introuvable dans ce groupe.');
  if (evaluationKey === 'practice') {
    return { participant, calculatedScore:Number(participant.practice_calculated_score || 0) };
  }
  const [kind, evaluationId] = String(evaluationKey || '').split(':');
  if (!isUuid(evaluationId)) fail(400, 'Évaluation invalide.');
  if (kind === 'quiz') {
    const quiz = participant.quiz_scores.find(item => item.quiz_id === evaluationId);
    if (!quiz) fail(404, 'Quiz introuvable dans ce groupe.');
    return { participant, calculatedScore:Number(quiz.calculated_score || 0) };
  }
  if (kind === 'final_exam' && results.final_exam?.id === evaluationId) {
    return { participant, calculatedScore:Number(participant.exam_calculated_score || 0) };
  }
  if (kind === 'experience_exam' && results.experience_exam?.id === evaluationId) {
    return { participant, calculatedScore:Number(participant.experience_exam_calculated_score || 0) };
  }
  fail(404, 'Évaluation introuvable dans ce groupe.');
}

app.put('/api/training-groups/:groupId/result-overrides/:userId', requireStaff, asyncRoute(async (req, res) => {
  const groupId = assertUuid(req.params.groupId, 'Groupe');
  const userId = assertUuid(req.params.userId, 'Stagiaire');
  const evaluationKey = String(req.body?.evaluation_key || '');
  const score = Number(req.body?.score_percent);
  if (!Number.isFinite(score) || score < 0 || score > 100) fail(400, 'La note doit être comprise entre 0 et 100.');
  const results = await trainingGroupResults(groupId, req.user);
  const { participant, calculatedScore } = manualResultTarget(results, userId, evaluationKey);
  const roundedScore = Math.round(score * 100) / 100;
  const saved = await pool.query(
    `INSERT INTO training_result_overrides(
       group_id,user_id,evaluation_key,score_percent,original_score_percent,updated_by,updated_at
     ) VALUES($1,$2,$3,$4,$5,$6,now())
     ON CONFLICT(group_id,user_id,evaluation_key) DO UPDATE SET
       score_percent=EXCLUDED.score_percent,updated_by=EXCLUDED.updated_by,updated_at=now()
     RETURNING *`,
    [groupId,participant.id,evaluationKey,roundedScore,calculatedScore,req.user.id]
  );
  await pool.query(
    `UPDATE certificates SET status='outdated'
     WHERE training_group_id=$1 AND user_id=ANY($2::uuid[]) AND status='issued' AND archived_at IS NULL`,
    [groupId,participant.profile_ids]
  );
  res.locals.audit = {
    action:'result.override',entityType:'participant',entityId:participant.id,
    summary:'Correction manuelle d’une note',metadata:{ group_id:groupId,evaluation_key:evaluationKey,score_percent:roundedScore }
  };
  res.json(saved.rows[0]);
}));

app.delete('/api/training-groups/:groupId/result-overrides/:userId', requireStaff, asyncRoute(async (req, res) => {
  const groupId = assertUuid(req.params.groupId, 'Groupe');
  const userId = assertUuid(req.params.userId, 'Stagiaire');
  const evaluationKey = String(req.query?.evaluation_key || '');
  const results = await trainingGroupResults(groupId, req.user);
  const { participant } = manualResultTarget(results, userId, evaluationKey);
  const deleted = await pool.query(
    `DELETE FROM training_result_overrides
     WHERE group_id=$1 AND user_id=$2 AND evaluation_key=$3 RETURNING evaluation_key`,
    [groupId,participant.id,evaluationKey]
  );
  if (!deleted.rows[0]) fail(404, 'Aucune correction manuelle à réinitialiser.');
  await pool.query(
    `UPDATE certificates SET status='outdated'
     WHERE training_group_id=$1 AND user_id=ANY($2::uuid[]) AND status='issued' AND archived_at IS NULL`,
    [groupId,participant.profile_ids]
  );
  res.locals.audit = {
    action:'result.override_reset',entityType:'participant',entityId:participant.id,
    summary:'Réinitialisation d’une note manuelle',metadata:{ group_id:groupId,evaluation_key:evaluationKey }
  };
  res.status(204).end();
}));

app.put('/api/training-groups/:id/grading-policy', requireStaff, asyncRoute(async (req, res) => {
  const groupId = assertUuid(req.params.id, 'Groupe');
  await trainingGroupForStaff(groupId, req.user);
  const includeQuizzes = Boolean(req.body?.include_quizzes);
  const includeExam = Boolean(req.body?.include_exam);
  const includePractice = Boolean(req.body?.include_practice);
  const includeExperienceExam = Boolean(req.body?.include_experience_exam);
  const quizWeight = includeQuizzes ? Number(req.body?.quiz_weight || 0) : 0;
  const examWeight = includeExam ? Number(req.body?.exam_weight || 0) : 0;
  const practiceWeight = includePractice ? Number(req.body?.practice_weight || 0) : 0;
  const experienceExamWeight = includeExperienceExam ? Number(req.body?.experience_exam_weight || 0) : 0;
  const weights = [quizWeight, practiceWeight, experienceExamWeight, examWeight];
  if (![includeQuizzes, includePractice, includeExperienceExam, includeExam].some(Boolean)) fail(400, 'Sélectionnez au moins un type d’évaluation.');
  if (weights.some(value => !Number.isFinite(value) || value < 0 || value > 100)) fail(400, 'Poids invalide.');
  if (Math.abs(weights.reduce((sum, value) => sum + value, 0) - 100) > 0.001) fail(400, 'La somme des poids doit être égale à 100 %.');
  const result = await withTransaction(async client => {
    const previous = await client.query('SELECT * FROM training_group_grading WHERE group_id=$1 FOR UPDATE', [groupId]);
    const result = await client.query(
      `INSERT INTO training_group_grading(group_id,include_quizzes,quiz_weight,include_exam,exam_weight,include_experience,experience_weight,include_practice,practice_weight,include_experience_exam,experience_exam_weight,updated_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT(group_id) DO UPDATE SET include_quizzes=EXCLUDED.include_quizzes,quiz_weight=EXCLUDED.quiz_weight,
         include_exam=EXCLUDED.include_exam,exam_weight=EXCLUDED.exam_weight,
         include_practice=EXCLUDED.include_practice,practice_weight=EXCLUDED.practice_weight,
         include_experience_exam=EXCLUDED.include_experience_exam,experience_exam_weight=EXCLUDED.experience_exam_weight,
         updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING *`,
      [groupId, includeQuizzes, quizWeight, includeExam, examWeight,
        includePractice || includeExperienceExam, practiceWeight + experienceExamWeight,
        includePractice, practiceWeight, includeExperienceExam, experienceExamWeight, req.user.id]
    );
    const oldPolicy = normalizeTrainingGroupGrading(previous.rows[0], groupId);
    const newPolicy = normalizeTrainingGroupGrading(result.rows[0], groupId);
    const keys = ['include_quizzes','quiz_weight','include_practice','practice_weight','include_experience_exam','experience_exam_weight','include_exam','exam_weight'];
    if (keys.some(key => oldPolicy[key] !== newPolicy[key])) {
      await client.query(
        `UPDATE certificates SET status='outdated'
         WHERE training_group_id=$1 AND status='issued' AND archived_at IS NULL`,
        [groupId]
      );
    }
    return result;
  });
  res.json(result.rows[0]);
}));

async function finalExamForStaff(examId, user) {
  const values = user.role === 'superadmin' ? [examId] : [examId, user.id];
  const ownership = user.role === 'superadmin' ? '' : ' AND tg.instructor_id=$2';
  const result = await pool.query(
    `SELECT fe.*,tg.theme_id,tg.name AS group_name,t.name AS theme_name,
      EXISTS(SELECT 1 FROM final_exam_attempts fea WHERE fea.exam_id=fe.id) AS has_attempts
     FROM final_exams fe JOIN training_groups tg ON tg.id=fe.group_id JOIN themes t ON t.id=tg.theme_id
     WHERE fe.id=$1 AND fe.archived_at IS NULL AND tg.archived_at IS NULL${ownership}`,
    values
  );
  if (!result.rows[0]) fail(404, 'Examen final introuvable ou non autorisé.');
  return result.rows[0];
}

async function finalExamDetails(examId, user) {
  const exam = await finalExamForStaff(examId, user);
  const [questionsResult, optionsResult, attemptsResult] = await Promise.all([
    pool.query('SELECT id,exam_id,body,points,position FROM final_exam_questions WHERE exam_id=$1 ORDER BY position,id', [examId]),
    pool.query(
      `SELECT o.id,o.question_id,o.label,o.body,o.is_correct FROM final_exam_options o
       JOIN final_exam_questions q ON q.id=o.question_id WHERE q.exam_id=$1 ORDER BY q.position,o.label`,
      [examId]
    ),
    pool.query(
      `SELECT a.id,a.user_id,a.started_at,a.expires_at,a.submitted_at,a.score_points,a.score_percent,
        u.first_name,u.last_name,u.participant_code,u.created_at
       FROM final_exam_attempts a JOIN app_users u ON u.id=a.user_id WHERE a.exam_id=$1
       ORDER BY lower(u.last_name),lower(u.first_name)`,
      [examId]
    )
  ]);
  exam.questions = questionsResult.rows.map(question => ({
    ...question,
    options: optionsResult.rows.filter(option => option.question_id === question.id)
  }));
  exam.attempts = consolidateParticipants(attemptsResult.rows.map(attempt => ({
    ...attempt,id:attempt.user_id,attempt_id:attempt.id
  }))).map(group => {
    const selected = latestRecord(group.profiles, ['submitted_at','started_at']);
    return {
      ...selected,id:selected.attempt_id,user_id:group.id,
      first_name:group.first_name,last_name:group.last_name,participant_code:group.participant_code
    };
  });
  return exam;
}

app.get('/api/final-exams', requireStaff, asyncRoute(async (req, res) => {
  const examType = req.query?.type === 'experience' ? 'experience' : 'final';
  const ownership = req.user.role === 'superadmin'
    ? ' WHERE fe.archived_at IS NULL AND tg.archived_at IS NULL AND fe.exam_type=$1'
    : ' WHERE fe.archived_at IS NULL AND tg.archived_at IS NULL AND fe.exam_type=$1 AND tg.instructor_id=$2';
  const values = req.user.role === 'superadmin' ? [examType] : [examType, req.user.id];
  const result = await pool.query(
    `SELECT fe.*,tg.name AS group_name,t.name AS theme_name,
      (SELECT count(*)::integer FROM final_exam_questions q WHERE q.exam_id=fe.id) AS question_count,
      (SELECT COALESCE(sum(q.points),0)::numeric FROM final_exam_questions q WHERE q.exam_id=fe.id) AS total_points,
      (SELECT count(*)::integer FROM final_exam_attempts a WHERE a.exam_id=fe.id) AS attempt_count,
      (SELECT count(*)::integer FROM final_exam_attempts a WHERE a.exam_id=fe.id AND a.submitted_at IS NOT NULL) AS submission_count
     FROM final_exams fe JOIN training_groups tg ON tg.id=fe.group_id JOIN themes t ON t.id=tg.theme_id
     ${ownership} ORDER BY fe.created_at DESC`,
    values
  );
  const examIds = result.rows.map(exam => exam.id);
  const attemptRows = examIds.length ? await pool.query(
    `SELECT a.exam_id,a.user_id,a.started_at,a.submitted_at,
      u.first_name,u.last_name,u.created_at
     FROM final_exam_attempts a JOIN app_users u ON u.id=a.user_id
     WHERE a.exam_id=ANY($1::uuid[]) AND a.archived_at IS NULL`,
    [examIds]
  ) : { rows:[] };
  res.json(result.rows.map(exam => {
    const attempts = consolidateParticipants(attemptRows.rows.filter(item => item.exam_id === exam.id));
    const selectedAttempts = attempts.map(group => latestRecord(group.profiles, ['submitted_at','started_at']));
    return {
      ...exam,
      attempt_count:selectedAttempts.length,
      submission_count:selectedAttempts.filter(attempt => attempt?.submitted_at).length
    };
  }));
}));

app.post('/api/final-exams', requireStaff, asyncRoute(async (req, res) => {
  const groupId = assertUuid(req.body?.group_id, 'Groupe');
  await trainingGroupForStaff(groupId, req.user);
  const examType = req.body?.exam_type === 'experience' ? 'experience' : 'final';
  const title = requiredText(req.body?.title, 'Titre de l’examen', 250);
  const duration = Number(req.body?.duration_minutes || 60);
  if (!Number.isInteger(duration) || duration < 5 || duration > 480) fail(400, 'Durée d’examen invalide.');
  const created = await withTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${groupId}:${examType}`]);
    const existing = await client.query(
      'SELECT id FROM final_exams WHERE group_id=$1 AND exam_type=$2 AND archived_at IS NULL LIMIT 1',
      [groupId, examType]
    );
    if (existing.rows[0]) {
      fail(409, examType === 'experience'
        ? 'Un examen Expérience existe déjà pour ce groupe.'
        : 'Un examen final existe déjà pour ce groupe.');
    }
    const code = await generateExamCode(client);
    const result = await client.query(
      `INSERT INTO final_exams(group_id,exam_type,code,title,instructions,duration_minutes,status,created_by)
       VALUES($1,$2,$3,$4,$5,$6,'draft',$7) RETURNING *`,
      [groupId, examType, code, title, String(req.body?.instructions || '').trim() || null, duration, req.user.id]
    );
    return result.rows[0];
  });
  res.status(201).json(created);
}));

app.get('/api/final-exams/:id', requireStaff, asyncRoute(async (req, res) => {
  res.json(await finalExamDetails(assertUuid(req.params.id, 'Examen'), req.user));
}));

app.patch('/api/final-exams/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Examen');
  const exam = await finalExamForStaff(id, req.user);
  const fields = [];
  const values = [];
  if (exam.has_attempts && ['title', 'instructions', 'duration_minutes'].some(key => key in (req.body || {}))) {
    fail(409, 'Cet examen possède déjà des copies. Son titre, ses consignes et sa durée sont désormais verrouillés.');
  }
  if ('status' in (req.body || {})) {
    if (!['draft', 'open', 'closed'].includes(req.body.status)) fail(400, 'État d’examen invalide.');
    if (req.body.status === 'open') {
      const count = await pool.query('SELECT count(*)::integer AS count FROM final_exam_questions WHERE exam_id=$1', [id]);
      if (!count.rows[0].count) fail(409, 'Ajoutez au moins une question avant d’ouvrir l’examen.');
    }
    fields.push(`status=$${fields.length + 1}`); values.push(req.body.status);
  }
  if ('title' in (req.body || {})) { fields.push(`title=$${fields.length + 1}`); values.push(requiredText(req.body.title, 'Titre', 250)); }
  if ('instructions' in (req.body || {})) { fields.push(`instructions=$${fields.length + 1}`); values.push(String(req.body.instructions || '').trim() || null); }
  if ('duration_minutes' in (req.body || {})) {
    const duration = Number(req.body.duration_minutes);
    if (!Number.isInteger(duration) || duration < 5 || duration > 480) fail(400, 'Durée invalide.');
    if (exam.status !== 'draft') fail(409, 'La durée ne peut plus être modifiée après ouverture.');
    fields.push(`duration_minutes=$${fields.length + 1}`); values.push(duration);
  }
  if (!fields.length) fail(400, 'Aucune modification valide.');
  values.push(id);
  await pool.query(`UPDATE final_exams SET ${fields.join(',')} WHERE id=$${values.length}`, values);
  if (req.body?.status === 'closed') {
    await withTransaction(async client => {
      const attempts = await client.query('SELECT id FROM final_exam_attempts WHERE exam_id=$1 AND submitted_at IS NULL ORDER BY started_at FOR UPDATE', [id]);
      for (const attempt of attempts.rows) await finalizeExamAttempt(client, attempt.id);
    });
  }
  res.status(204).end();
}));

app.post('/api/final-exams/:id/questions', requireStaff, asyncRoute(async (req, res) => {
  const examId = assertUuid(req.params.id, 'Examen');
  const exam = await finalExamForStaff(examId, req.user);
  if (exam.status !== 'draft') fail(409, 'Les questions ne sont modifiables que lorsque l’examen est en préparation.');
  const body = requiredText(req.body?.body, 'Question', 2000);
  const answers = Array.isArray(req.body?.answers) ? req.body.answers.map((answer, index) => requiredText(answer, `Proposition ${index + 1}`, 500)) : [];
  const correct = Array.isArray(req.body?.correct) ? [...new Set(req.body.correct.map(Number))] : [];
  const points = Number(req.body?.points);
  if (answers.length < 2 || answers.length > 6) fail(400, 'Entre deux et six propositions sont requises.');
  if (!correct.length || correct.some(index => !Number.isInteger(index) || index < 0 || index >= answers.length)) fail(400, 'Bonne réponse invalide.');
  if (!Number.isFinite(points) || points <= 0 || points > 1000) fail(400, 'Nombre de points invalide.');
  const question = await withTransaction(async client => {
    const created = await client.query(
      `INSERT INTO final_exam_questions(exam_id,body,points,position)
       VALUES($1,$2,$3,(SELECT COALESCE(max(position),0)+1 FROM final_exam_questions WHERE exam_id=$1)) RETURNING *`,
      [examId, body, points]
    );
    for (let index = 0; index < answers.length; index += 1) {
      await client.query(
        'INSERT INTO final_exam_options(question_id,label,body,is_correct) VALUES($1,$2,$3,$4)',
        [created.rows[0].id, answerLabels[index], answers[index], correct.includes(index)]
      );
    }
    return created.rows[0];
  });
  res.status(201).json(question);
}));

app.patch('/api/final-exam-questions/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Question');
  const located = await pool.query(
    `SELECT q.exam_id FROM final_exam_questions q JOIN final_exams fe ON fe.id=q.exam_id WHERE q.id=$1 AND fe.archived_at IS NULL`,
    [id]
  );
  if (!located.rows[0]) fail(404, 'Question introuvable.');
  const exam = await finalExamForStaff(located.rows[0].exam_id, req.user);
  if (exam.status !== 'draft' || exam.has_attempts) fail(409, 'La question ne peut être modifiée que tant que l’examen est en préparation et qu’aucune copie n’a commencé.');
  const body = requiredText(req.body?.body, 'Question', 2000);
  const answers = Array.isArray(req.body?.answers) ? req.body.answers.map((answer, index) => requiredText(answer, `Proposition ${index + 1}`, 500)) : [];
  const correct = Array.isArray(req.body?.correct) ? [...new Set(req.body.correct.map(Number))] : [];
  const points = Number(req.body?.points);
  if (answers.length < 2 || answers.length > 6) fail(400, 'Entre deux et six propositions sont requises.');
  if (!correct.length || correct.some(index => !Number.isInteger(index) || index < 0 || index >= answers.length)) fail(400, 'Bonne réponse invalide.');
  if (!Number.isFinite(points) || points <= 0 || points > 1000) fail(400, 'Nombre de points invalide.');
  await withTransaction(async client => {
    await client.query('UPDATE final_exam_questions SET body=$1,points=$2 WHERE id=$3', [body, points, id]);
    await client.query('DELETE FROM final_exam_options WHERE question_id=$1', [id]);
    for (let index = 0; index < answers.length; index += 1) {
      await client.query(
        'INSERT INTO final_exam_options(question_id,label,body,is_correct) VALUES($1,$2,$3,$4)',
        [id, answerLabels[index], answers[index], correct.includes(index)]
      );
    }
  });
  res.status(204).end();
}));

app.delete('/api/final-exam-questions/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Question');
  const result = await pool.query(
    `DELETE FROM final_exam_questions q USING final_exams fe,training_groups tg
     WHERE q.exam_id=fe.id AND fe.group_id=tg.id AND q.id=$1 AND fe.status='draft'
       AND NOT EXISTS(SELECT 1 FROM final_exam_attempts a WHERE a.exam_id=fe.id)
       AND ($2::boolean OR tg.instructor_id=$3) RETURNING q.id`,
    [id, req.user.role === 'superadmin', req.user.id]
  );
  if (!result.rows[0]) fail(404, 'Question introuvable, non autorisée ou examen déjà ouvert.');
  res.status(204).end();
}));

app.get('/api/final-exams/:id/qr', requireStaff, asyncRoute(async (req, res) => {
  const exam = await finalExamForStaff(assertUuid(req.params.id, 'Examen'), req.user);
  const url = `${verificationBaseUrl(req)}/exam.html?exam=${encodeURIComponent(exam.code)}`;
  const png = await QRCode.toBuffer(url, { width: 240, margin: 1, errorCorrectionLevel: 'M' });
  res.set('Cache-Control', 'no-store').type('png').send(png);
}));

async function finalExamByCode(client, code) {
  const result = await client.query(
    `SELECT fe.*,tg.theme_id,tg.name AS group_name,t.name AS theme_name
     FROM final_exams fe JOIN training_groups tg ON tg.id=fe.group_id JOIN themes t ON t.id=tg.theme_id
     WHERE fe.code=$1 AND fe.archived_at IS NULL AND tg.archived_at IS NULL`,
    [code]
  );
  if (!result.rows[0]) fail(404, 'Examen introuvable.');
  return result.rows[0];
}

async function finalizeExamAttempt(client, attemptId) {
  const attemptResult = await client.query(
    `SELECT a.*,fe.id AS exam_id,fe.group_id FROM final_exam_attempts a JOIN final_exams fe ON fe.id=a.exam_id
     WHERE a.id=$1 FOR UPDATE OF a`,
    [attemptId]
  );
  const attempt = attemptResult.rows[0];
  if (!attempt) fail(404, 'Tentative d’examen introuvable.');
  if (attempt.submitted_at) return attempt;
  const questions = await client.query('SELECT id,points FROM final_exam_questions WHERE exam_id=$1 ORDER BY position', [attempt.exam_id]);
  let earned = 0;
  let maximum = 0;
  for (const question of questions.rows) {
    maximum += Number(question.points);
    const [correctResult, selectedResult] = await Promise.all([
      client.query('SELECT id FROM final_exam_options WHERE question_id=$1 AND is_correct ORDER BY id', [question.id]),
      client.query('SELECT option_id AS id FROM final_exam_answers WHERE attempt_id=$1 AND question_id=$2 ORDER BY option_id', [attemptId, question.id])
    ]);
    const correct = correctResult.rows.map(row => row.id);
    const selected = selectedResult.rows.map(row => row.id);
    if (correct.length === selected.length && correct.every((id, index) => id === selected[index])) earned += Number(question.points);
  }
  const percent = maximum ? Math.round(earned * 10000 / maximum) / 100 : 0;
  const updated = await client.query(
    `UPDATE final_exam_attempts SET submitted_at=now(),score_points=$1,score_percent=$2 WHERE id=$3 RETURNING *`,
    [earned, percent, attemptId]
  );
  await client.query(
    `UPDATE certificates SET status='outdated'
     WHERE training_group_id=$1 AND user_id=$2 AND status='issued' AND archived_at IS NULL`,
    [attempt.group_id, attempt.user_id]
  );
  return updated.rows[0];
}

app.post('/api/final-exams/:code/join', joinLimiter, asyncRoute(async (req, res) => {
  const code = requiredText(req.params.code, 'Code d’examen', 8).toUpperCase();
  const current = await findSession(req, 'learner');
  const documentVersions = await currentPrivacyDocumentVersions();
  const currentPrivacyValid = privacyAcknowledgementsValid(current, documentVersions);
  const joined = await withTransaction(async client => {
    const exam = await finalExamByCode(client, code);
    if (exam.status !== 'open') fail(409, 'Cet examen n’est pas ouvert.');
    let learner = current;
    let privacyAcknowledged = false;
    if (!learner && req.body?.participant_code) {
      const participantCode = normalizeParticipantCode(req.body.participant_code);
      const result = await client.query(
        `SELECT id,first_name,last_name,participant_code,role,data_processing_informed_at,
                privacy_policy_acknowledged_at,privacy_notice_version,privacy_policy_version,data_processing_notice_version
         FROM app_users WHERE role='learner' AND archived_at IS NULL AND participant_code=$1 FOR UPDATE`,
        [participantCode]
      );
      learner = result.rows[0];
      if (!learner) fail(404, 'Code personnel introuvable.');
      if (!privacyAcknowledgementsValid(learner, documentVersions)) {
        requirePrivacyAcknowledgements(req.body, 428);
        await recordPrivacyAcknowledgements(client, learner.id, documentVersions);
        privacyAcknowledged = true;
      }
    }
    if (!learner) {
      requirePrivacyAcknowledgements(req.body);
      const firstName = requiredText(req.body?.first_name, 'Prénom', 100);
      const lastName = requiredText(req.body?.last_name, 'Nom', 100);
      const participantCode = await generateParticipantCode(client);
      const created = await client.query(
        `INSERT INTO app_users(first_name,last_name,participant_code,role)
         VALUES($1,$2,$3,'learner') RETURNING id,first_name,last_name,participant_code,role`,
        [firstName, lastName, participantCode]
      );
      learner = created.rows[0];
      await recordPrivacyAcknowledgements(client, learner.id, documentVersions);
      privacyAcknowledged = true;
    }
    if (current && !currentPrivacyValid) {
      requirePrivacyAcknowledgements(req.body, 428);
      await recordPrivacyAcknowledgements(client, learner.id, documentVersions);
      privacyAcknowledged = true;
    }
    await client.query(
      `INSERT INTO training_group_participants(group_id,user_id) VALUES($1,$2)
       ON CONFLICT(group_id,user_id) DO NOTHING`,
      [exam.group_id, learner.id]
    );
    return { exam, learner, privacyAcknowledged };
  });
  if (!current) await replaceLearnerCookie(req, res, joined.learner.id);
  if (joined.privacyAcknowledged) {
    await writeAudit({
      req, actor: { id: joined.learner.id, role: 'learner' }, action: 'learner.privacy_acknowledged',
      entityType: 'participant', entityId: joined.learner.id, summary: 'Prise de connaissance des deux documents avant examen',
      metadata: { document_versions: documentVersions }
    });
  }
  res.json({ learner: { id: joined.learner.id, first_name: joined.learner.first_name, last_name: joined.learner.last_name, participant_code: joined.learner.participant_code } });
}));

app.post('/api/final-exams/:code/start', requireLearner, asyncRoute(async (req, res) => {
  const code = requiredText(req.params.code, 'Code d’examen', 8).toUpperCase();
  const attempt = await withTransaction(async client => {
    const exam = await finalExamByCode(client, code);
    if (exam.status !== 'open') fail(409, 'Cet examen n’est pas ouvert.');
    const membership = await client.query(
      'SELECT 1 FROM training_group_participants WHERE group_id=$1 AND user_id=$2',
      [exam.group_id, req.user.id]
    );
    if (!membership.rows[0]) fail(403, 'Rejoignez d’abord cet examen.');
    const result = await client.query(
      `INSERT INTO final_exam_attempts(exam_id,user_id,started_at,expires_at)
       VALUES($1,$2,now(),now()+($3 || ' minutes')::interval)
       ON CONFLICT(exam_id,user_id) DO UPDATE SET exam_id=EXCLUDED.exam_id RETURNING *`,
      [exam.id, req.user.id, String(exam.duration_minutes)]
    );
    return result.rows[0];
  });
  res.json(attempt);
}));

app.get('/api/final-exams/:code/state', requireLearner, asyncRoute(async (req, res) => {
  const code = requiredText(req.params.code, 'Code d’examen', 8).toUpperCase();
  let payload = await withTransaction(async client => {
    const exam = await finalExamByCode(client, code);
    const membership = await client.query('SELECT 1 FROM training_group_participants WHERE group_id=$1 AND user_id=$2', [exam.group_id, req.user.id]);
    if (!membership.rows[0]) fail(404, 'Vous n’avez pas encore rejoint cet examen.');
    let attemptResult = await client.query('SELECT * FROM final_exam_attempts WHERE exam_id=$1 AND user_id=$2 FOR UPDATE', [exam.id, req.user.id]);
    let attempt = attemptResult.rows[0];
    if (!attempt) {
      return {
        server_now: new Date().toISOString(),
        exam: { id: exam.id, exam_type:exam.exam_type, code: exam.code, title: exam.title, instructions: exam.instructions, duration_minutes: exam.duration_minutes, status: exam.status, theme_name: exam.theme_name, group_name: exam.group_name },
        attempt: null,
        learner: { first_name: req.user.first_name, last_name: req.user.last_name, participant_code: req.user.participant_code },
        questions: []
      };
    }
    if (!attempt.submitted_at && (exam.status === 'closed' || new Date(attempt.expires_at) <= new Date())) {
      attempt = await finalizeExamAttempt(client, attempt.id);
    }
    const questions = await client.query(
      `SELECT q.id,q.body,q.points,q.position,
        (SELECT count(*)>1 FROM final_exam_options o WHERE o.question_id=q.id AND o.is_correct) AS multiple_answers
       FROM final_exam_questions q WHERE q.exam_id=$1 ORDER BY q.position,q.id`,
      [exam.id]
    );
    const options = await client.query(
      `SELECT o.id,o.question_id,o.label,o.body FROM final_exam_options o
       JOIN final_exam_questions q ON q.id=o.question_id WHERE q.exam_id=$1 ORDER BY q.position,o.label`,
      [exam.id]
    );
    const selected = await client.query('SELECT question_id,option_id FROM final_exam_answers WHERE attempt_id=$1', [attempt.id]);
    return {
      server_now: new Date().toISOString(),
      exam: { id: exam.id, exam_type:exam.exam_type, code: exam.code, title: exam.title, instructions: exam.instructions, duration_minutes: exam.duration_minutes, status: exam.status, theme_name: exam.theme_name, group_name: exam.group_name },
      attempt,
      learner: { first_name: req.user.first_name, last_name: req.user.last_name, participant_code: req.user.participant_code },
      questions: questions.rows.map(question => ({ ...question, options: options.rows.filter(option => option.question_id === question.id), selected_option_ids: selected.rows.filter(item => item.question_id === question.id).map(item => item.option_id) }))
    };
  });
  res.set('Cache-Control', 'no-store').json(payload);
}));

app.put('/api/final-exams/:code/answers', requireLearner, asyncRoute(async (req, res) => {
  const code = requiredText(req.params.code, 'Code d’examen', 8).toUpperCase();
  const questionId = assertUuid(req.body?.question_id, 'Question');
  const optionIds = Array.isArray(req.body?.option_ids) ? [...new Set(req.body.option_ids)] : [];
  if (optionIds.length > 6 || optionIds.some(id => !isUuid(id))) fail(400, 'Réponse invalide.');
  await withTransaction(async client => {
    const exam = await finalExamByCode(client, code);
    const attemptResult = await client.query(
      `SELECT * FROM final_exam_attempts WHERE exam_id=$1 AND user_id=$2 FOR UPDATE`,
      [exam.id, req.user.id]
    );
    const attempt = attemptResult.rows[0];
    if (!attempt || attempt.submitted_at || exam.status !== 'open' || new Date(attempt.expires_at) <= new Date()) fail(409, 'L’examen est terminé ou le délai est dépassé.');
    const question = await client.query('SELECT id FROM final_exam_questions WHERE id=$1 AND exam_id=$2', [questionId, exam.id]);
    if (!question.rows[0]) fail(400, 'Question invalide.');
    if (optionIds.length) {
      const valid = await client.query('SELECT id FROM final_exam_options WHERE question_id=$1 AND id=ANY($2::uuid[])', [questionId, optionIds]);
      if (valid.rows.length !== optionIds.length) fail(400, 'Proposition invalide.');
      const correctCount = await client.query('SELECT count(*)::integer AS count FROM final_exam_options WHERE question_id=$1 AND is_correct', [questionId]);
      if (correctCount.rows[0].count <= 1 && optionIds.length > 1) fail(400, 'Une seule réponse est autorisée.');
    }
    await client.query('DELETE FROM final_exam_answers WHERE attempt_id=$1 AND question_id=$2', [attempt.id, questionId]);
    for (const optionId of optionIds) {
      await client.query('INSERT INTO final_exam_answers(attempt_id,question_id,option_id) VALUES($1,$2,$3)', [attempt.id, questionId, optionId]);
    }
  });
  res.json({ saved: true });
}));

app.post('/api/final-exams/:code/submit', requireLearner, asyncRoute(async (req, res) => {
  const code = requiredText(req.params.code, 'Code d’examen', 8).toUpperCase();
  const result = await withTransaction(async client => {
    const exam = await finalExamByCode(client, code);
    const attempt = await client.query('SELECT id FROM final_exam_attempts WHERE exam_id=$1 AND user_id=$2', [exam.id, req.user.id]);
    if (!attempt.rows[0]) fail(404, 'Tentative introuvable.');
    return finalizeExamAttempt(client, attempt.rows[0].id);
  });
  res.json(result);
}));

app.get('/api/practical-experiences', requireStaff, asyncRoute(async (req, res) => {
  const groupId = assertUuid(req.query?.group_id, 'Groupe');
  await trainingGroupForStaff(groupId, req.user);
  const result = await pool.query(
    `SELECT pe.*,u.first_name,u.last_name,u.participant_code,
      (SELECT cert.status FROM certificates cert
       WHERE cert.training_group_id=pe.group_id AND cert.user_id=pe.user_id AND cert.archived_at IS NULL LIMIT 1) AS certificate_status,
      (SELECT count(*)::integer FROM practical_experience_revisions revision WHERE revision.experience_id=pe.id) AS revision_count
     FROM practical_experiences pe JOIN app_users u ON u.id=pe.user_id
     WHERE pe.group_id=$1 AND pe.archived_at IS NULL ORDER BY pe.evaluated_at DESC`,
    [groupId]
  );
  res.json(result.rows);
}));

app.post('/api/practical-experiences', requireStaff, asyncRoute(async (req, res) => {
  const groupId = assertUuid(req.body?.group_id, 'Groupe');
  const userId = assertUuid(req.body?.user_id, 'Stagiaire');
  await trainingGroupForStaff(groupId, req.user);
  const member = await pool.query('SELECT 1 FROM training_group_participants WHERE group_id=$1 AND user_id=$2', [groupId, userId]);
  if (!member.rows[0]) fail(404, 'Ce stagiaire n’appartient pas au groupe sélectionné.');
  const name = requiredText(req.body?.name, 'Nom de l’expérience', 250);
  const score = Number(req.body?.score);
  const maxScore = Number(req.body?.max_score || 20);
  if (!Number.isFinite(score) || !Number.isFinite(maxScore) || maxScore <= 0 || score < 0 || score > maxScore) fail(400, 'Note ou barème invalide.');
  const result = await pool.query(
    `INSERT INTO practical_experiences(group_id,user_id,name,comment,score,max_score,evaluated_by)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [groupId, userId, name, String(req.body?.comment || '').trim() || null, score, maxScore, req.user.id]
  );
  res.status(201).json(result.rows[0]);
}));

app.patch('/api/practical-experiences/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Évaluation');
  if (['name', 'group_id', 'user_id'].some(key => key in (req.body || {}))) {
    fail(409, 'Le nom de l’expérience, le groupe et le stagiaire sont verrouillés après l’évaluation.');
  }
  const score = Number(req.body?.score);
  const maxScore = Number(req.body?.max_score || 20);
  if (!Number.isFinite(score) || !Number.isFinite(maxScore) || maxScore <= 0 || score < 0 || score > maxScore) fail(400, 'Note ou barème invalide.');
  const comment = String(req.body?.comment || '').trim() || null;
  const updated = await withTransaction(async client => {
    const current = await client.query(
      `SELECT pe.* FROM practical_experiences pe JOIN training_groups tg ON tg.id=pe.group_id
       WHERE pe.id=$1 AND pe.archived_at IS NULL AND ($2::boolean OR tg.instructor_id=$3) FOR UPDATE OF pe`,
      [id, req.user.role === 'superadmin', req.user.id]
    );
    const previous = current.rows[0];
    if (!previous) fail(404, 'Évaluation introuvable ou non autorisée.');
    await client.query(
      `INSERT INTO practical_experience_revisions(
        experience_id,old_comment,new_comment,old_score,new_score,old_max_score,new_max_score,changed_by
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, previous.comment, comment, previous.score, score, previous.max_score, maxScore, req.user.id]
    );
    const result = await client.query(
      `UPDATE practical_experiences SET comment=$1,score=$2,max_score=$3,evaluated_at=now(),evaluated_by=$4
       WHERE id=$5 RETURNING *`,
      [comment, score, maxScore, req.user.id, id]
    );
    const scoreChanged = Number(previous.score) !== score || Number(previous.max_score) !== maxScore;
    let outdatedCertificates = 0;
    if (scoreChanged) {
      const certificates = await client.query(
        `UPDATE certificates SET status='outdated'
         WHERE training_group_id=$1 AND user_id=$2 AND status='issued' RETURNING id`,
        [previous.group_id, previous.user_id]
      );
      outdatedCertificates = certificates.rowCount;
    }
    return { ...result.rows[0], certificate_marked_outdated: outdatedCertificates > 0 };
  });
  res.json(updated);
}));

app.get('/api/practical-experiences/:id/history', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Évaluation');
  const allowed = await pool.query(
    `SELECT 1 FROM practical_experiences pe JOIN training_groups tg ON tg.id=pe.group_id
     WHERE pe.id=$1 AND ($2::boolean OR tg.instructor_id=$3)`,
    [id, req.user.role === 'superadmin', req.user.id]
  );
  if (!allowed.rows[0]) fail(404, 'Évaluation introuvable ou non autorisée.');
  const result = await pool.query(
    `SELECT revision.*,concat_ws(' ',u.first_name,u.last_name) AS changed_by_name
     FROM practical_experience_revisions revision JOIN app_users u ON u.id=revision.changed_by
     WHERE revision.experience_id=$1 ORDER BY revision.changed_at DESC`,
    [id]
  );
  res.set('Cache-Control', 'no-store').json(result.rows);
}));

app.delete('/api/practical-experiences/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Évaluation');
  const result = await pool.query(
    `DELETE FROM practical_experiences pe USING training_groups tg
     WHERE pe.group_id=tg.id AND pe.id=$1 AND ($2::boolean OR tg.instructor_id=$3) RETURNING pe.id`,
    [id, req.user.role === 'superadmin', req.user.id]
  );
  if (!result.rows[0]) fail(404, 'Évaluation introuvable ou non autorisée.');
  res.status(204).end();
}));

app.post('/api/training-groups/:id/certificates/:userId', requireStaff, asyncRoute(async (req, res) => {
  const groupId = assertUuid(req.params.id, 'Groupe');
  const userId = assertUuid(req.params.userId, 'Stagiaire');
  const score = await certificateScoreForParticipant(groupId, userId, req.user);
  if (!score.eligible) fail(409, 'Le score global, bonus inclus, est inférieur au seuil de réussite.');
  const number = `TS-CERT-${new Date().getUTCFullYear()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const token = crypto.randomBytes(24).toString('base64url');
  const gradingSnapshot = JSON.stringify(score);
  await pool.query(
    `UPDATE certificates SET status='outdated'
     WHERE training_group_id=$1 AND user_id=ANY($2::uuid[]) AND user_id<>$3
       AND status='issued' AND archived_at IS NULL`,
    [groupId, score.profile_ids, score.canonical_user_id]
  );
  const result = await pool.query(
    `INSERT INTO certificates(training_group_id,user_id,certificate_number,public_token,global_score,status,issued_by,grading_snapshot,logo_asset_id)
     VALUES($1,$2,$3,$4,$5,'issued',$6,$7::jsonb,(SELECT logo_asset_id FROM organization_settings WHERE id=1))
     ON CONFLICT(training_group_id,user_id) DO UPDATE SET
       certificate_number=EXCLUDED.certificate_number,public_token=EXCLUDED.public_token,
       global_score=EXCLUDED.global_score,status='issued',issued_by=EXCLUDED.issued_by,
       grading_snapshot=EXCLUDED.grading_snapshot,logo_asset_id=EXCLUDED.logo_asset_id,
       issued_at=now(),revoked_at=NULL,archived_at=NULL,archived_by=NULL RETURNING *`,
    [groupId, score.canonical_user_id, number, token, score.global_score, req.user.id, gradingSnapshot]
  );
  res.status(201).json(result.rows[0]);
}));

app.post('/api/certificates/:id/revoke', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Certificat');
  const values = req.user.role === 'superadmin' ? [id] : [id, req.user.id];
  const ownership = req.user.role === 'superadmin' ? '' : ' AND tg.instructor_id=$2';
  const result = await pool.query(
    `UPDATE certificates cert SET status='revoked',revoked_at=now()
     FROM training_groups tg WHERE cert.training_group_id=tg.id AND cert.id=$1${ownership} RETURNING cert.id`,
    values
  );
  if (!result.rows[0]) fail(404, 'Certificat introuvable ou non autorisé.');
  res.status(204).end();
}));

app.get('/api/certificates/:id.pdf', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Certificat');
  const lookup = await pool.query('SELECT training_group_id FROM certificates WHERE id=$1', [id]);
  if (!lookup.rows[0]) fail(404, 'Certificat introuvable.');
  const certificates = await certificatesForGroup(lookup.rows[0].training_group_id, req.user, req, id);
  if (!certificates.length) fail(404, 'Ce certificat a été révoqué ou n’existe plus.');
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${certificates[0].certificate_number}.pdf"` });
  res.send(createCertificatesPdf(certificates));
}));

app.get('/api/training-groups/:id/certificates.pdf', requireStaff, asyncRoute(async (req, res) => {
  const groupId = assertUuid(req.params.id, 'Groupe');
  const certificates = await certificatesForGroup(groupId, req.user, req);
  if (!certificates.length) fail(404, 'Aucun certificat valide à télécharger pour ce groupe.');
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="certificats-groupe.pdf"' });
  res.send(createCertificatesPdf(certificates));
}));

app.get('/api/certificates/verify/:token', presentationLimiter, asyncRoute(async (req, res) => {
  const token = requiredText(req.params.token, 'Jeton de vérification', 100);
  const result = await pool.query(
    `SELECT cert.certificate_number,cert.global_score,cert.status,cert.issued_at,cert.revoked_at,
      u.first_name,u.last_name,t.name AS theme_name,tg.name AS group_name,tg.start_date,tg.end_date,
      concat_ws(' ',issuer.first_name,issuer.last_name) AS issuer_name
     FROM certificates cert JOIN app_users u ON u.id=cert.user_id
     JOIN training_groups tg ON tg.id=cert.training_group_id JOIN themes t ON t.id=tg.theme_id
     JOIN app_users issuer ON issuer.id=cert.issued_by WHERE cert.public_token=$1 AND cert.archived_at IS NULL`,
    [token]
  );
  if (!result.rows[0]) fail(404, 'Certificat introuvable.');
  res.set('Cache-Control', 'no-store').json(result.rows[0]);
}));

app.get('/api/participants', requireStaff, asyncRoute(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await participantsForStaff(req.user));
}));

app.get('/api/participants/export.csv', requireStaff, asyncRoute(async (req, res) => {
  const participants = await participantsForStaff(req.user);
  const rows = [
    ['Nom', 'Prénom', 'Code personnel', 'Date de création', 'Dernière activité', 'Quiz participés'],
    ...participants.map(participant => [
      participant.last_name,
      participant.first_name,
      participant.participant_code,
      participant.created_at,
      participant.last_activity,
      [...new Set(participant.participations.map(item => item.quiz_title))].join(' | ')
    ])
  ];
  const csv = `\uFEFF${rows.map(row => row.map(csvCell).join(';')).join('\r\n')}\r\n`;
  res.set({
    'Cache-Control': 'no-store',
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="participants-quiz.csv"'
  });
  res.send(csv);
}));

app.post('/api/participants/:id/regenerate-code', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Stagiaire');
  const ownershipClause = req.user.role === 'superadmin' ? '' : ' AND ls.instructor_id=$2';
  const ownershipValues = req.user.role === 'superadmin' ? [id] : [id, req.user.id];
  const allowed = await pool.query(
    `SELECT u.id FROM app_users u WHERE u.id=$1 AND u.role='learner' AND EXISTS (
       SELECT 1 FROM session_participants sp JOIN live_sessions ls ON ls.id=sp.session_id
       WHERE sp.user_id=u.id${ownershipClause}
     )`,
    ownershipValues
  );
  if (!allowed.rows[0]) fail(404, 'Stagiaire introuvable ou non autorisé.');
  const code = await generateParticipantCode();
  await pool.query('UPDATE app_users SET participant_code=$1 WHERE id=$2', [code, id]);
  res.json({ participant_code: code });
}));

app.patch('/api/participants/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Stagiaire');
  const firstName = requiredText(req.body?.first_name, 'Prénom', 100);
  const lastName = requiredText(req.body?.last_name, 'Nom', 100);
  const result = await pool.query(
    `UPDATE app_users u SET first_name=$1,last_name=$2
     WHERE u.id=$3 AND u.role='learner' AND u.archived_at IS NULL AND ($4::boolean OR EXISTS (
       SELECT 1 FROM session_participants sp JOIN live_sessions ls ON ls.id=sp.session_id
       WHERE sp.user_id=u.id AND ls.instructor_id=$5
     )) RETURNING u.id,u.first_name,u.last_name`,
    [firstName, lastName, id, req.user.role === 'superadmin', req.user.id]
  );
  if (!result.rows[0]) fail(404, 'Stagiaire introuvable ou non autorisé.');
  res.json(result.rows[0]);
}));

app.get('/api/catalog', requireStaff, asyncRoute(async (_req, res) => {
  const [themesResult, chaptersResult, quizzesResult, questionsResult, optionsResult] = await Promise.all([
    pool.query('SELECT id,name,description,position FROM themes WHERE is_active ORDER BY position,id'),
    pool.query('SELECT id,theme_id,title,description,position FROM chapters WHERE is_active ORDER BY position,id'),
    pool.query('SELECT id,chapter_id,title,default_duration_seconds,partial_credit_enabled FROM quizzes WHERE is_active ORDER BY title,id'),
    pool.query(`SELECT q.id,q.quiz_id,q.body,q.duration_seconds,q.position,q.explanation,q.difficulty,q.subtopic,
                       q.image_asset_id,ba.sha256 AS image_sha256
                FROM questions q LEFT JOIN branding_assets ba ON ba.id=q.image_asset_id
                WHERE q.is_active AND q.archived_at IS NULL ORDER BY q.position,q.id`),
    pool.query('SELECT id,question_id,label,body,is_correct FROM answer_options ORDER BY label')
  ]);
  const optionsByQuestion = new Map();
  for (const option of optionsResult.rows) {
    if (!optionsByQuestion.has(option.question_id)) optionsByQuestion.set(option.question_id, []);
    optionsByQuestion.get(option.question_id).push(option);
  }
  const questionsByQuiz = new Map();
  for (const question of questionsResult.rows) {
    question.answer_options = optionsByQuestion.get(question.id) || [];
    question.image_url = question.image_asset_id ? `/api/questions/${question.id}/image?v=${encodeURIComponent(question.image_sha256 || '')}` : null;
    if (!questionsByQuiz.has(question.quiz_id)) questionsByQuiz.set(question.quiz_id, []);
    questionsByQuiz.get(question.quiz_id).push(question);
  }
  const quizzesByChapter = new Map();
  for (const quiz of quizzesResult.rows) {
    quiz.questions = questionsByQuiz.get(quiz.id) || [];
    if (!quizzesByChapter.has(quiz.chapter_id)) quizzesByChapter.set(quiz.chapter_id, []);
    quizzesByChapter.get(quiz.chapter_id).push(quiz);
  }
  const chaptersByTheme = new Map();
  for (const chapter of chaptersResult.rows) {
    chapter.quizzes = quizzesByChapter.get(chapter.id) || [];
    if (!chaptersByTheme.has(chapter.theme_id)) chaptersByTheme.set(chapter.theme_id, []);
    chaptersByTheme.get(chapter.theme_id).push(chapter);
  }
  res.json(themesResult.rows.map(theme => ({ ...theme, chapters: chaptersByTheme.get(theme.id) || [] })));
}));

app.post('/api/themes', requireStaff, asyncRoute(async (req, res) => {
  const name = requiredText(req.body?.name, 'Nom du thème', 200);
  const existing = await pool.query('SELECT id,name FROM themes WHERE lower(name)=lower($1)', [name]);
  if (existing.rows[0]) return res.json(existing.rows[0]);
  const created = await pool.query(
    `INSERT INTO themes(name,position) VALUES($1,(SELECT COALESCE(max(position),0)+1 FROM themes)) RETURNING id,name`,
    [name]
  );
  res.status(201).json(created.rows[0]);
}));

app.post('/api/themes/:id/chapters', requireStaff, asyncRoute(async (req, res) => {
  const themeId = assertUuid(req.params.id, 'Thème');
  const title = requiredText(req.body?.title, 'Titre du chapitre', 250);
  const partialCreditEnabled = Boolean(req.body?.partial_credit_enabled);
  const result = await withTransaction(async client => {
    const theme = await client.query('SELECT id FROM themes WHERE id=$1 FOR UPDATE', [themeId]);
    if (!theme.rows[0]) fail(404, 'Thème introuvable.');
    const chapter = await client.query(
      `INSERT INTO chapters(theme_id,title,position)
       VALUES($1,$2,(SELECT COALESCE(max(position),0)+1 FROM chapters WHERE theme_id=$1)) RETURNING *`,
      [themeId, title]
    );
    const quiz = await client.query(
      `INSERT INTO quizzes(chapter_id,title,default_duration_seconds,partial_credit_enabled) VALUES($1,$2,30,$3) RETURNING *`,
      [chapter.rows[0].id, `Quiz · ${title}`, partialCreditEnabled]
    );
    return { chapter: chapter.rows[0], quiz: quiz.rows[0] };
  });
  res.status(201).json(result);
}));

app.post('/api/quizzes/:id/questions', requireStaff, asyncRoute(async (req, res) => {
  const quizId = assertUuid(req.params.id, 'Quiz');
  const body = requiredText(req.body?.body, 'Question', 2000);
  const answers = Array.isArray(req.body?.answers) ? req.body.answers.map((answer, index) => requiredText(answer, `Proposition ${index + 1}`, 500)) : [];
  const correct = Array.isArray(req.body?.correct) ? [...new Set(req.body.correct.map(Number))] : [];
  const seconds = Number(req.body?.seconds || 30);
  if (answers.length < 2 || answers.length > 6) fail(400, 'Entre deux et six propositions sont requises.');
  if (!correct.length || correct.some(index => !Number.isInteger(index) || index < 0 || index >= answers.length)) fail(400, 'Bonne réponse invalide.');
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 3600) fail(400, 'Durée invalide.');
  const questionId = await withTransaction(async client => {
    const quiz = await client.query('SELECT id FROM quizzes WHERE id=$1 FOR UPDATE', [quizId]);
    if (!quiz.rows[0]) fail(404, 'Quiz introuvable.');
    const question = await client.query(
      `INSERT INTO questions(quiz_id,body,duration_seconds,position,explanation,difficulty,subtopic)
       VALUES($1,$2,$3,(SELECT COALESCE(max(position),0)+1 FROM questions WHERE quiz_id=$1),$4,1,'Général') RETURNING id`,
      [quizId, body, seconds, req.body?.explanation || null]
    );
    for (let index = 0; index < answers.length; index += 1) {
      await client.query(
        'INSERT INTO answer_options(question_id,label,body,is_correct) VALUES($1,$2,$3,$4)',
        [question.rows[0].id, answerLabels[index], answers[index], correct.includes(index)]
      );
    }
    return question.rows[0].id;
  });
  res.status(201).json({ id: questionId });
}));

app.patch('/api/questions/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Question');
  const body = requiredText(req.body?.body, 'Question', 2000);
  const answers = Array.isArray(req.body?.answers)
    ? req.body.answers.map((answer, index) => requiredText(answer, `Proposition ${index + 1}`, 500))
    : null;
  const correct = Array.isArray(req.body?.correct) ? [...new Set(req.body.correct.map(Number))] : null;
  const seconds = req.body?.seconds === undefined ? null : Number(req.body.seconds);
  if (answers && (answers.length < 2 || answers.length > 6)) fail(400, 'Entre deux et six propositions sont requises.');
  if (correct && (!correct.length || correct.some(index => !Number.isInteger(index) || index < 0 || index >= (answers?.length || 0)))) {
    fail(400, 'Bonne réponse invalide.');
  }
  if (seconds !== null && (!Number.isInteger(seconds) || seconds < 5 || seconds > 3600)) fail(400, 'Durée invalide.');
  if ((answers && !correct) || (!answers && correct)) fail(400, 'Les propositions et les bonnes réponses doivent être enregistrées ensemble.');

  await withTransaction(async client => {
    const existing = await client.query('SELECT id,duration_seconds FROM questions WHERE id=$1 FOR UPDATE', [id]);
    if (!existing.rows[0]) fail(404, 'Question introuvable.');
    await client.query(
      'UPDATE questions SET body=$1,duration_seconds=$2,explanation=$3 WHERE id=$4',
      [body, seconds ?? existing.rows[0].duration_seconds, req.body?.explanation ?? null, id]
    );
    if (!answers) return;
    const removedLabels = answerLabels.slice(answers.length).split('');
    if (removedLabels.length) {
      const usedRemovedOption = await client.query(
        `SELECT 1 FROM answer_options option
         WHERE option.question_id=$1 AND option.label::text=ANY($2::text[])
           AND (EXISTS(SELECT 1 FROM live_answers answer WHERE answer.option_id=option.id)
             OR EXISTS(SELECT 1 FROM live_answer_drafts draft WHERE draft.option_id=option.id))
         LIMIT 1`,
        [id, removedLabels]
      );
      if (usedRemovedOption.rows[0]) fail(409, 'Impossible de réduire le nombre de propositions : une proposition à retirer possède déjà des réponses enregistrées.');
    }
    for (let index = 0; index < answers.length; index += 1) {
      const updated = await client.query(
        'UPDATE answer_options SET body=$1,is_correct=$2 WHERE question_id=$3 AND label=$4 RETURNING id',
        [answers[index], correct.includes(index), id, answerLabels[index]]
      );
      if (!updated.rows[0]) {
        await client.query(
          'INSERT INTO answer_options(question_id,label,body,is_correct) VALUES($1,$2,$3,$4)',
          [id, answerLabels[index], answers[index], correct.includes(index)]
        );
      }
    }
    await client.query(
      'DELETE FROM answer_options WHERE question_id=$1 AND NOT (label::text=ANY($2::text[]))',
      [id, answerLabels.slice(0, answers.length).split('')]
    );
  });
  res.json({ id });
}));

app.get('/api/questions/:id/image', asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT ba.data,ba.mime_type,ba.sha256
     FROM questions q JOIN branding_assets ba ON ba.id=q.image_asset_id
     WHERE q.id=$1`,
    [assertUuid(req.params.id, 'Question')]
  );
  const image = result.rows[0];
  if (!image) fail(404, 'Image introuvable.');
  const etag = `"${image.sha256}"`;
  if (req.get('if-none-match') === etag) return res.status(304).end();
  res.set({
    'Cache-Control': 'public, max-age=3600',
    'Content-Type': image.mime_type,
    'Content-Length': String(image.data.length),
    ETag: etag
  }).send(image.data);
}));

app.put('/api/questions/:id/image', requireStaff, sensitiveLimiter, asyncRoute(async (req, res) => {
  const questionId = assertUuid(req.params.id, 'Question');
  const image = questionImagePayload(req.body);
  const sha256 = crypto.createHash('sha256').update(image.data).digest('hex');
  const saved = await withTransaction(async client => {
    const existing = await client.query('SELECT id,image_asset_id FROM questions WHERE id=$1 FOR UPDATE', [questionId]);
    if (!existing.rows[0]) fail(404, 'Question introuvable.');
    const asset = await client.query(
      `INSERT INTO branding_assets(sha256,mime_type,file_name,data,created_by)
       VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(sha256) DO UPDATE SET file_name=EXCLUDED.file_name
       RETURNING id,sha256,file_name`,
      [sha256, image.mimeType, image.fileName, image.data, req.user.id]
    );
    const assetId = asset.rows[0].id;
    await client.query('UPDATE questions SET image_asset_id=$1 WHERE id=$2', [assetId, questionId]);
    const previousId = existing.rows[0].image_asset_id;
    if (previousId && previousId !== assetId) {
      await client.query(
        `DELETE FROM branding_assets ba
         WHERE ba.id=$1
           AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.image_asset_id=ba.id)
           AND NOT EXISTS (SELECT 1 FROM organization_settings os WHERE os.logo_asset_id=ba.id OR os.privacy_policy_asset_id=ba.id OR os.data_processing_notice_asset_id=ba.id)
           AND NOT EXISTS (SELECT 1 FROM privacy_document_versions version WHERE version.asset_id=ba.id)`,
        [previousId]
      );
    }
    return asset.rows[0];
  });
  res.json({ ...saved, image_url: `/api/questions/${questionId}/image?v=${sha256}` });
}));

app.delete('/api/questions/:id/image', requireStaff, sensitiveLimiter, asyncRoute(async (req, res) => {
  const questionId = assertUuid(req.params.id, 'Question');
  await withTransaction(async client => {
    const existing = await client.query('SELECT image_asset_id FROM questions WHERE id=$1 FOR UPDATE', [questionId]);
    if (!existing.rows[0]) fail(404, 'Question introuvable.');
    await client.query('UPDATE questions SET image_asset_id=NULL WHERE id=$1', [questionId]);
    if (existing.rows[0].image_asset_id) {
      await client.query(
        `DELETE FROM branding_assets ba
         WHERE ba.id=$1
           AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.image_asset_id=ba.id)
           AND NOT EXISTS (SELECT 1 FROM organization_settings os WHERE os.logo_asset_id=ba.id OR os.privacy_policy_asset_id=ba.id OR os.data_processing_notice_asset_id=ba.id)
           AND NOT EXISTS (SELECT 1 FROM privacy_document_versions version WHERE version.asset_id=ba.id)`,
        [existing.rows[0].image_asset_id]
      );
    }
  });
  res.status(204).end();
}));

app.delete('/api/questions/:id', requireStaff, asyncRoute(async (req, res) => {
  const result = await pool.query(
    'DELETE FROM questions WHERE id=$1 RETURNING id',
    [assertUuid(req.params.id, 'Question')]
  );
  if (!result.rows[0]) fail(404, 'Question introuvable.');
  res.status(204).end();
}));

app.patch('/api/options/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Proposition');
  const body = requiredText(req.body?.body, 'Proposition', 500);
  const result = await pool.query('UPDATE answer_options SET body=$1 WHERE id=$2 RETURNING id', [body, id]);
  if (!result.rows[0]) fail(404, 'Proposition introuvable.');
  res.status(204).end();
}));

app.delete('/api/themes/:id', requireStaff, asyncRoute(async (req, res) => {
  const result = await pool.query('DELETE FROM themes WHERE id=$1 RETURNING id', [assertUuid(req.params.id, 'Thème')]);
  if (!result.rows[0]) fail(404, 'Thème introuvable.');
  res.status(204).end();
}));

app.delete('/api/chapters/:id', requireStaff, asyncRoute(async (req, res) => {
  const result = await pool.query('DELETE FROM chapters WHERE id=$1 RETURNING id', [assertUuid(req.params.id, 'Chapitre')]);
  if (!result.rows[0]) fail(404, 'Chapitre introuvable.');
  res.status(204).end();
}));

app.get('/api/live-sessions', requireStaff, asyncRoute(async (req, res) => {
  await closeExpiredQuestions();
  const scope = staffScope(req.user);
  const activeScope = `${scope.clause ? `${scope.clause} AND` : ' WHERE'} archived_at IS NULL
    AND (group_id IS NULL OR EXISTS (SELECT 1 FROM training_groups tg WHERE tg.id=live_sessions.group_id AND tg.archived_at IS NULL))`;
  const sessionsResult = await pool.query(
    `SELECT id,code,quiz_id,group_id,show_podium,podium_visible,status,current_question_id,question_started_at,question_ends_at,capacity,created_at,ended_at
     FROM live_sessions${activeScope} ORDER BY created_at DESC`,
    scope.values
  );
  const sessions = sessionsResult.rows;
  if (!sessions.length) return res.json([]);
  const ids = sessions.map(session => session.id);
  const [participantsResult, answersResult, submissionsResult] = await Promise.all([
    pool.query(
      `SELECT sp.id,sp.session_id,sp.status,sp.user_id,sp.show_on_podium,sp.podium_alias,u.first_name,u.last_name
       FROM session_participants sp JOIN app_users u ON u.id=sp.user_id WHERE sp.session_id=ANY($1::uuid[])`,
      [ids]
    ),
    pool.query('SELECT id,session_id,question_id,participant_id,option_id FROM live_answers WHERE session_id=ANY($1::uuid[])', [ids]),
    pool.query('SELECT id,session_id,question_id,participant_id,is_correct,points_earned FROM live_answer_submissions WHERE session_id=ANY($1::uuid[])', [ids])
  ]);
  res.json(sessions.map(session => ({
    ...session,
    session_participants: participantsResult.rows.filter(p => p.session_id === session.id).map(p => ({
      id: p.id, session_id: p.session_id, status: p.status, user_id: p.user_id,
      show_on_podium: p.show_on_podium, podium_alias: p.podium_alias,
      app_users: { id: p.user_id, first_name: p.first_name, last_name: p.last_name }
    })),
    live_answers: answersResult.rows.filter(answer => answer.session_id === session.id),
    live_answer_submissions: submissionsResult.rows.filter(answer => answer.session_id === session.id)
  })));
}));

app.post('/api/live-sessions', requireStaff, asyncRoute(async (req, res) => {
  const code = requiredText(req.body?.code, 'Code', 8).toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) fail(400, 'Code de session invalide.');
  const quizId = assertUuid(req.body?.quiz_id, 'Quiz');
  const groupId = assertUuid(req.body?.group_id, 'Groupe de formation');
  const group = await trainingGroupForStaff(groupId, req.user);
  if (group.status === 'finished') fail(409, 'Ce groupe est terminé.');
  const quiz = await pool.query(
    `SELECT q.id,c.theme_id FROM quizzes q JOIN chapters c ON c.id=q.chapter_id
     WHERE q.id=$1 AND q.is_active AND c.is_active`,
    [quizId]
  );
  if (!quiz.rows[0]) fail(404, 'Quiz introuvable.');
  if (quiz.rows[0].theme_id !== group.theme_id) fail(400, 'Ce quiz n’appartient pas au thème du groupe.');
  const created = await pool.query(
    `INSERT INTO live_sessions(code,quiz_id,group_id,instructor_id,show_podium,status)
     VALUES($1,$2,$3,$4,true,'waiting') RETURNING *`,
    [code, quizId, groupId, req.user.id]
  );
  res.status(201).json(created.rows[0]);
}));

app.post('/api/live-sessions/:id/start-question', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Session');
  const questionId = assertUuid(req.body?.question_id, 'Question');
  const result = await pool.query(
    `UPDATE live_sessions session SET status='live',podium_visible=false,current_question_id=q.id,
       question_started_at=now(),question_ends_at=now()+(q.duration_seconds * interval '1 second')
     FROM questions q
     WHERE session.id=$1 AND q.id=$2 AND q.quiz_id=session.quiz_id
       AND ($3::boolean OR session.instructor_id=$4)
     RETURNING session.id,session.question_started_at,session.question_ends_at`,
    [id, questionId, req.user.role === 'superadmin', req.user.id]
  );
  if (!result.rows[0]) fail(404, 'Session ou question introuvable, ou session non autorisée.');
  res.json(result.rows[0]);
}));

app.patch('/api/live-sessions/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Session');
  const ownership = await pool.query('SELECT id,quiz_id,instructor_id,show_podium FROM live_sessions WHERE id=$1', [id]);
  const session = ownership.rows[0];
  if (!session) fail(404, 'Session introuvable.');
  if (req.user.role !== 'superadmin' && session.instructor_id !== req.user.id) fail(403, 'Session non autorisée.');
  const allowed = ['status', 'current_question_id', 'question_started_at', 'question_ends_at', 'ended_at', 'podium_visible'];
  const fields = [];
  const values = [];
  for (const key of allowed) {
    if (!(key in (req.body || {}))) continue;
    let value = req.body[key];
    if (key === 'status' && !['waiting', 'live', 'polling', 'finished'].includes(value)) fail(400, 'État de session invalide.');
    if (key === 'podium_visible') {
      value = Boolean(value);
      if (value && !session.show_podium) await pool.query('UPDATE live_sessions SET show_podium=true WHERE id=$1', [id]);
    }
    if (key === 'current_question_id' && value !== null) {
      assertUuid(value, 'Question');
      const question = await pool.query('SELECT id FROM questions WHERE id=$1 AND quiz_id=$2', [value, session.quiz_id]);
      if (!question.rows[0]) fail(400, 'Cette question n’appartient pas au quiz.');
    }
    values.push(value);
    fields.push(`${key}=$${values.length}`);
  }
  if (!fields.length) fail(400, 'Aucune modification valide.');
  values.push(id);
  await pool.query(`UPDATE live_sessions SET ${fields.join(',')} WHERE id=$${values.length}`, values);
  res.status(204).end();
}));

app.delete('/api/live-sessions/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Session');
  const scope = req.user.role === 'superadmin' ? '' : ' AND instructor_id=$2';
  const values = req.user.role === 'superadmin' ? [id] : [id, req.user.id];
  const result = await pool.query(`DELETE FROM live_sessions WHERE id=$1${scope} RETURNING id`, values);
  if (!result.rows[0]) fail(404, 'Session introuvable ou non autorisée.');
  res.status(204).end();
}));

app.post('/api/live-participants/:id/approve', requireStaff, asyncRoute(async (req, res) => {
  const participantId = assertUuid(req.params.id, 'Stagiaire');
  await withTransaction(async client => {
    const result = await client.query(
      `SELECT sp.id,sp.status,ls.id AS session_id,ls.capacity,ls.instructor_id
       FROM session_participants sp JOIN live_sessions ls ON ls.id=sp.session_id
       WHERE sp.id=$1 FOR UPDATE OF sp,ls`,
      [participantId]
    );
    const participant = result.rows[0];
    if (!participant) fail(404, 'Stagiaire introuvable.');
    if (req.user.role !== 'superadmin' && participant.instructor_id !== req.user.id) fail(403, 'Session non autorisée.');
    if (participant.status === 'joined') return;
    const joined = await client.query("SELECT count(*)::integer AS count FROM session_participants WHERE session_id=$1 AND status='joined'", [participant.session_id]);
    if (joined.rows[0].count >= participant.capacity) fail(409, 'La capacité de la session est atteinte.');
    await client.query("UPDATE session_participants SET status='joined' WHERE id=$1", [participantId]);
  });
  res.status(204).end();
}));

app.patch('/api/live-participants/:id/podium', requireStaff, asyncRoute(async (req, res) => {
  const participantId = assertUuid(req.params.id, 'Stagiaire');
  const showOnPodium = req.body?.show_on_podium;
  if (typeof showOnPodium !== 'boolean') fail(400, 'Choix de classement invalide.');
  if (req.body?.oral_confirmation !== true) fail(400, 'Confirmez que ce changement est demandé oralement par le stagiaire.');
  const updated = await withTransaction(async client => {
    const result = await client.query(
      `SELECT sp.id,sp.session_id,sp.podium_alias,sp.show_on_podium,sp.user_id,ls.instructor_id,u.first_name,u.last_name,u.podium_alias AS saved_podium_alias
       FROM session_participants sp JOIN live_sessions ls ON ls.id=sp.session_id
       JOIN app_users u ON u.id=sp.user_id WHERE sp.id=$1 FOR UPDATE OF sp,u`,
      [participantId]
    );
    const participant = result.rows[0];
    if (!participant) fail(404, 'Stagiaire introuvable.');
    if (req.user.role !== 'superadmin' && participant.instructor_id !== req.user.id) fail(403, 'Session non autorisée.');
    const alias = showOnPodium
      ? normalizePodiumAlias(req.body?.podium_alias || participant.saved_podium_alias, true)
      : normalizePodiumAlias(participant.podium_alias || participant.saved_podium_alias, false);
    const saved = await client.query(
      `UPDATE session_participants SET show_on_podium=$1,podium_alias=$2,
       podium_consent_at=CASE WHEN $1 THEN now() ELSE NULL END,
       podium_consent_changed_at=now(),podium_consent_changed_by=$4,podium_consent_source='instructor_oral'
       WHERE id=$3 RETURNING id,show_on_podium,podium_alias`,
      [showOnPodium, alias, participantId, req.user.id]
    );
    await client.query(
      `UPDATE app_users SET podium_opt_in=$1,podium_alias=COALESCE($2,podium_alias),podium_preference_set_at=now() WHERE id=$3`,
      [showOnPodium, alias, participant.user_id]
    );
    return { ...participant, ...saved.rows[0] };
  });
  res.locals.audit = {
    action: showOnPodium ? 'podium.consent_enable' : 'podium.consent_withdraw',
    entityType: 'session_participant', entityId: participantId,
    summary: `${showOnPodium ? 'Ajout' : 'Retrait'} de ${updated.first_name} ${updated.last_name} au classement à sa demande orale`,
    metadata: { podium_alias: updated.podium_alias }
  };
  res.json({ id: updated.id, show_on_podium: updated.show_on_podium, podium_alias: updated.podium_alias });
}));

// Public, collective-only state used by the PowerPoint content add-in.
// It intentionally excludes participant identities and individual answers.
app.get('/api/presentation/state', presentationLimiter, asyncRoute(async (req, res) => {
  await closeExpiredQuestions();
  const code = requiredText(req.query?.code, 'Code', 8).toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) fail(400, 'Code de session invalide.');

  const base = await pool.query(
    `SELECT ls.id,ls.code,ls.status,ls.current_question_id,ls.question_started_at,ls.question_ends_at,
      ls.show_podium,ls.podium_visible,
      qz.title AS quiz_title,c.title AS chapter_title,t.name AS theme_name
     FROM live_sessions ls
     JOIN quizzes qz ON qz.id=ls.quiz_id
     JOIN chapters c ON c.id=qz.chapter_id
     JOIN themes t ON t.id=c.theme_id
     LEFT JOIN training_groups tg ON tg.id=ls.group_id
     WHERE ls.code=$1 AND ls.archived_at IS NULL AND (tg.id IS NULL OR tg.archived_at IS NULL)`,
    [code]
  );
  const session = base.rows[0];
  if (!session) fail(404, 'Session introuvable.');

  const reviewing = session.status === 'waiting' && Boolean(session.current_question_id && session.question_started_at);
  const counts = await pool.query(
    `SELECT
      count(*) FILTER (WHERE status='joined')::integer AS joined_count,
      count(*) FILTER (WHERE status='waiting_list')::integer AS waiting_count
     FROM session_participants WHERE session_id=$1`,
    [session.id]
  );

  let question = null;
  let pollResults = [];
  let podium = [];
  let answeredCount = 0;
  if (session.current_question_id) {
    const questionResult = await pool.query(
      `SELECT q.id,q.body,q.duration_seconds,q.position,q.image_asset_id,ba.sha256 AS image_sha256,
        (SELECT count(*)>1 FROM answer_options c WHERE c.question_id=q.id AND c.is_correct) AS multiple_answers
       FROM questions q LEFT JOIN branding_assets ba ON ba.id=q.image_asset_id WHERE q.id=$1`,
      [session.current_question_id]
    );
    question = questionResult.rows[0] || null;
    if (question) {
      question.image_url = question.image_asset_id ? `/api/questions/${question.id}/image?v=${encodeURIComponent(question.image_sha256 || '')}` : null;
      const options = await pool.query(
        'SELECT id,label,body,is_correct FROM answer_options WHERE question_id=$1 ORDER BY label',
        [question.id]
      );
      question.options = options.rows.map(option => reviewing
        ? option
        : { id: option.id, label: option.label, body: option.body });

      const answered = await pool.query(
        `SELECT count(*)::integer AS count
         FROM live_answer_submissions las
         JOIN session_participants sp ON sp.id=las.participant_id
         WHERE las.session_id=$1 AND las.question_id=$2 AND sp.status='joined'`,
        [session.id, question.id]
      );
      answeredCount = answered.rows[0].count;

      if (session.status === 'polling' || reviewing) {
        const polls = await pool.query(
          `SELECT ao.label,count(la.id)::integer AS response_count
           FROM answer_options ao LEFT JOIN live_answers la
             ON la.option_id=ao.id AND la.session_id=$1 AND la.question_id=$2
           WHERE ao.question_id=$2 GROUP BY ao.label ORDER BY ao.label`,
          [session.id, question.id]
        );
        pollResults = polls.rows;
      }
    }
  }

  if (session.show_podium && session.podium_visible) {
    const ranking = await pool.query(
      `SELECT sp.podium_alias,
         COALESCE(sum(CASE WHEN answered_question.position <= current_question.position
           AND answered_question.is_active AND answered_question.archived_at IS NULL
           THEN CASE WHEN las.is_correct AND COALESCE(las.points_earned,0)=0 THEN 1 ELSE COALESCE(las.points_earned,0) END
           ELSE 0 END),0)::numeric AS earned_points,
         (SELECT count(*)::integer FROM questions completed_question
          WHERE completed_question.quiz_id=ls.quiz_id AND completed_question.position <= current_question.position
            AND completed_question.is_active AND completed_question.archived_at IS NULL) AS completed_count,
         sp.joined_at
       FROM session_participants sp
       JOIN live_sessions ls ON ls.id=sp.session_id
       JOIN questions current_question ON current_question.id=ls.current_question_id
       LEFT JOIN live_answer_submissions las ON las.participant_id=sp.id AND las.session_id=sp.session_id
       LEFT JOIN questions answered_question ON answered_question.id=las.question_id
       WHERE sp.session_id=$1 AND sp.status='joined' AND sp.show_on_podium
         AND sp.podium_alias IS NOT NULL AND sp.podium_alias !~ '^Joueur-[A-F0-9]{6}$'
       GROUP BY sp.id,sp.podium_alias,sp.joined_at,ls.quiz_id,current_question.position
       ORDER BY (COALESCE(sum(CASE WHEN answered_question.position <= current_question.position
           AND answered_question.is_active AND answered_question.archived_at IS NULL
           THEN CASE WHEN las.is_correct AND COALESCE(las.points_earned,0)=0 THEN 1 ELSE COALESCE(las.points_earned,0) END
           ELSE 0 END),0) /
         NULLIF((SELECT count(*) FROM questions completed_question
           WHERE completed_question.quiz_id=ls.quiz_id AND completed_question.position <= current_question.position
             AND completed_question.is_active AND completed_question.archived_at IS NULL),0)) DESC,
         sp.joined_at ASC`,
      [session.id]
    );
    podium = ranking.rows.map((item, index) => {
      const earned = Number(item.earned_points || 0);
      const completed = Number(item.completed_count || 0);
      return { rank: index + 1, alias: item.podium_alias, score_percent: completed ? Math.round((earned * 100 / completed) * 10) / 10 : 0 };
    });
  }

  const participantCounts = counts.rows[0];
  res.set('Cache-Control', 'no-store');
  res.json({
    server_now: new Date().toISOString(),
    code: session.code,
    status: session.status,
    theme_name: session.theme_name,
    chapter_title: session.chapter_title,
    quiz_title: session.quiz_title,
    question_started_at: session.question_started_at,
    question_ends_at: session.question_ends_at,
    show_podium: session.show_podium,
    podium_visible: session.podium_visible,
    podium,
    reviewing,
    question,
    poll_results: pollResults,
    joined_count: participantCounts.joined_count,
    waiting_count: participantCounts.waiting_count,
    answered_count: answeredCount
  });
}));

async function attachLearnerToLiveSession(client, code, userId, showOnPodium, podiumAlias) {
  const preferenceResult = await client.query(
    'SELECT podium_alias,podium_opt_in,podium_preference_set_at FROM app_users WHERE id=$1 FOR UPDATE',
    [userId]
  );
  const preference = preferenceResult.rows[0];
  if (!preference) fail(404, 'Stagiaire introuvable.');
  const explicitChoice = typeof showOnPodium === 'boolean';
  const providedAlias = normalizePodiumAlias(podiumAlias, false);
  const effectiveChoice = explicitChoice ? showOnPodium : (preference.podium_preference_set_at ? preference.podium_opt_in : false);
  const effectiveAlias = effectiveChoice
    ? normalizePodiumAlias(providedAlias || preference.podium_alias, true)
    : (providedAlias || normalizePodiumAlias(preference.podium_alias, false));

  if (explicitChoice || providedAlias) {
    await client.query(
      `UPDATE app_users SET podium_opt_in=$1,podium_alias=COALESCE($2,podium_alias),podium_preference_set_at=now() WHERE id=$3`,
      [effectiveChoice, effectiveAlias, userId]
    );
  }

  const sessionResult = await client.query(
    `SELECT ls.id,ls.status,ls.group_id FROM live_sessions ls LEFT JOIN training_groups tg ON tg.id=ls.group_id
     WHERE ls.code=$1 AND ls.archived_at IS NULL AND (tg.id IS NULL OR tg.archived_at IS NULL) FOR UPDATE OF ls`,
    [code]
  );
  const session = sessionResult.rows[0];
  if (!session) fail(404, 'Session introuvable.');
  const existing = await client.query(
    'SELECT id,status FROM session_participants WHERE session_id=$1 AND user_id=$2',
    [session.id, userId]
  );
  if (session.status === 'finished') {
    if (!existing.rows[0]) fail(404, 'Cette session est terminée.');
    return existing.rows[0];
  }
  if (session.group_id) {
    await client.query(
      `INSERT INTO training_group_participants(group_id,user_id) VALUES($1,$2)
       ON CONFLICT(group_id,user_id) DO NOTHING`,
      [session.group_id, userId]
    );
  }
  if (existing.rows[0]) {
    const updated = await client.query(
      `UPDATE session_participants SET show_on_podium=$1,podium_alias=$2,
        podium_consent_at=CASE WHEN $1 THEN COALESCE(podium_consent_at,now()) ELSE NULL END,
        podium_consent_changed_at=CASE WHEN show_on_podium IS DISTINCT FROM $1 OR podium_alias IS DISTINCT FROM $2 THEN now() ELSE podium_consent_changed_at END,
        podium_consent_changed_by=CASE WHEN show_on_podium IS DISTINCT FROM $1 OR podium_alias IS DISTINCT FROM $2 THEN $3 ELSE podium_consent_changed_by END,
        podium_consent_source=CASE WHEN show_on_podium IS DISTINCT FROM $1 OR podium_alias IS DISTINCT FROM $2 THEN 'learner_form' ELSE podium_consent_source END
       WHERE id=$4 RETURNING id,status,show_on_podium,podium_alias`,
      [effectiveChoice, effectiveAlias, userId, existing.rows[0].id]
    );
    return updated.rows[0];
  }
  const participant = await client.query(
    `INSERT INTO session_participants(session_id,user_id,status,show_on_podium,podium_alias,
       podium_consent_at,podium_consent_changed_at,podium_consent_changed_by,podium_consent_source)
     VALUES($1,$2,'waiting_list',$3,$4,CASE WHEN $3 THEN now() ELSE NULL END,now(),$2,'learner_form')
     RETURNING id,status,show_on_podium,podium_alias`,
    [session.id, userId, effectiveChoice, effectiveAlias]
  );
  return participant.rows[0];
}

async function replaceLearnerCookie(req, res, userId) {
  const oldRaw = req.cookies?.quiz_learner;
  if (oldRaw) await pool.query('DELETE FROM auth_sessions WHERE token_hash=$1', [tokenHash(oldRaw)]);
  await issueSession(res, userId, 'learner');
}

async function rejectExistingLearnerIdentity(client, code, firstName, lastName) {
  const sessionResult = await client.query(
    `SELECT ls.id,ls.group_id
     FROM live_sessions ls
     LEFT JOIN training_groups tg ON tg.id=ls.group_id
     WHERE ls.code=$1 AND ls.archived_at IS NULL AND (tg.id IS NULL OR tg.archived_at IS NULL)`,
    [code]
  );
  const session = sessionResult.rows[0];
  if (!session) fail(404, 'Session introuvable.');

  const identityKey = participantIdentityKey({ first_name:firstName, last_name:lastName });
  const identityScope = session.group_id || session.id;
  const lockIdentity = Buffer.from(identityKey, 'utf8').toString('base64url');
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
    [`learner-identity:${identityScope}:${lockIdentity}`]
  );

  const candidates = session.group_id
    ? await client.query(
      `SELECT DISTINCT u.id,u.first_name,u.last_name
       FROM training_group_participants tgp
       JOIN app_users u ON u.id=tgp.user_id
       WHERE tgp.group_id=$1 AND u.role='learner' AND u.archived_at IS NULL`,
      [session.group_id]
    )
    : await client.query(
      `SELECT DISTINCT u.id,u.first_name,u.last_name
       FROM session_participants sp
       JOIN app_users u ON u.id=sp.user_id
       WHERE sp.session_id=$1 AND u.role='learner' AND u.archived_at IS NULL`,
      [session.id]
    );

  if (matchingParticipantProfiles(candidates.rows, { first_name:firstName, last_name:lastName }).length) {
    fail(409, 'Un profil portant ce nom et ce prénom existe déjà dans ce groupe. Saisissez votre code personnel ou demandez de l’aide à l’instructeur.');
  }
}

app.post('/api/learner/join', joinLimiter, asyncRoute(async (req, res) => {
  requirePrivacyAcknowledgements(req.body);
  const documentVersions = await currentPrivacyDocumentVersions();
  const code = requiredText(req.body?.code, 'Code', 8).toUpperCase();
  const firstName = requiredText(req.body?.first_name, 'Prénom', 100);
  const lastName = requiredText(req.body?.last_name, 'Nom', 100);
  const showOnPodium = req.body?.show_on_podium === true;
  const podiumAlias = showOnPodium ? normalizePodiumAlias(req.body?.podium_alias, true) : null;
  const joined = await withTransaction(async client => {
    await rejectExistingLearnerIdentity(client, code, firstName, lastName);
    const participantCode = await generateParticipantCode(client);
    const created = await client.query(
      `INSERT INTO app_users(first_name,last_name,participant_code,role,podium_alias,podium_opt_in,podium_preference_set_at)
       VALUES($1,$2,$3,'learner',$4,$5,now()) RETURNING id,first_name,last_name,participant_code,podium_alias,podium_opt_in,podium_preference_set_at`,
      [firstName, lastName, participantCode, podiumAlias, showOnPodium]
    );
    const learner = created.rows[0];
    await recordPrivacyAcknowledgements(client, learner.id, documentVersions);
    const participant = await attachLearnerToLiveSession(client, code, learner.id, showOnPodium, podiumAlias);
    return { learner, participant };
  });
  await replaceLearnerCookie(req, res, joined.learner.id);
  await writeAudit({
    req, actor: { id: joined.learner.id, role: 'learner' }, action: 'learner.privacy_acknowledged',
    entityType: 'participant', entityId: joined.learner.id, summary: 'Première information RGPD et prise de connaissance de la politique',
    metadata: { document_versions: documentVersions, podium_consent: joined.participant.show_on_podium, podium_alias: joined.participant.podium_alias }
  });
  res.status(201).json(joined);
}));

app.post('/api/learner/join-by-code', joinLimiter, asyncRoute(async (req, res) => {
  const documentVersions = await currentPrivacyDocumentVersions();
  const code = requiredText(req.body?.code, 'Code de session', 8).toUpperCase();
  const participantCode = normalizeParticipantCode(req.body?.participant_code);
  const joined = await withTransaction(async client => {
    const result = await client.query(
      `SELECT id,first_name,last_name,participant_code,data_processing_informed_at,privacy_policy_acknowledged_at,
              privacy_notice_version,privacy_policy_version,data_processing_notice_version
       FROM app_users WHERE role='learner' AND archived_at IS NULL AND participant_code=$1 FOR UPDATE`,
      [participantCode]
    );
    const learner = result.rows[0];
    if (!learner) fail(404, 'Code personnel introuvable. Vérifiez le code ou demandez de l’aide à l’instructeur.');
    const privacyAcknowledged = !privacyAcknowledgementsValid(learner, documentVersions);
    if (privacyAcknowledged) {
      requirePrivacyAcknowledgements(req.body, 428);
      await recordPrivacyAcknowledgements(client, learner.id, documentVersions);
    }
    const podiumChoice = typeof req.body?.show_on_podium === 'boolean' ? req.body.show_on_podium : undefined;
    const participant = await attachLearnerToLiveSession(client, code, learner.id, podiumChoice, req.body?.podium_alias);
    return { learner, participant, privacyAcknowledged };
  });
  await replaceLearnerCookie(req, res, joined.learner.id);
  if (joined.privacyAcknowledged) {
    await writeAudit({
      req, actor: { id: joined.learner.id, role: 'learner' }, action: 'learner.privacy_acknowledged',
      entityType: 'participant', entityId: joined.learner.id, summary: 'Information RGPD et prise de connaissance des deux documents',
      metadata: { document_versions: documentVersions, podium_consent: joined.participant.show_on_podium, podium_alias: joined.participant.podium_alias }
    });
  }
  res.json(joined);
}));

app.post('/api/learner/resume', joinLimiter, asyncRoute(async (req, res) => {
  const code = requiredText(req.body?.code, 'Code de session', 8).toUpperCase();
  const learner = await findSession(req, 'learner');
  const documentVersions = await currentPrivacyDocumentVersions();
  if (!learner || learner.role !== 'learner') fail(401, 'Aucun stagiaire reconnu sur ce navigateur.');
  if (!privacyAcknowledgementsValid(learner, documentVersions)) {
    fail(428, 'Veuillez prendre connaissance des informations relatives à vos données personnelles.');
  }
  const podiumChoice = typeof req.body?.show_on_podium === 'boolean' ? req.body.show_on_podium : undefined;
  const participant = await withTransaction(client => attachLearnerToLiveSession(client, code, learner.id, podiumChoice, req.body?.podium_alias));
  const raw = req.cookies?.quiz_learner;
  await pool.query("UPDATE auth_sessions SET expires_at=now()+interval '5 days' WHERE id=$1", [learner.auth_session_id]);
  res.cookie('quiz_learner', raw, cookieOptions(5 * 24 * 60 * 60 * 1000));
  res.json({
    learner: {
      id: learner.id,
      first_name: learner.first_name,
      last_name: learner.last_name,
      participant_code: learner.participant_code
    },
    participant
  });
}));

app.post('/api/learner/privacy-acknowledgement', requireLearner, joinLimiter, asyncRoute(async (req, res) => {
  requirePrivacyAcknowledgements(req.body);
  const documentVersions = await currentPrivacyDocumentVersions();
  await withTransaction(client => recordPrivacyAcknowledgements(client, req.user.id, documentVersions));
  await writeAudit({
    req, actor: req.user, action: 'learner.privacy_acknowledged', entityType: 'participant', entityId: req.user.id,
    summary: 'Information RGPD et prise de connaissance des deux documents', metadata: { document_versions: documentVersions }
  });
  res.status(204).end();
}));


app.patch('/api/learner/podium-preference', requireLearner, joinLimiter, asyncRoute(async (req, res) => {
  const code = requiredText(req.body?.code, 'Code de session', 8).toUpperCase();
  const showOnPodium = req.body?.show_on_podium;
  if (typeof showOnPodium !== 'boolean') fail(400, 'Choix de classement invalide.');
  const alias = showOnPodium ? normalizePodiumAlias(req.body?.podium_alias, true) : normalizePodiumAlias(req.body?.podium_alias, false);
  const updated = await withTransaction(async client => {
    const participant = await client.query(
      `SELECT sp.id,sp.session_id,ls.status FROM session_participants sp JOIN live_sessions ls ON ls.id=sp.session_id
       WHERE ls.code=$1 AND ls.archived_at IS NULL AND sp.user_id=$2 FOR UPDATE OF sp`,
      [code, req.user.id]
    );
    if (!participant.rows[0]) fail(404, 'Participation introuvable.');
    if (participant.rows[0].status === 'finished') fail(409, 'Cette session est terminée.');
    await client.query(
      `UPDATE app_users SET podium_opt_in=$1,podium_alias=COALESCE($2,podium_alias),podium_preference_set_at=now() WHERE id=$3`,
      [showOnPodium, alias, req.user.id]
    );
    const saved = await client.query(
      `UPDATE session_participants SET show_on_podium=$1,podium_alias=CASE WHEN $1 THEN $2 ELSE COALESCE($2,podium_alias) END,
       podium_consent_at=CASE WHEN $1 THEN now() ELSE NULL END,podium_consent_changed_at=now(),
       podium_consent_changed_by=$3,podium_consent_source='learner_form'
       WHERE id=$4 RETURNING id,show_on_podium,podium_alias`,
      [showOnPodium, alias, req.user.id, participant.rows[0].id]
    );
    return saved.rows[0];
  });
  await writeAudit({
    req, actor: req.user, action: showOnPodium ? 'podium.consent_enable' : 'podium.consent_withdraw',
    entityType: 'session_participant', entityId: updated.id,
    summary: showOnPodium ? 'Activation du classement par le stagiaire' : 'Retrait du classement par le stagiaire',
    metadata: { podium_alias: updated.podium_alias }
  });
  res.json(updated);
}));

app.post('/api/learner/logout', asyncRoute(async (req, res) => {
  const raw = req.cookies?.quiz_learner;
  if (raw) await pool.query('DELETE FROM auth_sessions WHERE token_hash=$1', [tokenHash(raw)]);
  res.clearCookie('quiz_learner', { path: '/', sameSite: 'strict', secure: cookieSecure });
  res.status(204).end();
}));

app.get('/api/learner/state', requireLearner, asyncRoute(async (req, res) => {
  await closeExpiredQuestions();
  const code = requiredText(req.query?.code, 'Code', 8).toUpperCase();
  const base = await pool.query(
    `SELECT ls.*,sp.id AS participant_id,sp.status AS participant_status,sp.show_on_podium,sp.podium_alias
     FROM live_sessions ls JOIN session_participants sp ON sp.session_id=ls.id
     WHERE ls.code=$1 AND ls.archived_at IS NULL AND sp.user_id=$2`,
    [code, req.user.id]
  );
  const session = base.rows[0];
  if (!session) fail(404, 'Participation introuvable.');
  const waitingParticipantsResult = await pool.query(
    `SELECT sp.id,sp.status,u.first_name,u.last_name,(sp.user_id=$2) AS is_current
     FROM session_participants sp JOIN app_users u ON u.id=sp.user_id
     WHERE sp.session_id=$1 AND sp.status='waiting_list'
     ORDER BY sp.joined_at,sp.id`,
    [session.id, req.user.id]
  );
  let question = null;
  let pollResults = [];
  let answerResult = null;
  let selectedOptionIds = [];
  let answerSubmitted = false;
  const expired = Boolean(session.question_ends_at && new Date(session.question_ends_at) <= new Date());
  const reviewing = session.status === 'waiting' && Boolean(session.current_question_id && session.question_started_at);
  if (session.current_question_id) {
    const questionResult = await pool.query(
      `SELECT q.id,q.body,q.duration_seconds,q.position,q.image_asset_id,ba.sha256 AS image_sha256,
        (SELECT count(*)>1 FROM answer_options c WHERE c.question_id=q.id AND c.is_correct) AS multiple_answers
       FROM questions q LEFT JOIN branding_assets ba ON ba.id=q.image_asset_id WHERE q.id=$1`,
      [session.current_question_id]
    );
    question = questionResult.rows[0] || null;
    if (question) {
      question.image_url = question.image_asset_id ? `/api/questions/${question.id}/image?v=${encodeURIComponent(question.image_sha256 || '')}` : null;
      const revealAnswers = reviewing;
      const options = await pool.query('SELECT id,label,body,is_correct FROM answer_options WHERE question_id=$1 ORDER BY label', [question.id]);
      question.options = options.rows.map(option => revealAnswers
        ? option
        : { id: option.id, label: option.label, body: option.body });
      const [answer, selected, draft] = await Promise.all([
        pool.query(
          'SELECT is_correct FROM live_answer_submissions WHERE session_id=$1 AND question_id=$2 AND participant_id=$3',
          [session.id, question.id, session.participant_id]
        ),
        pool.query(
          'SELECT option_id FROM live_answers WHERE session_id=$1 AND question_id=$2 AND participant_id=$3 ORDER BY option_id',
          [session.id, question.id, session.participant_id]
        ),
        pool.query(
          'SELECT option_id FROM live_answer_drafts WHERE session_id=$1 AND question_id=$2 AND participant_id=$3 ORDER BY option_id',
          [session.id, question.id, session.participant_id]
        )
      ]);
      answerSubmitted = Boolean(answer.rows[0]);
      if (revealAnswers) answerResult = answer.rows[0]?.is_correct ?? null;
      selectedOptionIds = answerSubmitted
        ? selected.rows.map(row => row.option_id)
        : draft.rows.map(row => row.option_id);
      if (session.status === 'polling') {
        const polls = await pool.query(
          `SELECT ao.label,count(la.id)::integer AS response_count
           FROM answer_options ao LEFT JOIN live_answers la
             ON la.option_id=ao.id AND la.session_id=$1 AND la.question_id=$2
           WHERE ao.question_id=$2 GROUP BY ao.label ORDER BY ao.label`,
          [session.id, question.id]
        );
        pollResults = polls.rows;
      }
    }
  }
  let finalScore = null;
  if (session.status === 'finished') {
    const score = await pool.query(
      `SELECT COALESCE(sum(las.points_earned),0)::numeric AS earned_points,
        count(*) FILTER (WHERE las.is_correct)::integer AS correct_answers,
        (SELECT count(*)::integer FROM questions WHERE quiz_id=$1) AS question_count
       FROM live_answer_submissions las WHERE las.session_id=$2 AND las.participant_id=$3`,
      [session.quiz_id, session.id, session.participant_id]
    );
    const row = score.rows[0];
    finalScore = {
      correct_answers: row.correct_answers,
      question_count: row.question_count,
      percent: row.question_count ? Math.round(10000 * Number(row.earned_points || 0) / row.question_count) / 100 : 0
    };
  }
  res.json({
    server_now: new Date().toISOString(),
    session_id: session.id,
    status: session.status,
    participant_status: session.participant_status,
    show_podium: session.show_podium,
    show_on_podium: session.show_on_podium,
    podium_alias: session.podium_alias,
    question_started_at: session.question_started_at,
    question_ends_at: session.question_ends_at,
    question_expired: expired,
    question,
    waiting_participants: waitingParticipantsResult.rows,
    poll_results: pollResults,
    answer_result: answerResult,
    answer_submitted: answerSubmitted,
    selected_option_ids: selectedOptionIds,
    reviewing,
    final_score: finalScore,
    learner: {
      id: req.user.id,
      first_name: req.user.first_name,
      last_name: req.user.last_name,
      participant_code: req.user.participant_code,
      podium_alias: req.user.podium_alias,
      podium_opt_in: req.user.podium_opt_in,
      podium_preference_set_at: req.user.podium_preference_set_at
    }
  });
}));

app.put('/api/learner/answers/draft', requireLearner, asyncRoute(async (req, res) => {
  const code = requiredText(req.body?.code, 'Code', 8).toUpperCase();
  const optionIds = Array.isArray(req.body?.option_ids) ? [...new Set(req.body.option_ids)] : [];
  if (optionIds.length > 6 || optionIds.some(id => !isUuid(id))) fail(400, 'Proposition invalide.');
  await withTransaction(async client => {
    const result = await client.query(
      `SELECT ls.id AS session_id,ls.current_question_id,ls.status,ls.question_ends_at,
        sp.id AS participant_id,sp.status AS participant_status
       FROM live_sessions ls JOIN session_participants sp ON sp.session_id=ls.id
       WHERE ls.code=$1 AND ls.archived_at IS NULL AND sp.user_id=$2 FOR UPDATE OF ls,sp`,
      [code, req.user.id]
    );
    const current = result.rows[0];
    if (!current || current.participant_status !== 'joined' || current.status !== 'live' || !current.current_question_id || !current.question_ends_at || new Date(current.question_ends_at) <= new Date()) {
      fail(403, 'Sélection non autorisée ou délai dépassé.');
    }
    const submitted = await client.query(
      'SELECT 1 FROM live_answer_submissions WHERE session_id=$1 AND question_id=$2 AND participant_id=$3',
      [current.session_id, current.current_question_id, current.participant_id]
    );
    if (submitted.rows[0]) fail(409, 'Cette réponse est déjà validée.');
    if (optionIds.length) {
      const valid = await client.query(
        'SELECT id FROM answer_options WHERE question_id=$1 AND id=ANY($2::uuid[])',
        [current.current_question_id, optionIds]
      );
      if (valid.rows.length !== optionIds.length) fail(400, 'Proposition invalide.');
      const mode = await client.query(
        'SELECT count(*)::integer AS correct_count FROM answer_options WHERE question_id=$1 AND is_correct',
        [current.current_question_id]
      );
      if (mode.rows[0].correct_count <= 1 && optionIds.length > 1) fail(400, 'Une seule réponse est autorisée.');
    }
    await client.query(
      'DELETE FROM live_answer_drafts WHERE session_id=$1 AND question_id=$2 AND participant_id=$3',
      [current.session_id, current.current_question_id, current.participant_id]
    );
    for (const optionId of optionIds) {
      await client.query(
        `INSERT INTO live_answer_drafts(session_id,question_id,participant_id,option_id,updated_at)
         VALUES($1,$2,$3,$4,now())`,
        [current.session_id, current.current_question_id, current.participant_id, optionId]
      );
    }
  });
  res.json({ saved: true });
}));

app.post('/api/learner/answers', requireLearner, asyncRoute(async (req, res) => {
  const code = requiredText(req.body?.code, 'Code', 8).toUpperCase();
  const optionIds = Array.isArray(req.body?.option_ids) ? [...new Set(req.body.option_ids)] : [];
  if (!optionIds.length || optionIds.length > 6 || optionIds.some(id => !isUuid(id))) fail(400, 'Proposition invalide.');
  await withTransaction(async client => {
    const result = await client.query(
      `SELECT ls.id AS session_id,ls.current_question_id,ls.status,ls.question_ends_at,
        qz.partial_credit_enabled,sp.id AS participant_id,sp.status AS participant_status
       FROM live_sessions ls JOIN quizzes qz ON qz.id=ls.quiz_id
       JOIN session_participants sp ON sp.session_id=ls.id
       WHERE ls.code=$1 AND ls.archived_at IS NULL AND sp.user_id=$2 FOR UPDATE OF ls,sp`,
      [code, req.user.id]
    );
    const current = result.rows[0];
    if (!current || current.participant_status !== 'joined' || current.status !== 'live' || !current.current_question_id || !current.question_ends_at || new Date(current.question_ends_at) <= new Date()) {
      fail(403, 'Réponse non autorisée ou délai dépassé.');
    }
    const valid = await client.query(
      'SELECT id,is_correct FROM answer_options WHERE question_id=$1 AND id=ANY($2::uuid[]) ORDER BY id',
      [current.current_question_id, optionIds]
    );
    if (valid.rows.length !== optionIds.length) fail(400, 'Proposition invalide.');
    const correct = await client.query('SELECT id FROM answer_options WHERE question_id=$1 AND is_correct ORDER BY id', [current.current_question_id]);
    if (correct.rows.length <= 1 && optionIds.length > 1) fail(400, 'Une seule réponse est autorisée.');
    const selectedIds = valid.rows.map(row => row.id).sort();
    const correctIds = correct.rows.map(row => row.id).sort();
    const isCorrect = selectedIds.length === correctIds.length && selectedIds.every((id, index) => id === correctIds[index]);
    const pointsEarned = current.partial_credit_enabled
      ? valid.rows.filter(row => row.is_correct).length / correct.rows.length
      : (isCorrect ? 1 : 0);
    const submission = await client.query(
      `INSERT INTO live_answer_submissions(session_id,question_id,participant_id,is_correct,points_earned)
       VALUES($1,$2,$3,$4,$5) ON CONFLICT(session_id,question_id,participant_id) DO NOTHING RETURNING id`,
      [current.session_id, current.current_question_id, current.participant_id, isCorrect, pointsEarned]
    );
    if (!submission.rows[0]) return;
    for (const optionId of optionIds) {
      await client.query(
        'INSERT INTO live_answers(session_id,question_id,participant_id,option_id) VALUES($1,$2,$3,$4)',
        [current.session_id, current.current_question_id, current.participant_id, optionId]
      );
    }
    await client.query(
      'DELETE FROM live_answer_drafts WHERE session_id=$1 AND question_id=$2 AND participant_id=$3',
      [current.session_id, current.current_question_id, current.participant_id]
    );
    const completion = await client.query(
      `SELECT
        (SELECT count(*)::integer FROM session_participants WHERE session_id=$1 AND status='joined') AS joined_count,
        (SELECT count(*)::integer
         FROM live_answer_submissions las
         JOIN session_participants sp ON sp.id=las.participant_id
         WHERE las.session_id=$1 AND las.question_id=$2 AND sp.status='joined') AS answered_count`,
      [current.session_id, current.current_question_id]
    );
    const { joined_count: joinedCount, answered_count: answeredCount } = completion.rows[0];
    if (joinedCount > 0 && answeredCount >= joinedCount) {
      await client.query(
        "UPDATE live_sessions SET status='polling' WHERE id=$1 AND status='live'",
        [current.session_id]
      );
    }
  });
  res.json({ accepted: true });
}));

async function setArchiveState(type, id, user, archived) {
  const values = [id, archived, user.id, user.role === 'superadmin'];
  const assignments = `archived_at=CASE WHEN $2::boolean THEN now() ELSE NULL END,
    archived_by=CASE WHEN $2::boolean THEN $3::uuid ELSE NULL END`;
  let query;
  if (type === 'question') {
    query = `UPDATE questions SET ${assignments},is_active=NOT $2::boolean WHERE id=$1 RETURNING id`;
  } else if (type === 'session') {
    query = `UPDATE live_sessions SET ${assignments} WHERE id=$1 AND ($4::boolean OR instructor_id=$3) RETURNING id`;
  } else if (type === 'group') {
    query = `UPDATE training_groups SET ${assignments} WHERE id=$1 AND ($4::boolean OR instructor_id=$3) RETURNING id`;
  } else if (type === 'exam') {
    query = `UPDATE final_exams fe SET ${assignments} FROM training_groups tg
      WHERE fe.id=$1 AND fe.group_id=tg.id AND ($4::boolean OR tg.instructor_id=$3) RETURNING fe.id`;
  } else if (type === 'experience') {
    query = `UPDATE practical_experiences pe SET ${assignments} FROM training_groups tg
      WHERE pe.id=$1 AND pe.group_id=tg.id AND ($4::boolean OR tg.instructor_id=$3) RETURNING pe.id`;
  } else if (type === 'certificate') {
    query = `UPDATE certificates cert SET ${assignments} FROM training_groups tg
      WHERE cert.id=$1 AND cert.training_group_id=tg.id AND ($4::boolean OR tg.instructor_id=$3) RETURNING cert.id`;
  } else if (type === 'completion_batch') {
    query = `UPDATE completion_attestation_batches b SET ${assignments}
      WHERE b.id=$1 AND ($4::boolean OR b.created_by=$3 OR EXISTS (
        SELECT 1 FROM training_groups tg WHERE tg.id=b.group_id AND tg.instructor_id=$3
      )) RETURNING b.id`;
  } else if (type === 'satisfaction_survey') {
    query = `UPDATE satisfaction_surveys s SET ${assignments},
      status=CASE WHEN $2::boolean THEN 'closed' ELSE s.status END,
      closed_at=CASE WHEN $2::boolean THEN COALESCE(s.closed_at,now()) ELSE s.closed_at END
      FROM training_groups tg
      WHERE s.id=$1 AND s.group_id=tg.id AND ($4::boolean OR tg.instructor_id=$3) RETURNING s.id`;
  } else if (type === 'participant') {
    query = `UPDATE app_users u SET ${assignments} WHERE u.id=$1 AND u.role='learner' AND ($4::boolean OR EXISTS (
      SELECT 1 FROM session_participants sp JOIN live_sessions ls ON ls.id=sp.session_id
      WHERE sp.user_id=u.id AND ls.instructor_id=$3
    )) RETURNING u.id`;
  } else {
    fail(400, 'Type d’archive invalide.');
  }
  const result = await pool.query(query, type === 'question' ? values.slice(0, 3) : values);
  if (!result.rows[0]) fail(404, 'Élément introuvable ou non autorisé.');
  return result.rows[0];
}

app.get('/api/archives', requireSuperadmin, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT * FROM (
      SELECT 'session'::text AS type,ls.id,('Session '||ls.code)::text AS label,
        (t.name||' · '||c.title)::text AS details,ls.archived_at
      FROM live_sessions ls JOIN quizzes q ON q.id=ls.quiz_id JOIN chapters c ON c.id=q.chapter_id JOIN themes t ON t.id=c.theme_id
      WHERE ls.archived_at IS NOT NULL AND ($1::boolean OR ls.instructor_id=$2)
      UNION ALL
      SELECT 'group',tg.id,tg.name,(t.name||' · '||tg.start_date::text||' au '||tg.end_date::text),tg.archived_at
      FROM training_groups tg JOIN themes t ON t.id=tg.theme_id
      WHERE tg.archived_at IS NOT NULL AND ($1::boolean OR tg.instructor_id=$2)
      UNION ALL
      SELECT 'satisfaction_survey',s.id,('Enquête de satisfaction '||s.code),
        (tg.name||' · '||t.name||' · '||(SELECT count(*) FROM satisfaction_responses r WHERE r.survey_id=s.id)::text||' réponse(s)'),s.archived_at
      FROM satisfaction_surveys s JOIN training_groups tg ON tg.id=s.group_id JOIN themes t ON t.id=tg.theme_id
      WHERE s.archived_at IS NOT NULL AND ($1::boolean OR tg.instructor_id=$2)
      UNION ALL
      SELECT 'exam',fe.id,fe.title,(tg.name||' · code '||fe.code),fe.archived_at
      FROM final_exams fe JOIN training_groups tg ON tg.id=fe.group_id
      WHERE fe.archived_at IS NOT NULL AND ($1::boolean OR tg.instructor_id=$2)
      UNION ALL
      SELECT 'experience',pe.id,pe.name,(u.first_name||' '||u.last_name||' · '||pe.score::text||'/'||pe.max_score::text),pe.archived_at
      FROM practical_experiences pe JOIN training_groups tg ON tg.id=pe.group_id JOIN app_users u ON u.id=pe.user_id
      WHERE pe.archived_at IS NOT NULL AND ($1::boolean OR tg.instructor_id=$2)
      UNION ALL
      SELECT 'certificate',cert.id,cert.certificate_number,(u.first_name||' '||u.last_name||' · '||cert.global_score::text||' %'),cert.archived_at
      FROM certificates cert JOIN training_groups tg ON tg.id=cert.training_group_id JOIN app_users u ON u.id=cert.user_id
      WHERE cert.archived_at IS NOT NULL AND ($1::boolean OR tg.instructor_id=$2)
      UNION ALL
      SELECT 'participant',u.id,(u.first_name||' '||u.last_name),COALESCE(u.participant_code,'Sans code'),u.archived_at
      FROM app_users u WHERE u.role='learner' AND u.archived_at IS NOT NULL AND ($1::boolean OR EXISTS (
        SELECT 1 FROM session_participants sp JOIN live_sessions ls ON ls.id=sp.session_id
        WHERE sp.user_id=u.id AND ls.instructor_id=$2
      ))
      UNION ALL
      SELECT 'question',qu.id,qu.body,(t.name||' · '||c.title||' · question '||qu.position::text),qu.archived_at
      FROM questions qu JOIN quizzes q ON q.id=qu.quiz_id JOIN chapters c ON c.id=q.chapter_id JOIN themes t ON t.id=c.theme_id
      WHERE qu.archived_at IS NOT NULL
      UNION ALL
      SELECT 'completion_batch',b.id,
        COALESCE(NULLIF(b.form_snapshot->>'training_title',''),'Documents de fin de formation'),
        (COALESCE(NULLIF(b.form_snapshot->>'group_name',''),'Groupe non renseigné')||' · '||
          (SELECT count(*) FROM completion_attestations a WHERE a.batch_id=b.id)::text||' stagiaire(s)'),
        b.archived_at
      FROM completion_attestation_batches b
      WHERE b.archived_at IS NOT NULL
    ) archived ORDER BY archived_at DESC,label`,
    [req.user.role === 'superadmin', req.user.id]
  );
  res.set('Cache-Control', 'no-store').json(result.rows);
}));

app.post('/api/archives/:type/:id', requireStaff, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Élément');
  await setArchiveState(req.params.type, id, req.user, true);
  res.locals.audit = {
    action:'archive.create',entityType:req.params.type,entityId:id,summary:'Archivage d’un élément'
  };
  res.status(204).end();
}));

app.post('/api/archives/:type/:id/restore', requireSuperadmin, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Élément');
  if (req.params.type === 'exam') {
    const archived = await pool.query('SELECT group_id,exam_type FROM final_exams WHERE id=$1 AND archived_at IS NOT NULL', [id]);
    if (!archived.rows[0]) fail(404, 'Examen archivé introuvable.');
    const conflict = await pool.query(
      'SELECT 1 FROM final_exams WHERE group_id=$1 AND exam_type=$2 AND archived_at IS NULL AND id<>$3 LIMIT 1',
      [archived.rows[0].group_id, archived.rows[0].exam_type, id]
    );
    if (conflict.rows[0]) fail(409, archived.rows[0].exam_type === 'experience'
      ? 'Ce groupe possède déjà un examen Expérience actif.'
      : 'Ce groupe possède déjà un examen final actif.');
  }
  await setArchiveState(req.params.type, id, req.user, false);
  res.locals.audit = {
    action:'archive.restore',entityType:req.params.type,entityId:id,summary:'Restauration d’un élément archivé'
  };
  res.status(204).end();
}));

app.delete('/api/archives/:type/:id', requireSuperadmin, asyncRoute(async (req, res) => {
  const id = assertUuid(req.params.id, 'Élément');
  const tables = {
    question: 'questions', session: 'live_sessions', group: 'training_groups', exam: 'final_exams',
    experience: 'practical_experiences', certificate: 'certificates', participant: 'app_users',
    completion_batch: 'completion_attestation_batches', satisfaction_survey: 'satisfaction_surveys'
  };
  const table = tables[req.params.type];
  if (!table) fail(400, 'Type d’archive invalide.');
  const result = await pool.query(`DELETE FROM ${table} WHERE id=$1 AND archived_at IS NOT NULL RETURNING id`, [id]);
  if (!result.rows[0]) fail(404, 'Archive introuvable.');
  res.locals.audit = {
    action:'archive.delete_permanently',entityType:req.params.type,entityId:id,summary:'Suppression définitive d’un élément archivé'
  };
  res.status(204).end();
}));

app.get('/api/presentation/exam', presentationLimiter, asyncRoute(async (req, res) => {
  const code = requiredText(req.query?.code, 'Code', 8).toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) fail(400, 'Code d’examen invalide.');
  const result = await pool.query(
    `SELECT fe.code,fe.title,fe.duration_minutes,fe.status,fe.exam_type,tg.name AS group_name,t.name AS theme_name
     FROM final_exams fe JOIN training_groups tg ON tg.id=fe.group_id JOIN themes t ON t.id=tg.theme_id
     WHERE fe.code=$1 AND fe.archived_at IS NULL AND tg.archived_at IS NULL`,
    [code]
  );
  if (!result.rows[0]) fail(404, 'Examen final introuvable.');
  res.set('Cache-Control', 'no-store').json(result.rows[0]);
}));

app.get('/api/presentation/exam-qr', presentationLimiter, asyncRoute(async (req, res) => {
  const code = requiredText(req.query?.code, 'Code', 8).toUpperCase();
  const exists = await pool.query(
    `SELECT fe.id FROM final_exams fe JOIN training_groups tg ON tg.id=fe.group_id
     WHERE fe.code=$1 AND fe.archived_at IS NULL AND tg.archived_at IS NULL`,
    [code]
  );
  if (!exists.rows[0]) fail(404, 'Examen final introuvable.');
  const url = `${verificationBaseUrl(req)}/exam.html?exam=${encodeURIComponent(code)}`;
  const png = await QRCode.toBuffer(url, { width: 280, margin: 1, errorCorrectionLevel: 'M' });
  res.set('Cache-Control', 'no-store').type('png').send(png);
}));

app.get('/api/qr', asyncRoute(async (req, res) => {
  const code = requiredText(req.query?.code, 'Code', 8).toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) fail(400, 'Code invalide.');
  const forwardedProto = req.get('x-forwarded-proto') || req.protocol;
  const forwardedHost = req.get('x-forwarded-host') || req.get('host');
  const learnerUrl = `${forwardedProto}://${forwardedHost}/learner.html?session=${encodeURIComponent(code)}`;
  const png = await QRCode.toBuffer(learnerUrl, { width: 220, margin: 1, errorCorrectionLevel: 'M' });
  res.set('Cache-Control', 'no-store');
  res.type('png').send(png);
}));

// Keep application files revalidated so a deployment is visible immediately.
app.use(express.static(publicDir, { extensions: ['html'], maxAge: 0, etag: true }));

app.use((error, req, res, _next) => {
  if (error?.code === '23505') error = new HttpError(409, 'Cette valeur existe déjà.');
  if (error?.code === '23503') error = new HttpError(409, 'Cet élément est encore utilisé et ne peut pas être supprimé.');
  const status = Number(error.status) || 500;
  if (status >= 500) console.error(`[${req.method} ${req.originalUrl}]`, error);
  res.status(status).json({ message: status >= 500 ? 'Erreur interne du serveur.' : error.message });
});

app.locals.certificateScoreForParticipant = certificateScoreForParticipant;
const server = app.listen(port, () => console.log(`Quiz API listening on port ${port}`));

async function shutdown() {
  server.close(async () => {
    await powerpointDiagnostics.flushMetrics();
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
