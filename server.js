import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import pg from 'pg';
import { randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import QRCode from 'qrcode';

const { DATABASE_URL, ALMA_WEB_URL, ADMIN_USER, ADMIN_PASSWORD, PORT = 3200 } = process.env;
if (!DATABASE_URL || !ALMA_WEB_URL || !ADMIN_USER || ADMIN_PASSWORD?.length < 16 || !ADMIN_PASSWORD) {
  throw new Error('Configure DATABASE_URL, ALMA_WEB_URL, ADMIN_USER e ADMIN_PASSWORD (16 caracteres ou mais).');
}
const base = new URL(ALMA_WEB_URL);
if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(base.hostname))) {
  throw new Error('ALMA_WEB_URL deve usar HTTPS ou HTTP local.');
}
const pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 3000 });
const app = Fastify({ logger: true, disableRequestLogging: true, bodyLimit: 8192, genReqId: randomUUID });
await app.register(rateLimit, { global: false });
const dashboard = await readFile(new URL('./admin.html', import.meta.url), 'utf8');
const dashboardObservability = await readFile(new URL('./admin-observability.js', import.meta.url), 'utf8');
const loginPage = await readFile(new URL('./login.html', import.meta.url), 'utf8');
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const eventPattern = /^[a-z\d_-]{1,100}$/i;
const qrRequiredMachines = new Set((process.env.IMA_QR_REQUIRED_MACHINES ?? '').split(',')
  .map(value => value.trim().toLowerCase()).filter(Boolean));
if ([...qrRequiredMachines].some(id => !uuid.test(id))) throw new Error('UUID inválido em IMA_QR_REQUIRED_MACHINES.');

function fault(statusCode, code, message = code) {
  return Object.assign(new Error(message), { statusCode, publicCode: code });
}

function amount(value, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw fault(400, 'INVALID_METERS');
  const mm = Math.round(value * 1000);
  if (mm < 1 || mm > max || Math.abs(value * 1000 - mm) > 0.000001) {
    throw fault(400, 'INVALID_METERS');
  }
  return mm;
}

// Guarda apenas campos do protocolo. Cabeçalhos e campos livres ficam de fora.
function auditJson(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {};
  for (const key of ['requestedMeters','consumedMeters','meters','remainingMeters','balanceMeters',
    'authorized','allowed','accepted','duplicate','closed']) {
    if (typeof value[key] === 'boolean' || Number.isFinite(value[key])) result[key] = value[key];
  }
  for (const key of ['machineId','printId','requestId']) {
    if (typeof value[key] === 'string' && uuid.test(value[key])) result[key] = value[key];
  }
  if (typeof value.eventId === 'string' && /^[a-z\d_:-]{1,140}$/i.test(value.eventId)) {
    result.eventId = value.eventId;
  }
  if (typeof value.code === 'string' && /^[A-Z_]{1,60}$/.test(value.code)) result.code = value.code;
  if (value.message === 'Saldo insuficiente') result.message = value.message;
  if (value.source?.system === 'integration-api' && typeof value.source.printId === 'string' && uuid.test(value.source.printId)) {
    result.source = { system: 'integration-api', printId: value.source.printId };
  }
  return result;
}

async function audit(req, direction, operation, status, started, sent, received) {
  try {
    await pool.query(
      'INSERT INTO integration_calls(request_id,direction,operation,machine_id,print_id,status,duration_ms,result_code,request_json,response_json) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [req.id, direction, operation, req.machineId, req.printId, status, Math.max(0, Math.round(performance.now() - started)),
        direction === 'IN' ? req.resultCode : null, auditJson(sent), auditJson(received)]
    );
  } catch {
    req.log.error({ requestId: req.id }, 'Falha ao registrar chamada');
  }
}

async function remote(req, operation, payload) {
  const started = performance.now();
  let status = 502;
  let received;
  try {
    const response = await fetch(new URL('/api/machines/' + operation, base), {
      method: payload ? 'POST' : 'GET',
      headers: {
        'x-machine-id': req.machineId,
        'x-machine-key': req.machineKey,
        ...(payload ? { 'content-type': 'application/json' } : {})
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(3500),
      redirect: 'error'
    });
    status = response.status;
    received = await response.json().catch(() => null);
    if (status === 401 || status === 403) throw fault(status, 'MACHINE_REJECTED');
    if (status === 409 && operation === 'consume') throw fault(409, 'INSUFFICIENT_BALANCE', 'Saldo insuficiente');
    if (operation.startsWith('fabrication-') &&
        ['FABRICATION_NOT_FOUND', 'FABRICATION_CANCELLED', 'FABRICATION_ALREADY_ACCEPTED', 'FABRICATION_LEGACY_ORDER', 'FABRICATION_INVALID_SETTLEMENT', 'FABRICATION_SIMULATION_DISABLED'].includes(received?.code))
      throw fault(status, received.code);
    if (!response.ok) throw fault(502, 'WEBSERVICE_UNAVAILABLE');
    if (!received) throw fault(502, 'INVALID_WEBSERVICE_RESPONSE');
    return received;
  } catch (error) {
    throw error.publicCode ? error : fault(502, 'WEBSERVICE_UNAVAILABLE');
  } finally {
    await audit(req, 'OUT', operation, status, started, payload, received);
  }
}

async function balance(req) {
  const result = await remote(req, 'balance');
  if (!Number.isFinite(result.balanceMeters) || result.balanceMeters < 0) {
    throw fault(502, 'INVALID_WEBSERVICE_BALANCE');
  }
  return result.balanceMeters;
}

async function withPrint(req, action) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [print] } = await client.query(
      'SELECT * FROM integration_prints WHERE id=$1 AND machine_id=$2 FOR UPDATE',
      [req.printId, req.machineId]
    );
    if (!print) throw fault(404, 'PRINT_NOT_FOUND');
    const result = await action(client, print);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function machineRoute(path, operation, handler) {
  app.post(path, {
    config: { rateLimit: { max: 360, timeWindow: '1 minute' } },
    onSend: async (req, _reply, payload) => {
      if (typeof payload === 'string') {
        try { req.auditResponse = JSON.parse(payload); } catch { /* Resposta sem JSON. */ }
      }
      return payload;
    },
    onResponse: (req, reply) => audit(req, 'IN', operation, reply.statusCode,
      performance.now() - reply.elapsedTime, req.body, req.auditResponse)
  }, async (req, reply) => {
    reply.header('cache-control', 'no-store').header('x-request-id', req.id);
    const id = req.headers['x-machine-id'] ?? req.body?.machineId;
    const auth = req.headers.authorization;
    if (typeof id !== 'string' || !uuid.test(id)) throw fault(400, 'INVALID_MACHINE_ID');
    if (req.body?.machineId != null && req.body.machineId !== id) throw fault(400, 'MACHINE_ID_MISMATCH');
    if (typeof auth !== 'string' || !/^Bearer [\w-]{20,200}$/.test(auth)) throw fault(401, 'UNAUTHORIZED');
    req.machineId = id.toLowerCase();
    req.machineKey = auth.slice(7);
    if (req.params?.printId) {
      if (!uuid.test(req.params.printId)) throw fault(400, 'INVALID_PRINT_ID');
      req.printId = req.params.printId;
    }
    const result = await handler(req, reply);
    req.resultCode = result.code ?? (result.authorized ? 'AUTHORIZED' : result.accepted ? 'ACCEPTED' : result.closed ? 'CLOSED' : 'OK');
    return result;
  });
}

const keyHash = key => createHash('sha256').update(key).digest('hex');

machineRoute('/v1/mobile-challenges', 'mobile_challenge', async req => {
  if (req.body?.purpose != null && req.body.purpose !== 'session') throw fault(400, 'INVALID_CHALLENGE');
  const mm = req.body?.purpose === 'session' ? null : amount(req.body?.requestedMeters, 100_000_000);
  await balance(req);
  const id = randomUUID();
  const qr = QRCode.create(`ima:approve:${id}`, { errorCorrectionLevel: 'M' }).modules;
  const { rows: [challenge] } = await pool.query(`INSERT INTO integration_mobile_approvals
    (id,machine_id,machine_key_hash,requested_mm,expires_at) VALUES($1,$2,$3,$4,now()+interval '3 minutes')
    RETURNING expires_at`, [id, req.machineId, keyHash(req.machineKey), mm]);
  return { challengeId: id, expiresAt: challenge.expires_at, qrSize: qr.size, qrCells: Array.from(qr.data).join('') };
});

machineRoute('/v1/mobile-challenges/status', 'mobile_status', async req => {
  const id = req.body?.challengeId;
  if (typeof id !== 'string' || !uuid.test(id)) throw fault(400, 'INVALID_CHALLENGE');
  const { rows: [challenge] } = await pool.query(`SELECT approved_at, consumed_at,
    floor(EXTRACT(EPOCH FROM session_expires_at-now()))::int AS session_seconds,
    COALESCE(session_expires_at, expires_at) <= now() AS expired
    FROM integration_mobile_approvals WHERE id=$1 AND machine_id=$2 AND machine_key_hash=$3`,
    [id, req.machineId, keyHash(req.machineKey)]);
  if (!challenge) throw fault(404, 'CHALLENGE_NOT_FOUND');
  return { state: challenge.consumed_at ? 'used' : challenge.expired ? 'expired' : challenge.approved_at ? 'approved' : 'pending',
    ...(challenge.session_seconds > 0 ? { sessionValidForSeconds: challenge.session_seconds } : {}) };
});

async function appChallenge(req, reply) {
  reply.header('cache-control', 'no-store');
  const { id } = req.params;
  if (!uuid.test(id)) throw fault(400, 'INVALID_CHALLENGE');
  const session = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_.-]{20,2048})$/)?.[1];
  if (!session) throw fault(401, 'LOGIN_REQUIRED');
  const { rows: [challenge] } = await pool.query(`SELECT machine_id, requested_mm,
    approved_at, consumed_at, expires_at <= now() AS expired FROM integration_mobile_approvals WHERE id=$1`, [id]);
  if (!challenge) throw fault(404, 'CHALLENGE_NOT_FOUND');
  const endpoint = new URL(`/api/mobile/production-access/${challenge.machine_id}`, base);
  let response;
  try {
    response = await fetch(endpoint, { headers: { authorization: `Bearer ${session}` },
      redirect: 'error', signal: AbortSignal.timeout(5000) });
  } catch {
    throw fault(502, 'WEBSERVICE_UNAVAILABLE');
  }
  if (response.status === 401) throw fault(401, 'LOGIN_REQUIRED');
  if (response.status === 403) throw fault(403, 'MACHINE_NOT_OWNED');
  if (!response.ok) throw fault(502, 'WEBSERVICE_UNAVAILABLE');
  const owner = await response.json().catch(() => null);
  const machine = owner?.machines?.find?.(item => item?.id === challenge.machine_id);
  if (typeof machine?.name !== 'string') throw fault(403, 'MACHINE_NOT_OWNED');
  if (challenge.expired || challenge.consumed_at) throw fault(410, 'CHALLENGE_EXPIRED');
  return { challenge, machine, ownerName: typeof owner?.customer?.name === 'string' ? owner.customer.name.slice(0, 160) : null };
}

const mobileLimit = { config: { rateLimit: { max: 90, timeWindow: '1 minute' } } };
app.get('/v1/mobile/approvals/:id', mobileLimit, async (req, reply) => {
  const { challenge, machine } = await appChallenge(req, reply);
  const session = challenge.requested_mm === null;
  return { machine, purpose: session ? 'session' : 'lot', approved: Boolean(challenge.approved_at),
    ...(session ? {} : { requestedMeters: Number(challenge.requested_mm) / 1000 }) };
});
app.post('/v1/mobile/approvals/:id', mobileLimit, async (req, reply) => {
  const { challenge, ownerName } = await appChallenge(req, reply);
  if (challenge.approved_at) return { approved: true };
  const { latitude, longitude, accuracyMeters, capturedAt } = req.body ?? {};
  const fixTime = typeof capturedAt === 'string' ? Date.parse(capturedAt) : NaN;
  const age = Date.now() - fixTime;
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180 ||
      !Number.isFinite(accuracyMeters) || accuracyMeters < 0 || accuracyMeters > 10000 ||
      !Number.isFinite(age) || age > 60000 || age < -15000) throw fault(400, 'LOCATION_REQUIRED');
  const result = await pool.query(`UPDATE integration_mobile_approvals SET approved_at=now(),
    session_expires_at=CASE WHEN requested_mm IS NULL THEN now()+interval '12 hours' END,
    latitude=$2, longitude=$3, accuracy_m=$4, captured_at=$5, customer_name=$6 WHERE id=$1 AND approved_at IS NULL
    AND consumed_at IS NULL AND expires_at>now() RETURNING id`,
    [req.params.id, latitude, longitude, accuracyMeters, new Date(fixTime), ownerName]);
  if (!result.rowCount) throw fault(409, 'CHALLENGE_CHANGED');
  return { approved: true };
});

machineRoute('/v1/print-authorizations', 'authorize', async req => {
  const mm = amount(req.body?.requestedMeters, 100_000_000);
  const challenge = req.body?.challengeId;
  const session = req.body?.sessionId;
  if (session != null && (challenge != null || typeof session !== 'string' || !uuid.test(session)))
    throw fault(400, 'INVALID_CHALLENGE');
  if (challenge == null && session == null && qrRequiredMachines.has(req.machineId)) throw fault(403, 'MOBILE_APPROVAL_REQUIRED');
  if (challenge != null && (typeof challenge !== 'string' || !uuid.test(challenge))) throw fault(400, 'INVALID_CHALLENGE');
  if (await balance(req) < mm / 1000) {
    return { authorized: false, code: 'INSUFFICIENT_BALANCE', message: 'Saldo insuficiente' };
  }
  req.printId = randomUUID();
  if (session != null) {
    const { rowCount } = await pool.query(`INSERT INTO integration_prints(id,machine_id,requested_mm)
      SELECT $1,$2,$3 FROM integration_mobile_approvals WHERE id=$4 AND machine_id=$2
        AND machine_key_hash=$5 AND requested_mm IS NULL AND approved_at IS NOT NULL AND session_expires_at>now()`,
      [req.printId, req.machineId, mm, session, keyHash(req.machineKey)]);
    if (!rowCount) throw fault(403, 'MOBILE_APPROVAL_REQUIRED');
    return { authorized: true, printId: req.printId };
  }
  if (challenge != null) {
    const { rows: [created] } = await pool.query(`WITH approved_challenge AS (
      SELECT id FROM integration_mobile_approvals WHERE id=$4 AND machine_id=$2 AND requested_mm=$3
        AND machine_key_hash=$5 AND approved_at IS NOT NULL AND consumed_at IS NULL AND expires_at>now() FOR UPDATE
    ), created AS (
      INSERT INTO integration_prints(id,machine_id,requested_mm) SELECT $1,$2,$3 FROM approved_challenge RETURNING id
    ) UPDATE integration_mobile_approvals SET consumed_at=now(), print_id=created.id
      FROM created WHERE integration_mobile_approvals.id=$4 RETURNING created.id`,
    [req.printId, req.machineId, mm, challenge, keyHash(req.machineKey)]);
    if (!created) throw fault(403, 'MOBILE_APPROVAL_REQUIRED');
    return { authorized: true, printId: req.printId };
  }
  await pool.query('INSERT INTO integration_prints(id,machine_id,requested_mm) VALUES($1,$2,$3)',
    [req.printId, req.machineId, mm]);
  return { authorized: true, printId: req.printId };
});

async function requireFabricationSession(req, sessionId) {
  if (sessionId == null && qrRequiredMachines.has(req.machineId)) throw fault(403, 'MOBILE_APPROVAL_REQUIRED');
  if (sessionId != null) {
    if (typeof sessionId !== 'string' || !uuid.test(sessionId)) throw fault(400, 'INVALID_CHALLENGE');
    const { rowCount } = await pool.query(
      'SELECT 1 FROM integration_mobile_approvals WHERE id=$1 AND machine_id=$2 AND machine_key_hash=$3 AND requested_mm IS NULL AND approved_at IS NOT NULL AND session_expires_at>now()',
      [sessionId, req.machineId, keyHash(req.machineKey)]
    );
    if (!rowCount) throw fault(403, 'MOBILE_APPROVAL_REQUIRED');
  }
}

machineRoute('/v1/fabrication-orders/release', 'fabrication_release', async req => {
  const { orderId, sha256, requestedMeters, sessionId } = req.body ?? {};
  if (typeof orderId !== 'string' || !uuid.test(orderId) ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw fault(400, 'INVALID_ORDER');
  const mm = amount(requestedMeters, 100_000_000);
  await requireFabricationSession(req, sessionId);
  const result = await remote(req, 'consume', {
    eventId: 'fabrication:' + orderId.toLowerCase(), meters: mm / 1000,
    source: { system: 'fabrication-release', orderId: orderId.toLowerCase(), sha256, fabricationState: 'approved' }
  });
  if (result.code === 'FABRICATION_CANCELLED') throw fault(409, result.code);
  if (result.accepted !== true) throw fault(502, 'DEBIT_NOT_CONFIRMED');
  return { accepted: true, remainingMeters: Number.isFinite(result.balanceMeters) ? result.balanceMeters : await balance(req) };
});

for (const action of ['accept', 'cancel', 'settle-simulation']) {
  machineRoute('/v1/fabrication-orders/' + action, 'fabrication_' + action, async req => {
    const { orderId, sha256, claimId, sessionId, producedMm } = req.body ?? {};
    if (typeof orderId !== 'string' || !uuid.test(orderId) ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        (action !== 'cancel' && (typeof claimId !== 'string' || !uuid.test(claimId))))
      throw fault(400, 'INVALID_ORDER');
    if (action === 'settle-simulation' && (!Number.isInteger(producedMm) || producedMm < 0 || producedMm > 100_000_000))
      throw fault(400, 'INVALID_ORDER');
    if (action === 'cancel') await requireFabricationSession(req, sessionId);
    const result = await remote(req, 'fabrication-' + action,
      { orderId, sha256, ...(action !== 'cancel' ? { claimId } : {}), ...(action === 'settle-simulation' ? { producedMm } : {}) });
    if (action === 'settle-simulation' && result.settled === true && Number.isFinite(result.balanceMeters) && Number.isFinite(result.refundedMeters))
      return { settled: true, refundedMeters: result.refundedMeters, balanceMeters: result.balanceMeters };
    if (action === 'accept' && result.accepted === true) return { accepted: true };
    if (action === 'cancel' && result.cancelled === true && Number.isFinite(result.balanceMeters))
      return { cancelled: true, refundedMeters: result.refundedMeters, balanceMeters: result.balanceMeters };
    throw fault(502, 'INVALID_WEBSERVICE_RESPONSE');
  });
}

machineRoute('/v1/balance', 'balance', async req => ({
  balanceMeters: await balance(req)
}));

machineRoute('/v1/prints/:printId/consumption', 'consume', async req => {
  const { eventId, consumedMeters } = req.body ?? {};
  if (typeof eventId !== 'string' || !eventPattern.test(eventId)) throw fault(400, 'INVALID_EVENT_ID');
  const mm = amount(consumedMeters, 1000);
  // Valida a credencial mesmo se o evento já estiver confirmado localmente.
  await balance(req);
  const pending = await withPrint(req, async (client, print) => {
    const { rows: [event] } = await client.query(
      'SELECT mm,confirmed_at FROM integration_events WHERE print_id=$1 AND event_id=$2', [req.printId, eventId]
    );
    if (event) {
      if (event.mm !== mm) throw fault(409, 'EVENT_PAYLOAD_MISMATCH');
      return !event.confirmed_at;
    }
    if (print.closed_at) throw fault(409, 'PRINT_CLOSED');
    const { rows: [total] } = await client.query(
      'SELECT COALESCE(sum(mm),0) AS mm FROM integration_events WHERE print_id=$1', [req.printId]
    );
    if (Number(total.mm) + mm > Number(print.requested_mm)) throw fault(409, 'AUTHORIZED_METERS_EXCEEDED');
    await client.query('INSERT INTO integration_events(print_id,event_id,mm) VALUES($1,$2,$3)',
      [req.printId, eventId, mm]);
    return true;
  });
  if (pending) {
    const result = await remote(req, 'consume', {
      eventId: req.printId + ':' + eventId,
      meters: mm / 1000,
      source: { system: 'integration-api', printId: req.printId }
    });
    if (result.accepted !== true) throw fault(502, 'DEBIT_NOT_CONFIRMED');
    await pool.query('UPDATE integration_events SET confirmed_at=now() WHERE print_id=$1 AND event_id=$2 AND confirmed_at IS NULL',
      [req.printId, eventId]);
    if (Number.isFinite(result.balanceMeters) && result.balanceMeters >= 0) {
      return { accepted: true, remainingMeters: result.balanceMeters };
    }
  }
  return { accepted: true, remainingMeters: await balance(req) };
});

machineRoute('/v1/prints/:printId/close', 'close', async req => {
  await balance(req);
  return withPrint(req, async (client, print) => {
    const pending = await client.query('SELECT 1 FROM integration_events WHERE print_id=$1 AND confirmed_at IS NULL LIMIT 1',
      [req.printId]);
    if (pending.rowCount) throw fault(409, 'PENDING_CONSUMPTION');
    if (!print.closed_at) await client.query('UPDATE integration_prints SET closed_at=now() WHERE id=$1', [req.printId]);
    return { closed: true };
  });
});

const digest = value => createHash('sha256').update(value).digest();
const adminDigest = digest(JSON.stringify([ADMIN_USER, ADMIN_PASSWORD]));
const sessionName = 'ima_admin';
const sessionSeconds = 8 * 60 * 60;
const signSession = value => createHmac('sha256', adminDigest).update(value).digest('hex');

function hasAdminSession(req) {
  const cookie = req.headers.cookie?.split(';').map(part => part.trim())
    .find(part => part.startsWith(`${sessionName}=`));
  const token = cookie?.slice(sessionName.length + 1);
  const match = token?.match(/^(\d{10})\.([a-f0-9]{64})$/);
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
  return timingSafeEqual(Buffer.from(match[2]), Buffer.from(signSession(match[1])));
}

function adminCookie(req, value, maxAge) {
  const secure = process.env.RENDER === 'true' || req.protocol === 'https' ||
    !['localhost', '127.0.0.1', '::1', '[::1]'].includes(req.hostname);
  return `${sessionName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

app.get('/', (req, reply) => {
  reply.header('cache-control', 'no-store');
  if (hasAdminSession(req)) return reply.redirect('/admin');
  return reply.type('text/html').send(loginPage);
});
app.post('/admin/login', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, (req, reply) => {
  reply.header('cache-control', 'no-store');
  const { username, password } = req.body ?? {};
  if (typeof username !== 'string' || typeof password !== 'string' ||
      !timingSafeEqual(digest(JSON.stringify([username, password])), adminDigest)) {
    return reply.code(401).send({ error: 'Usuário ou senha inválidos.' });
  }
  const expires = String(Math.floor(Date.now() / 1000) + sessionSeconds);
  return reply.header('set-cookie', adminCookie(req, `${expires}.${signSession(expires)}`, sessionSeconds)).send({ ok: true });
});
app.post('/admin/logout', (req, reply) => reply.header('cache-control', 'no-store')
  .header('set-cookie', adminCookie(req, '', 0)).code(303).redirect('/'));
app.get('/admin', (req, reply) => {
  reply.header('cache-control', 'no-store');
  if (!hasAdminSession(req)) return reply.redirect('/');
  return reply.type('text/html').send(dashboard);
});
const restricted = {
  async preHandler(req, reply) {
    reply.header('cache-control', 'no-store');
    if (!hasAdminSession(req)) return reply.code(401).send({ error: 'Sessão inválida ou expirada.' });
  },
  config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
};
app.get('/admin/observability.js', restricted, (_, reply) => reply.type('application/javascript').send(dashboardObservability));
app.get('/admin/observability', restricted, async req => {
  const windows = { '15m': [15, 1], '1h': [60, 5], '24h': [1440, 60] };
  const window = req.query.window ?? '1h';
  if (typeof window !== 'string' || !Object.hasOwn(windows, window)) throw fault(400, 'INVALID_WINDOW');
  const [minutes, bucket] = windows[window];
  const [{ rows: traffic }, { rows: [pending] }] = await Promise.all([
    pool.query(`SELECT date_bin(make_interval(mins => $2), created_at, TIMESTAMPTZ '2000-01-01') AS time,
      direction, count(*)::int AS requests,
      count(*) FILTER (WHERE status = 429)::int AS limited,
      count(*) FILTER (WHERE status >= 500)::int AS failures,
      count(*) FILTER (WHERE status = 409)::int AS conflicts,
      count(*) FILTER (WHERE result_code = 'INSUFFICIENT_BALANCE' OR
        (operation = 'authorize' AND request_json IS NOT NULL AND response_json->>'code' = 'INSUFFICIENT_BALANCE'))::int AS balance_refusals,
      percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms
      FROM integration_calls WHERE created_at >= now() - make_interval(mins => $1)
      GROUP BY GROUPING SETS ((time, direction), (direction)) ORDER BY time NULLS FIRST, direction`, [minutes, bucket]),
    pool.query(`SELECT count(*)::int AS events, count(DISTINCT print_id)::int AS prints
      FROM integration_events WHERE confirmed_at IS NULL`)
  ]);
  return {
    window, bucketMinutes: bucket, traffic, pending,
    runtime: { uptimeSeconds: process.uptime(), rssBytes: process.memoryUsage().rss,
      poolTotal: pool.totalCount, poolIdle: pool.idleCount, poolWaiting: pool.waitingCount }
  };
});

app.get('/admin/machine-locations', restricted, async () => {
  const { rows } = await pool.query(`SELECT machine_id, customer_name, latitude, longitude, updated_at,
    (SELECT created_at FROM integration_calls c WHERE c.machine_id = m.machine_id AND c.direction = 'IN'
      AND c.status BETWEEN 200 AND 299 ORDER BY c.id DESC LIMIT 1) AS last_seen_at
    FROM integration_machine_locations m ORDER BY customer_name, machine_id LIMIT 1001`);
  return { machines: rows.slice(0, 1000), truncated: rows.length > 1000 };
});

app.get('/admin/mobile-locations', restricted, async () => {
  const { rows } = await pool.query(`SELECT DISTINCT ON (machine_id) machine_id, customer_name, latitude,
    longitude, accuracy_m, approved_at, captured_at FROM integration_mobile_approvals
    WHERE approved_at IS NOT NULL AND latitude IS NOT NULL ORDER BY machine_id, approved_at DESC LIMIT 1000`);
  return { locations: rows };
});

app.put('/admin/machine-locations/:id', restricted, async req => {
  if (!uuid.test(req.params.id)) throw fault(400, 'INVALID_MACHINE_ID');
  const { customerName, latitude, longitude } = req.body ?? {};
  const name = typeof customerName === 'string' ? customerName.trim() : '';
  if (!name || name.length > 160 || !Number.isFinite(latitude) || Math.abs(latitude) > 85 ||
      !Number.isFinite(longitude) || Math.abs(longitude) > 180) throw fault(400, 'INVALID_LOCATION');
  const { rows: [machine] } = await pool.query(`INSERT INTO integration_machine_locations
    (machine_id, customer_name, latitude, longitude) VALUES ($1, $2, $3, $4)
    ON CONFLICT (machine_id) DO UPDATE SET customer_name = EXCLUDED.customer_name,
    latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude, updated_at = now()
    RETURNING machine_id`, [req.params.id, name, latitude, longitude]);
  return { machine };
});

app.get('/admin/calls', restricted, async req => {
  const machine = req.query.machine;
  if (machine && !uuid.test(machine)) throw fault(400, 'INVALID_MACHINE_ID');
  const before = req.query.before || null;
  const direction = req.query.direction || null;
  const outcome = req.query.outcome || null;
  if (outcome && !['conflict', 'failure', 'limited'].includes(outcome)) throw fault(400, 'INVALID_OUTCOME');
  if (direction && !['IN','OUT'].includes(direction)) throw fault(400, 'INVALID_DIRECTION');
  if (before && !/^\d{1,18}$/.test(before)) throw fault(400, 'INVALID_CURSOR');
  const { rows } = await pool.query(
    `SELECT * FROM integration_calls WHERE ($1::uuid IS NULL OR machine_id=$1)
      AND ($2::bigint IS NULL OR id<$2) AND ($3::text IS NULL OR direction=$3)
      AND ($4::text IS NULL OR ($4='conflict' AND status=409) OR ($4='failure' AND status>=500)
        OR ($4='limited' AND status=429)) ORDER BY id DESC LIMIT 101`,
    [machine || null, before, direction, outcome]
  );
  const more = rows.length > 100;
  const calls = rows.slice(0, 100);
  return { calls, next: more ? calls.at(-1).id : null };
});
app.get('/health', async () => {
  await pool.query('SELECT 1');
  return { ok: true };
});
app.setErrorHandler((error, req, reply) => {
  req.resultCode = error.publicCode ?? 'REQUEST_FAILED';
  if (!error.publicCode && (!error.statusCode || error.statusCode >= 500)) {
    req.log.error({ requestId: req.id }, 'Erro interno na integração');
  }
  reply.code(error.statusCode || 500).send({
    authorized: false, accepted: false,
    code: error.publicCode || (error.statusCode === 429 ? 'RATE_LIMIT' : error.statusCode === 400 ? 'INVALID_REQUEST' : 'REQUEST_FAILED'),
    ...(error.publicCode ? { message: error.message } : {}),
    requestId: req.id
  });
});
app.addHook('onClose', () => pool.end());
await pool.query('SELECT 1 FROM integration_calls LIMIT 0');
await app.listen({ port: Number(PORT), host: '0.0.0.0' });
