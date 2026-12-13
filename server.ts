import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import {
  applyUserCascadeDeletion,
  encryptSecret,
  findReservedSubdomainLabel,
  hashPassword,
  isTextEditableFile,
  parseAllocation,
  planUserCascadeDeletion,
  reorderRootDomainsList,
  resolveConfinedPath,
  validateDomainHostname,
  verifyPassword,
} from './server/core.ts';
import {
  bootPersistedServers,
  clearServerLogs,
  deleteServerWorkspace,
  getRuntimeSnapshot,
  getServerDir,
  invalidateDirectoryStats,
  perServerDdosGuard,
  provisionServerWorkspace,
  restartServerRuntime,
  startServerRuntime,
  stopServerRuntime,
  subscribeServerEvents,
} from './server/hosting.ts';
import {
  archiveServerEntries,
  chmodServerEntry,
  copyServerEntry,
  deleteServerEntries,
  listDirectoryEntries,
  moveServerEntries,
  unarchiveServerEntry,
} from './server/files.ts';
import {
  allocateNextFreePort,
  getEncryptionSecret,
  getSessionSecret,
  readDb,
  writeDb,
  type DomainRecord,
  type PanelUser,
  type VpsServerRecord,
} from './server/store.ts';
import {
  buildCloudflareAuth,
  createCloudflareCname,
  decodeTunnelTokenPayload,
  deleteCloudflareRecord,
  diagnoseCloudflareSetup,
  ensureZoneSslAndProtocolBestEffort,
  findZoneId,
  findZoneInfo,
  isCloudflareTunnelCnameTarget,
  isHostnameInRemoteTunnel,
  normalizeTunnelCnameTarget,
  syncTunnelIngressAdd,
  syncTunnelIngressRemove,
  verifyCloudflareTunnelTarget,
} from './server/tunnel.ts';
import {
  extractClientContext,
  hasIpRegisteredAccount,
  isGeoAccessAllowed,
  recordIpRegistration,
  renderGeoBlockedHtml,
  resolveIpCountry,
  type ClientRequestContext,
} from './server/security.ts';
import {
  DdosGuard,
  classifyRequestTier,
  createEventLoopLoadShedder,
  hasMalformedHttpHeaders,
  isStaticPanelAssetPath,
  renderDdosBlockedHtml,
  wantsJsonResponse,
} from './server/ddos.ts';
import {
  DOCKER_IMAGES,
  getDefaultStartupConfig,
  isValidEnvKey,
  isValidGitBranch,
  normalizeServerStartup,
  parseSafeBuildInvocation,
  parseSafeStartupInvocation,
  resolveStartupCommand,
  validateGitAddress,
} from './server/startup.ts';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const SESSION_SECRET = getSessionSecret();
const SESSION_COOKIE_NAME = 'cmnty_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;

interface SessionPayload {
  uid: string;
  email: string;
  rootAdmin: boolean;
  exp: number;
}

interface AuthenticatedRequest extends Request {
  user?: PanelUser;
  clientContext?: ClientRequestContext & { country: string | null };
}

function signSessionToken(user: PanelUser): string {
  const payload: SessionPayload = {
    uid: user.id,
    email: user.email,
    rootAdmin: user.rootAdmin,
    exp: Date.now() + SESSION_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySessionToken(token: string): SessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!payload.uid || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (xfProto === 'https') return true;
  const cfVisitor = String(req.headers['cf-visitor'] || '');
  if (cfVisitor.includes('"https"')) return true;
  return false;
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: Request, res: Response): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'Max-Age=0',
  ];
  if (isHttpsRequest(req)) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function verifyCookieMutationOrigin(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return true;
  }
  if (req.headers['x-requested-with'] === 'cmnty-panel') {
    return true;
  }
  const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const originHeader = String(req.headers.origin || req.headers.referer || '').trim();
  if (!expectedHost || !originHeader) return false;
  try {
    const parsed = new URL(originHeader);
    return parsed.host.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

function resolveUserFromPayload(payload: SessionPayload): PanelUser | null {
  const db = readDb();
  const user = db.users.find((u) => u.id === payload.uid);
  if (user) return user;
  if (payload.uid === 'env-admin' && payload.rootAdmin) {
    return {
      id: 'env-admin',
      email: payload.email,
      passwordHash: '',
      rootAdmin: true,
      createdAt: new Date().toISOString(),
    };
  }
  return null;
}

function extractAuthenticatedUser(
  req: Request
): { user: PanelUser; viaCookie: boolean; payload: SessionPayload } | null {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim();
    const payload = verifySessionToken(token);
    if (payload) {
      const user = resolveUserFromPayload(payload);
      if (user) return { user, viaCookie: false, payload };
    }
  }

  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken) {
    const payload = verifySessionToken(cookieToken);
    if (payload) {
      const user = resolveUserFromPayload(payload);
      if (user) return { user, viaCookie: true, payload };
    }
  }

  return null;
}

function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authResult = extractAuthenticatedUser(req);
  if (!authResult) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (authResult.viaCookie && !verifyCookieMutationOrigin(req)) {
    res.status(403).json({ error: 'Cross-origin mutation blocked.' });
    return;
  }
  req.user = authResult.user;
  next();
}

function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authResult = extractAuthenticatedUser(req);
  if (!authResult) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (authResult.viaCookie && !verifyCookieMutationOrigin(req)) {
    res.status(403).json({ error: 'Cross-origin mutation blocked.' });
    return;
  }
  if (!authResult.user.rootAdmin) {
    res.status(403).json({ error: 'Administrator privileges required.' });
    return;
  }
  req.user = authResult.user;
  next();
}

function getAuthorizedServer(req: AuthenticatedRequest, uuid: string): { server: VpsServerRecord } | { errorStatus: number; error: string } {
  const db = readDb();
  const server = db.servers.find((s) => s.uuid === uuid);
  if (!server) {
    return { errorStatus: 404, error: 'Server not found.' };
  }
  if (!req.user?.rootAdmin && server.ownerId !== req.user?.id) {
    return { errorStatus: 403, error: 'You do not have access to this server.' };
  }
  return { server };
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function proxyToLocalPort(req: Request, res: Response, targetPort: number, rewritePath: string): void {
  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  delete headers['content-length'];
  delete headers['connection'];
  headers['x-forwarded-host'] = req.headers.host;
  headers['x-forwarded-proto'] = req.protocol;

  let finished = false;
  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: targetPort,
      path: rewritePath,
      method: req.method,
      headers,
      timeout: 20_000,
    },
    (proxyRes) => {
      if (finished || res.writableEnded) {
        proxyRes.resume();
        return;
      }
      res.status(proxyRes.statusCode || 502);
      for (const [key, val] of Object.entries(proxyRes.headers)) {
        if (val !== undefined && !HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
          res.setHeader(key, val);
        }
      }
      proxyRes.on('error', () => {
        if (!res.writableEnded) {
          res.destroy();
        }
      });
      proxyRes.pipe(res);
    }
  );

  const abortUpstream = () => {
    finished = true;
    if (!proxyReq.destroyed) {
      proxyReq.destroy();
    }
  };

  proxyReq.on('timeout', () => {
    proxyReq.destroy(new Error('Upstream request timeout'));
  });

  proxyReq.on('error', () => {
    finished = true;
    if (!res.headersSent) {
      res.status(502).send('502 Bad Gateway: Hosted server is offline or unreachable.');
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });

  req.on('aborted', abortUpstream);
  req.on('error', abortUpstream);
  res.on('close', () => {
    if (!res.writableEnded) {
      abortUpstream();
    }
  });

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    req.pipe(proxyReq);
  } else {
    proxyReq.end();
  }
}

async function startApplication(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  const panelDdosGuard = new DdosGuard({
    maxInFlightPerIp: 50,
    maxGlobalInFlight: 1200,
  });
  const loadShedder = createEventLoopLoadShedder(650);
  const ddosPruneTimer = setInterval(() => {
    panelDdosGuard.pruneExpired();
  }, 60_000);
  ddosPruneTimer.unref();

  // Security Headers, Malformed Header & URL Length Guard
  app.use((req: Request, res: Response, next: NextFunction) => {
    const malformed = hasMalformedHttpHeaders(req.headers);
    if (malformed) {
      res.setHeader('Connection', 'close');
      res.status(400).type('text/plain; charset=utf-8').send('Bad Request');
      return;
    }
    if ((req.originalUrl || '').length > 4096) {
      res.setHeader('Connection', 'close');
      res.status(414).type('text/plain; charset=utf-8').send('URI Too Long');
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    next();
  });

  // Anti-DDoS & Load-Shedding Middleware (runs BEFORE GeoIP, DB, Vite, and Proxy)
  app.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const ctx = extractClientContext(req);
    req.clientContext = { ...ctx, country: null };
    const clientIp = ctx.ip || 'unknown';

    const rawHost = (req.headers.host || '').split(':')[0].toLowerCase().trim();
    const isLikelyVhost = Boolean(
      rawHost && rawHost !== 'localhost' && rawHost !== '127.0.0.1' && !req.path.startsWith('/api/') && !isStaticPanelAssetPath(req.path)
    );

    if (loadShedder.isOverloaded()) {
      const hasSession = Boolean(req.headers.authorization || parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]);
      if (!hasSession) {
        res.setHeader('Retry-After', '5');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Connection', 'close');
        if (wantsJsonResponse(req)) {
          res.status(503).json({
            error: 'Server sedang menahan lonjakan trafik (Anti-DDoS). Coba beberapa detik lagi.',
            code: 'DDOS_LOAD_SHED',
          });
          return;
        }
        res.status(503).type('text/html; charset=utf-8').send(renderDdosBlockedHtml(503, 5, 'load_shed'));
        return;
      }
    }

    const tier = classifyRequestTier(req.method, req.path, isLikelyVhost);
    const rateDecision = panelDdosGuard.checkRateLimit(clientIp, tier, Date.now(), {
      allowAutoBan: !ctx.isLocalInternal,
    });
    if (!rateDecision.allowed) {
      res.setHeader('Retry-After', String(rateDecision.retryAfterSeconds));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'close');
      if (wantsJsonResponse(req)) {
        res.status(rateDecision.statusCode).json({
          error: `Terlalu banyak permintaan. Coba lagi dalam ${rateDecision.retryAfterSeconds} detik.`,
          code: 'RATE_LIMITED',
          retryAfter: rateDecision.retryAfterSeconds,
        });
        return;
      }
      res
        .status(rateDecision.statusCode)
        .type('text/html; charset=utf-8')
        .send(renderDdosBlockedHtml(429, rateDecision.retryAfterSeconds, rateDecision.reason || tier));
      return;
    }

    // SSE log streams stay open intentionally and have their own dedicated cap
    if (req.path.endsWith('/logs/stream')) {
      next();
      return;
    }

    const inFlight = panelDdosGuard.tryAcquireInFlight(clientIp);
    if (!inFlight.allowed) {
      res.setHeader('Retry-After', '3');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'close');
      if (wantsJsonResponse(req)) {
        res.status(503).json({
          error: 'Terlalu banyak koneksi bersamaan dari IP Anda.',
          code: 'TOO_MANY_CONCURRENT_REQUESTS',
        });
        return;
      }
      res.status(503).type('text/html; charset=utf-8').send(renderDdosBlockedHtml(503, 3, inFlight.reason || 'concurrency'));
      return;
    }
    res.once('close', inFlight.release);
    res.once('finish', inFlight.release);
    next();
  });

  // GeoIP Access Guard: allow only Indonesia (ID) & Malaysia (MY)
  app.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const ctx = req.clientContext || { ...extractClientContext(req), country: null };
    resolveIpCountry(ctx.ip, ctx.cfCountry)
      .then((country) => {
        req.clientContext = { ...ctx, country };
        if (!isGeoAccessAllowed(country, ctx.isLocalInternal)) {
          console.warn(
            `[security] Blocked non-ID/MY request: ip=${ctx.ip || 'unknown'} country=${country || 'UNKNOWN'} path=${req.path}`
          );
          if (wantsJsonResponse(req)) {
            res.status(403).json({
              error: 'Akses ditolak. Website ini hanya dapat diakses dari Indonesia (ID) dan Malaysia (MY).',
              code: 'GEO_BLOCKED',
              country: country || 'UNKNOWN',
            });
            return;
          }
          res.status(403).type('text/html; charset=utf-8').send(renderGeoBlockedHtml(country));
          return;
        }
        next();
      })
      .catch((err) => {
        next(err);
      });
  });

  // Virtual host routing for custom domains hitting Express directly (protected per-server)
  app.use((req: AuthenticatedRequest, res, next) => {
    const rawHost = (req.headers.host || '').split(':')[0].toLowerCase().trim();
    if (rawHost && rawHost !== 'localhost' && rawHost !== '127.0.0.1') {
      const db = readDb();
      const matched = db.domains.find((d) => d.domain === rawHost && d.status === 'active');
      if (matched) {
        const parsed = parseAllocation(matched.allocation);
        if (parsed) {
          const ctx = req.clientContext || { ...extractClientContext(req), country: null };
          const clientIp = ctx.ip || 'unknown';
          const serverDecision = perServerDdosGuard.evaluateServerRequest(
            matched.server_uuid,
            clientIp,
            {
              userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '',
              accept: typeof req.headers.accept === 'string' ? req.headers.accept : '',
              allowAutoBan: !ctx.isLocalInternal,
            }
          );
          if (!serverDecision.allowed) {
            res.setHeader('Retry-After', String(serverDecision.retryAfterSeconds));
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Connection', 'close');
            res
              .status(serverDecision.statusCode)
              .type('text/html; charset=utf-8')
              .send(
                renderDdosBlockedHtml(
                  serverDecision.statusCode === 503 ? 503 : 429,
                  serverDecision.retryAfterSeconds,
                  serverDecision.reason || 'server_rate_limit'
                )
              );
            return;
          }

          const serverInFlight = perServerDdosGuard.tryAcquireServerInFlight(
            matched.server_uuid,
            clientIp
          );
          if (!serverInFlight.allowed) {
            res.setHeader('Retry-After', '3');
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Connection', 'close');
            res
              .status(503)
              .type('text/html; charset=utf-8')
              .send(renderDdosBlockedHtml(503, 3, serverInFlight.reason || 'server_concurrency'));
            return;
          }
          res.once('close', serverInFlight.release);
          res.once('finish', serverInFlight.release);

          proxyToLocalPort(req, res, parsed.port, req.originalUrl);
          return;
        }
      }
    }
    next();
  });

  app.use(express.json({ limit: '5mb' }));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024, files: 50 },
  });

  // --- Auth Endpoints ---
  app.get('/api/auth/status', (req: AuthenticatedRequest, res) => {
    const db = readDb();
    const authResult = extractAuthenticatedUser(req);
    const clientIp = req.clientContext?.ip || extractClientContext(req).ip;

    if (authResult) {
      // Sliding refresh if session cookie has less than 5 days remaining
      const fiveDaysMs = 1000 * 60 * 60 * 24 * 5;
      if (authResult.viaCookie && authResult.payload.exp - Date.now() < fiveDaysMs) {
        setSessionCookie(req, res, signSessionToken(authResult.user));
      }
    }

    res.json({
      initialized: db.users.length > 0,
      envPasscodeConfigured: Boolean(process.env.ADMIN_PASSCODE),
      canRegister: !hasIpRegisteredAccount(db, clientIp),
      clientCountry: req.clientContext?.country || null,
      user: authResult
        ? { id: authResult.user.id, email: authResult.user.email, rootAdmin: authResult.user.rootAdmin }
        : null,
    });
  });

  app.post('/api/auth/setup', (req: AuthenticatedRequest, res) => {
    const db = readDb();
    if (db.users.length > 0 || process.env.ADMIN_PASSCODE) {
      res.status(409).json({ error: 'Panel administrator has already been configured.' });
      return;
    }
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !email.includes('@')) {
      res.status(422).json({ error: 'Valid administrator email is required.' });
      return;
    }
    if (password.length < 8) {
      res.status(422).json({ error: 'Password must be at least 8 characters.' });
      return;
    }
    const clientIp = req.clientContext?.ip || extractClientContext(req).ip;
    const user: PanelUser = {
      id: crypto.randomUUID(),
      email,
      passwordHash: hashPassword(password),
      rootAdmin: true,
      registeredIp: clientIp || undefined,
      createdAt: new Date().toISOString(),
    };
    db.users.push(user);
    writeDb(db);
    const token = signSessionToken(user);
    setSessionCookie(req, res, token);
    res.status(201).json({
      token,
      user: { id: user.id, email: user.email, rootAdmin: user.rootAdmin },
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const db = readDb();

    const envPasscode = process.env.ADMIN_PASSCODE;
    if (envPasscode && password) {
      const providedBuf = Buffer.from(password, 'utf8');
      const expectedBuf = Buffer.from(envPasscode, 'utf8');
      if (providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        const adminUser: PanelUser = db.users.find((u) => u.rootAdmin) || {
          id: 'env-admin',
          email: email || 'admin@panel.local',
          passwordHash: '',
          rootAdmin: true,
          createdAt: new Date().toISOString(),
        };
        const token = signSessionToken(adminUser);
        setSessionCookie(req, res, token);
        res.json({
          token,
          user: { id: adminUser.id, email: adminUser.email, rootAdmin: true },
        });
        return;
      }
    }

    const found = db.users.find((u) => u.email === email);
    if (!found || !verifyPassword(password, found.passwordHash)) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }
    const token = signSessionToken(found);
    setSessionCookie(req, res, token);
    res.json({
      token,
      user: { id: found.id, email: found.email, rootAdmin: found.rootAdmin },
    });
  });

  app.post('/api/auth/register', (req: AuthenticatedRequest, res) => {
    const db = readDb();
    if (db.users.length === 0) {
      res.status(400).json({ error: 'Claim panel administrator first.' });
      return;
    }

    const ctx = req.clientContext || { ...extractClientContext(req), country: null };
    if (hasIpRegisteredAccount(db, ctx.ip)) {
      res.status(429).json({
        error: 'Batas registrasi tercapai: Setiap alamat IP hanya diperbolehkan membuat 1 akun.',
        code: 'IP_REGISTRATION_LIMIT',
      });
      return;
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !email.includes('@') || password.length < 8) {
      res.status(422).json({ error: 'Valid email and password (min 8 chars) are required.' });
      return;
    }
    if (db.users.some((u) => u.email === email)) {
      res.status(409).json({ error: 'Account with that email already exists.' });
      return;
    }
    const user: PanelUser = {
      id: crypto.randomUUID(),
      email,
      passwordHash: hashPassword(password),
      rootAdmin: false,
      registeredIp: ctx.ip || undefined,
      createdAt: new Date().toISOString(),
    };
    db.users.push(user);
    recordIpRegistration(db, ctx.ip);
    writeDb(db);
    const token = signSessionToken(user);
    setSessionCookie(req, res, token);
    res.status(201).json({
      token,
      user: { id: user.id, email: user.email, rootAdmin: user.rootAdmin },
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // --- VPS Server Management ---
  app.get('/api/servers', requireAuth, (req: AuthenticatedRequest, res) => {
    const db = readDb();
    const visible = req.user!.rootAdmin
      ? db.servers
      : db.servers.filter((s) => s.ownerId === req.user!.id);

    const ownerEmailById = req.user!.rootAdmin
      ? new Map(db.users.map((u) => [u.id, u.email]))
      : null;

    const enriched = visible.map((s) => {
      const runtime = getRuntimeSnapshot(s.uuid);
      const domainCount = db.domains.filter((d) => d.server_uuid === s.uuid).length;
      const startup = normalizeServerStartup(s);
      const resolvedStartupCommand = resolveStartupCommand(
        startup.startupCommand,
        startup.variables,
        s.allocations[0]?.port
      );
      return {
        ...s,
        ...(ownerEmailById ? { ownerEmail: ownerEmailById.get(s.ownerId) } : {}),
        startup,
        resolvedStartupCommand,
        isRunning: runtime.isRunning,
        phase: runtime.phase,
        uptimeSeconds: runtime.uptimeSeconds,
        fileCount: runtime.fileCount,
        totalBytes: runtime.totalBytes,
        domainCount,
      };
    });
    res.json({ servers: enriched });
  });

  app.post('/api/servers', requireAuth, async (req: AuthenticatedRequest, res) => {
    const name = String(req.body?.name || '').trim();
    const runtime = req.body?.runtime === 'node' ? 'node' : 'static';
    const defaultEntry = runtime === 'node' ? 'index.js' : 'index.html';
    const rawEntry = typeof req.body?.entryFile === 'string' ? req.body.entryFile.trim() : '';
    const entryFile = rawEntry || defaultEntry;

    if (!name || name.length > 60) {
      res.status(422).json({ error: 'Server name is required (1-60 characters).' });
      return;
    }

    const db = readDb();
    const ownedServerCount = db.servers.filter((s) => s.ownerId === req.user!.id).length;
    if (ownedServerCount >= 3) {
      res.status(403).json({
        error: 'Maksimal 3 server per akun telah tercapai. Hapus salah satu server untuk membuat server baru.',
      });
      return;
    }

    try {
      const port = await allocateNextFreePort(db);
      const uuid = crypto.randomUUID().slice(0, 8);
      const startup = getDefaultStartupConfig(runtime, entryFile);
      const newServer: VpsServerRecord = {
        uuid,
        name,
        ownerId: req.user!.id,
        runtime,
        entryFile,
        startup,
        allocations: [{ id: Date.now(), ip: '127.0.0.1', port, isDefault: true }],
        status: 'running',
        createdAt: new Date().toISOString(),
      };

      provisionServerWorkspace(uuid, name, runtime, entryFile);
      await startServerRuntime(newServer);

      db.servers.push(newServer);
      writeDb(db);
      res.status(201).json({
        server: {
          ...newServer,
          resolvedStartupCommand: resolveStartupCommand(startup.startupCommand, startup.variables, port),
          isRunning: true,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to provision server.' });
    }
  });

  app.get('/api/servers/:uuid', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const { server } = authRes;
    const db = readDb();
    const runtime = getRuntimeSnapshot(server.uuid);
    const domainCount = db.domains.filter((d) => d.server_uuid === server.uuid).length;
    const startup = normalizeServerStartup(server);
    res.json({
      server: {
        ...server,
        startup,
        resolvedStartupCommand: resolveStartupCommand(
          startup.startupCommand,
          startup.variables,
          server.allocations[0]?.port
        ),
        ...runtime,
        domainCount,
      },
    });
  });

  const sseByIp = new Map<string, number>();
  const sseByServer = new Map<string, number>();
  let totalSseCount = 0;
  const MAX_SSE_PER_IP = 15;
  const MAX_SSE_PER_SERVER = 20;
  const MAX_SSE_TOTAL = 250;

  app.get('/api/servers/:uuid/logs/stream', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }

    const uuid = authRes.server.uuid;
    const clientIp = req.clientContext?.ip || 'unknown';
    const currentIpSse = sseByIp.get(clientIp) || 0;
    const currentServerSse = sseByServer.get(uuid) || 0;
    if (
      totalSseCount >= MAX_SSE_TOTAL ||
      currentIpSse >= MAX_SSE_PER_IP ||
      currentServerSse >= MAX_SSE_PER_SERVER
    ) {
      res.status(429).json({ error: 'Terlalu banyak koneksi log stream aktif pada server ini.' });
      return;
    }

    totalSseCount += 1;
    sseByIp.set(clientIp, currentIpSse + 1);
    sseByServer.set(uuid, currentServerSse + 1);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    const writeEvent = (payload: unknown) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        cleanup();
      }
    };

    const snapshot = getRuntimeSnapshot(uuid);
    writeEvent({
      type: 'snapshot',
      logs: snapshot.logs,
      isRunning: snapshot.isRunning,
      phase: snapshot.phase,
    });

    const unsubscribe = subscribeServerEvents(uuid, (event) => {
      writeEvent(event);
    });

    const keepAlive = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, 15000);
    keepAlive.unref();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      unsubscribe();
      totalSseCount = Math.max(0, totalSseCount - 1);
      const count = sseByIp.get(clientIp) || 0;
      if (count <= 1) {
        sseByIp.delete(clientIp);
      } else {
        sseByIp.set(clientIp, count - 1);
      }
      const srvCount = sseByServer.get(uuid) || 0;
      if (srvCount <= 1) {
        sseByServer.delete(uuid);
      } else {
        sseByServer.set(uuid, srvCount - 1);
      }
    };

    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
  });

  app.post('/api/servers/:uuid/logs/clear', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    clearServerLogs(authRes.server.uuid);
    res.json({ ok: true });
  });

  // --- Pterodactyl-style Server Startup Configuration ---
  app.get('/api/servers/:uuid/startup', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const { server } = authRes;
    const startup = normalizeServerStartup(server);
    res.json({
      runtime: server.runtime,
      startup,
      resolvedCommand: resolveStartupCommand(
        startup.startupCommand,
        startup.variables,
        server.allocations[0]?.port
      ),
      dockerImages: DOCKER_IMAGES,
    });
  });

  app.put('/api/servers/:uuid/startup', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }

    const db = readDb();
    const target = db.servers.find((s) => s.uuid === authRes.server.uuid);
    if (!target) {
      res.status(404).json({ error: 'Server not found.' });
      return;
    }

    const currentStartup = normalizeServerStartup(target);
    const requestedImageId =
      typeof req.body?.dockerImage === 'string' && req.body.dockerImage.trim()
        ? req.body.dockerImage.trim()
        : currentStartup.dockerImage;

    const imageMeta = DOCKER_IMAGES.find((img) => img.id === requestedImageId);
    if (!imageMeta) {
      res.status(422).json({ error: 'Selected Docker image is not supported.' });
      return;
    }

    const nextRuntime: 'static' | 'node' = imageMeta.runtime;
    const rawVars = req.body?.variables && typeof req.body.variables === 'object' ? req.body.variables : {};
    const defaultForNext = getDefaultStartupConfig(nextRuntime);

    const nextVariables: Record<string, string> = { ...defaultForNext.variables };
    if (target.runtime === nextRuntime) {
      Object.assign(nextVariables, currentStartup.variables);
    }
    for (const [key, val] of Object.entries(rawVars as Record<string, unknown>)) {
      if (/^[A-Z0-9_]{1,40}$/.test(key) && typeof val === 'string') {
        nextVariables[key] = val.trim();
      }
    }

    const mainFile = (nextVariables.MAIN_FILE || (nextRuntime === 'node' ? 'index.js' : 'index.html'))
      .replace(/^\/home\/container\//, '')
      .trim();
    if (!mainFile) {
      res.status(422).json({ error: 'MAIN_FILE cannot be empty.' });
      return;
    }

    const serverDir = getServerDir(target.uuid);
    try {
      resolveConfinedPath(serverDir, mainFile);
    } catch {
      res.status(422).json({ error: 'MAIN_FILE must be a valid relative path inside /home/container.' });
      return;
    }
    nextVariables.MAIN_FILE = mainFile;

    if (nextVariables.GIT_ADDRESS) {
      const checkedGit = validateGitAddress(nextVariables.GIT_ADDRESS);
      if (checkedGit === null) {
        res.status(422).json({ error: 'GIT_ADDRESS must be a valid public HTTPS repository URL.' });
        return;
      }
      nextVariables.GIT_ADDRESS = checkedGit;
    }

    if (nextVariables.BRANCH && !isValidGitBranch(nextVariables.BRANCH)) {
      res.status(422).json({ error: 'BRANCH contains invalid characters.' });
      return;
    }

    if (nextVariables.NODE_ENV && nextVariables.NODE_ENV !== 'production' && nextVariables.NODE_ENV !== 'development') {
      nextVariables.NODE_ENV = 'production';
    }

    const rawCmd =
      typeof req.body?.startupCommand === 'string' && req.body.startupCommand.trim()
        ? req.body.startupCommand.trim()
        : target.runtime === nextRuntime
        ? currentStartup.startupCommand
        : imageMeta.defaultCommand;

    const resolvedCommand = resolveStartupCommand(
      rawCmd,
      nextVariables,
      target.allocations[0]?.port
    );

    try {
      parseSafeStartupInvocation(resolvedCommand, nextRuntime, serverDir);
      if (nextRuntime === 'node' && nextVariables.BUILD_COMMAND) {
        parseSafeBuildInvocation(nextVariables.BUILD_COMMAND, serverDir);
      }
    } catch (err) {
      res.status(422).json({
        error: err instanceof Error ? err.message : 'Invalid startup command.',
      });
      return;
    }

    const nextCustomEnv: Record<string, string> = {};
    if (req.body?.customEnv && typeof req.body.customEnv === 'object') {
      for (const [k, v] of Object.entries(req.body.customEnv as Record<string, unknown>)) {
        const cleanKey = k.trim();
        if (!cleanKey) continue;
        if (!isValidEnvKey(cleanKey)) {
          res.status(422).json({
            error: `Invalid or reserved environment variable name "${cleanKey}".`,
          });
          return;
        }
        nextCustomEnv[cleanKey] = typeof v === 'string' ? v : String(v ?? '');
      }
    } else if (currentStartup.customEnv) {
      Object.assign(nextCustomEnv, currentStartup.customEnv);
    }

    target.runtime = nextRuntime;
    target.entryFile = mainFile;
    target.startup = {
      startupCommand: rawCmd,
      dockerImage: imageMeta.id,
      variables: nextVariables,
      customEnv: nextCustomEnv,
    };

    const shouldRestart = Boolean(req.body?.restart);
    if (shouldRestart) {
      try {
        await restartServerRuntime(target, { backgroundHooks: true });
        target.status = 'running';
      } catch (err) {
        writeDb(db);
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Startup saved, but restart failed.',
          startup: target.startup,
          resolvedCommand,
        });
        return;
      }
    }

    writeDb(db);
    res.json({
      message: shouldRestart
        ? 'Startup settings saved and server restarted.'
        : 'Startup settings saved.',
      runtime: target.runtime,
      startup: target.startup,
      resolvedCommand,
    });
  });

  app.post('/api/servers/:uuid/power', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const action = String(req.body?.action || '');
    const db = readDb();
    const target = db.servers.find((s) => s.uuid === authRes.server.uuid)!;

    try {
      if (action === 'start') {
        await startServerRuntime(target, { backgroundHooks: true });
        target.status = 'running';
      } else if (action === 'stop') {
        await stopServerRuntime(target.uuid);
        target.status = 'stopped';
      } else if (action === 'restart') {
        await restartServerRuntime(target, { backgroundHooks: true });
        target.status = 'running';
      } else {
        res.status(422).json({ error: 'Invalid power action.' });
        return;
      }
      writeDb(db);
      res.json({ status: target.status, runtime: getRuntimeSnapshot(target.uuid) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Power action failed.' });
    }
  });

  app.delete('/api/servers/:uuid', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const uuid = authRes.server.uuid;
    await stopServerRuntime(uuid);

    const db = readDb();
    const attachedDomains = db.domains.filter((d) => d.server_uuid === uuid);
    const remainingDomains = db.domains.filter((d) => d.server_uuid !== uuid);

    let auth = null;
    try {
      auth = buildCloudflareAuth(db.cf_config);
    } catch {
      auth = null;
    }

    for (const dom of attachedDomains) {
      if (auth) {
        const zoneId =
          dom.zone_id ||
          (dom.root_domain ? await findZoneId(dom.root_domain, auth).catch(() => '') : '');
        await deleteCloudflareRecord(
          zoneId,
          dom.cf_record_id,
          auth,
          dom.domain,
          db.cf_config.tunnel_cname
        ).catch((err) => {
          console.warn(`[webdomains] deleteCloudflareRecord warning for ${dom.domain}:`, err);
        });
      }
      await syncTunnelIngressRemove(dom.domain, remainingDomains, db.cf_config, auth).catch((err) => {
        console.warn(`[webdomains] syncTunnelIngressRemove warning for ${dom.domain}:`, err);
      });
    }

    db.domains = remainingDomains;
    db.servers = db.servers.filter((s) => s.uuid !== uuid);
    writeDb(db);
    deleteServerWorkspace(uuid);

    res.json({ message: 'Server deleted.' });
  });

  // --- Real File Explorer Routes ---
  app.get('/api/servers/:uuid/files', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const relPath = String(req.query.path || '');
    const serverDir = getServerDir(authRes.server.uuid);
    try {
      const listing = listDirectoryEntries(serverDir, relPath);
      res.json(listing);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode || 403;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Invalid directory path.' });
    }
  });

  app.get('/api/servers/:uuid/files/content', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const relPath = String(req.query.path || '');
    const serverDir = getServerDir(authRes.server.uuid);
    let targetFile: string;
    try {
      targetFile = resolveConfinedPath(serverDir, relPath);
    } catch {
      res.status(403).json({ error: 'Invalid file path.' });
      return;
    }
    try {
      const stat = fs.statSync(targetFile);
      if (!stat.isFile()) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }
      if (stat.size > 2 * 1024 * 1024) {
        res.status(413).json({ error: 'File is too large for inline editor (max 2MB).' });
        return;
      }
      const content = fs.readFileSync(targetFile, 'utf8');
      res.json({ path: relPath, content });
    } catch {
      res.status(404).json({ error: 'File not found.' });
    }
  });

  app.put('/api/servers/:uuid/files/content', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const relPath = String(req.body?.path || '').trim();
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    if (!relPath) {
      res.status(422).json({ error: 'File path is required.' });
      return;
    }
    const serverDir = getServerDir(authRes.server.uuid);
    let targetFile: string;
    try {
      targetFile = resolveConfinedPath(serverDir, relPath);
    } catch {
      res.status(403).json({ error: 'Invalid file path.' });
      return;
    }
    try {
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.writeFileSync(targetFile, content, 'utf8');
      invalidateDirectoryStats(serverDir);
      res.json({ message: 'File saved.' });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to write file.' });
    }
  });

  app.post('/api/servers/:uuid/files/folder', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const relPath = String(req.body?.path || '').trim();
    if (!relPath) {
      res.status(422).json({ error: 'Folder path is required.' });
      return;
    }
    const serverDir = getServerDir(authRes.server.uuid);
    let targetDir: string;
    try {
      targetDir = resolveConfinedPath(serverDir, relPath);
    } catch {
      res.status(403).json({ error: 'Invalid folder path.' });
      return;
    }
    try {
      fs.mkdirSync(targetDir, { recursive: true });
      invalidateDirectoryStats(serverDir);
      res.status(201).json({ message: 'Folder created.' });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create folder.' });
    }
  });

  app.post('/api/servers/:uuid/files/upload', requireAuth, upload.array('files', 50), (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const files = (req.files as Express.Multer.File[]) || [];
    if (files.length === 0) {
      res.status(422).json({ error: 'No files uploaded.' });
      return;
    }
    const baseSubDir = String(req.body?.targetDir || '').trim();
    const serverDir = getServerDir(authRes.server.uuid);

    let uploadBaseDir: string;
    try {
      uploadBaseDir = resolveConfinedPath(serverDir, baseSubDir);
    } catch {
      res.status(403).json({ error: 'Invalid target directory.' });
      return;
    }

    try {
      const uploadedNames: string[] = [];
      for (const file of files) {
        const cleanName = path.basename(file.originalname || 'file');
        let destPath: string;
        try {
          destPath = resolveConfinedPath(uploadBaseDir, cleanName);
        } catch {
          res.status(403).json({ error: `Invalid filename: ${cleanName}` });
          return;
        }
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, file.buffer);
        uploadedNames.push(cleanName);
      }
      invalidateDirectoryStats(serverDir);
      res.status(201).json({ uploaded: uploadedNames });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
    }
  });

  app.post('/api/servers/:uuid/files/rename', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const fromRel = String(req.body?.from || '').trim();
    const toRel = String(req.body?.to || '').trim();
    if (!fromRel || !toRel) {
      res.status(422).json({ error: 'Source and destination paths are required.' });
      return;
    }
    const serverDir = getServerDir(authRes.server.uuid);
    let fromAbs: string;
    let toAbs: string;
    try {
      fromAbs = resolveConfinedPath(serverDir, fromRel);
      toAbs = resolveConfinedPath(serverDir, toRel);
    } catch {
      res.status(403).json({ error: 'Invalid path.' });
      return;
    }
    if (!fs.existsSync(fromAbs)) {
      res.status(404).json({ error: 'Source not found.' });
      return;
    }
    try {
      fs.mkdirSync(path.dirname(toAbs), { recursive: true });
      fs.renameSync(fromAbs, toAbs);
      invalidateDirectoryStats(serverDir);
      res.json({ message: 'Renamed.' });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Rename failed.' });
    }
  });

  app.get('/api/servers/:uuid/files/download', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const relPath = String(req.query.path || '');
    const serverDir = getServerDir(authRes.server.uuid);
    let targetFile: string;
    try {
      targetFile = resolveConfinedPath(serverDir, relPath);
    } catch {
      res.status(403).json({ error: 'Invalid path.' });
      return;
    }
    try {
      const stat = fs.statSync(targetFile);
      if (!stat.isFile()) {
        res.status(404).json({ error: 'File not found.' });
        return;
      }
    } catch {
      res.status(404).json({ error: 'File not found.' });
      return;
    }
    res.download(targetFile, path.basename(targetFile), (err) => {
      if (err && !res.headersSent) {
        res.status(500).json({ error: 'Failed to download file.' });
      }
    });
  });

  app.delete('/api/servers/:uuid/files', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const relPath = String(req.query.path || '').trim();
    if (!relPath) {
      res.status(422).json({ error: 'Path is required.' });
      return;
    }
    const serverDir = getServerDir(authRes.server.uuid);
    let targetPath: string;
    try {
      targetPath = resolveConfinedPath(serverDir, relPath);
    } catch {
      res.status(403).json({ error: 'Invalid path.' });
      return;
    }
    if (targetPath === path.resolve(serverDir)) {
      res.status(403).json({ error: 'Cannot delete server root.' });
      return;
    }
    if (!fs.existsSync(targetPath)) {
      res.status(404).json({ error: 'File or folder not found.' });
      return;
    }
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      invalidateDirectoryStats(serverDir);
      res.json({ message: 'Deleted.' });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Delete failed.' });
    }
  });

  app.post('/api/servers/:uuid/files/copy', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const relPath = String(req.body?.location || '').trim();
    if (!relPath) {
      res.status(422).json({ error: 'Location is required.' });
      return;
    }
    try {
      const serverDir = getServerDir(authRes.server.uuid);
      const copiedPath = copyServerEntry(serverDir, relPath);
      invalidateDirectoryStats(serverDir);
      res.status(201).json({ path: copiedPath });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode || 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Copy failed.' });
    }
  });

  app.post('/api/servers/:uuid/files/chmod', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const relPath = String(req.body?.file || '').trim();
    const mode = String(req.body?.mode || '').trim();
    if (!relPath || !mode) {
      res.status(422).json({ error: 'File path and permissions mode are required.' });
      return;
    }
    try {
      const applied = chmodServerEntry(getServerDir(authRes.server.uuid), relPath, mode);
      res.json({ mode: applied });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode || 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Chmod failed.' });
    }
  });

  app.post('/api/servers/:uuid/files/move', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const files = Array.isArray(req.body?.files) ? (req.body.files as string[]) : [];
    const destination = String(req.body?.destination || '').trim();
    if (files.length === 0) {
      res.status(422).json({ error: 'No files selected to move.' });
      return;
    }
    try {
      const serverDir = getServerDir(authRes.server.uuid);
      const moved = moveServerEntries(serverDir, files, destination);
      invalidateDirectoryStats(serverDir);
      res.json({ moved });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode || 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Move failed.' });
    }
  });

  app.post('/api/servers/:uuid/files/compress', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const root = String(req.body?.root || '').trim();
    const files = Array.isArray(req.body?.files) ? (req.body.files as string[]) : [];
    const format = req.body?.format === 'zip' ? 'zip' : 'tar.gz';
    try {
      const serverDir = getServerDir(authRes.server.uuid);
      const archive = await archiveServerEntries(serverDir, root, files, format);
      invalidateDirectoryStats(serverDir);
      res.status(201).json(archive);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode || 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Failed to create archive.' });
    }
  });

  app.post('/api/servers/:uuid/files/decompress', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const file = String(req.body?.file || '').trim();
    if (!file) {
      res.status(422).json({ error: 'Archive path is required.' });
      return;
    }
    try {
      const serverDir = getServerDir(authRes.server.uuid);
      const result = await unarchiveServerEntry(serverDir, file);
      invalidateDirectoryStats(serverDir);
      res.json(result);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode || 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Failed to extract archive.' });
    }
  });

  app.post('/api/servers/:uuid/files/delete', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const files = Array.isArray(req.body?.files) ? (req.body.files as string[]) : [];
    if (files.length === 0) {
      res.status(422).json({ error: 'Select at least one file or folder to delete.' });
      return;
    }
    try {
      const serverDir = getServerDir(authRes.server.uuid);
      const deleted = deleteServerEntries(serverDir, files);
      invalidateDirectoryStats(serverDir);
      res.json({ deleted });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode || 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Bulk delete failed.' });
    }
  });

  // --- Blueprint Extension Routes: Free Subdomains (Client API) ---
  app.get('/api/client/extensions/webdomains/servers/:uuid', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const db = readDb();
    const domains = db.domains.filter((d) => d.server_uuid === authRes.server.uuid);
    res.json({
      domains,
      rootDomains: db.cf_config.root_domains || [],
    });
  });

  app.post('/api/client/extensions/webdomains/servers/:uuid', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const { server } = authRes;
    const db = readDb();
    const cf = db.cf_config;
    const rootDomains = cf.root_domains || [];

    if (!cf.encrypted_api_key || !cf.tunnel_cname) {
      res.status(400).json({ error: 'Admin belum mengonfigurasi Cloudflare API dan Tunnel.' });
      return;
    }
    if (rootDomains.length === 0) {
      res.status(400).json({ error: 'Admin belum menambahkan domain root untuk subdomain gratis.' });
      return;
    }

    const existingServerDomains = db.domains.filter((d) => d.server_uuid === server.uuid).length;
    if (existingServerDomains >= 1) {
      res.status(403).json({
        error: 'Setiap server hanya dapat membuat maksimal 1 domain. Hapus domain yang ada terlebih dahulu.',
      });
      return;
    }

    const allocationRaw = String(req.body?.allocation || '').trim();
    const parsedAlloc = parseAllocation(allocationRaw);
    if (!parsedAlloc) {
      res.status(422).json({ error: 'Invalid allocation format.' });
      return;
    }
    const ownedAlloc = server.allocations.some((a) => `${a.ip}:${a.port}` === `${parsedAlloc.ip}:${parsedAlloc.port}`);
    if (!ownedAlloc) {
      res.status(422).json({ error: 'Selected allocation does not belong to this server.' });
      return;
    }

    const rawRoot = String(req.body?.rootDomain || '').trim().toLowerCase().replace(/\.+$/, '');
    const rawSub = String(req.body?.subdomain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');

    let chosenRoot = rawRoot;
    let chosenSub = rawSub;

    if (!chosenRoot && typeof req.body?.domain === 'string') {
      const candidate = validateDomainHostname(req.body.domain);
      if (candidate) {
        const matchedRoot = [...rootDomains]
          .sort((a, b) => b.length - a.length)
          .find((r) => candidate.endsWith(`.${r}`));
        if (matchedRoot) {
          chosenRoot = matchedRoot;
          chosenSub = candidate.slice(0, -(matchedRoot.length + 1));
        }
      }
    }

    if (!chosenRoot || !rootDomains.includes(chosenRoot)) {
      res.status(422).json({ error: 'Pilih domain root yang tersedia dari daftar Admin.' });
      return;
    }

    if (!chosenSub || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(chosenSub)) {
      res.status(422).json({
        error: 'Nama subdomain tidak valid. Gunakan huruf kecil, angka, dan tanda hubung (contoh: myapp).',
      });
      return;
    }

    const reservedLabel = findReservedSubdomainLabel(chosenSub);
    if (reservedLabel) {
      res.status(422).json({
        error: `Subdomain "${reservedLabel}" termasuk nama terlarang/sistem (api, admin, panel, node, dll) dan tidak dapat digunakan.`,
      });
      return;
    }

    const domain = validateDomainHostname(`${chosenSub}.${chosenRoot}`);
    if (!domain) {
      res.status(422).json({ error: 'Kombinasi subdomain dan domain root tidak valid.' });
      return;
    }

    const panelHost = (req.get('host') || '').split(':')[0].toLowerCase().trim();
    if (panelHost && domain === panelHost) {
      res.status(409).json({ error: 'Subdomain ini dipakai oleh panel dan tidak dapat digunakan.' });
      return;
    }

    if (db.domains.some((d) => d.domain.toLowerCase() === domain.toLowerCase())) {
      res.status(409).json({ error: `Subdomain ${domain} sudah dipakai oleh server lain dan tidak dapat digunakan hingga pemiliknya menghapusnya.` });
      return;
    }

    let auth;
    try {
      auth = buildCloudflareAuth(cf);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to decrypt API Key.' });
      return;
    }

    const alreadyInTunnel = await isHostnameInRemoteTunnel(domain, cf, auth);
    if (alreadyInTunnel) {
      res.status(409).json({ error: `Subdomain ${domain} sudah terdaftar di rute Cloudflare Tunnel.` });
      return;
    }

    let zoneId = '';
    let zoneAccountId: string | undefined;
    try {
      const zoneInfo = await findZoneInfo(chosenRoot, auth);
      zoneId = zoneInfo?.id || '';
      zoneAccountId = zoneInfo?.accountId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Cloudflare zone lookup failed.';
      res.status(422).json({ error: msg });
      return;
    }

    if (!zoneId) {
      res.status(422).json({
        error: `Domain root "${chosenRoot}" tidak ditemukan di akun Cloudflare Admin.`,
      });
      return;
    }

    const normalizedTunnelCname = normalizeTunnelCnameTarget(cf.tunnel_cname);
    try {
      await verifyCloudflareTunnelTarget(normalizedTunnelCname, zoneAccountId, cf.account_id, auth);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Cloudflare Tunnel verification failed.';
      res.status(422).json({ error: msg });
      return;
    }

    await ensureZoneSslAndProtocolBestEffort(zoneId, auth);

    let cfRecordId = '';
    try {
      cfRecordId = await createCloudflareCname(zoneId, domain, normalizedTunnelCname, auth);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Cloudflare DNS record creation failed.';
      console.error(`[webdomains] createCloudflareCname error for ${domain}:`, msg);
      const isConflict = /sudah memiliki DNS record|sudah terdaftar/i.test(msg);
      res.status(isConflict ? 409 : 422).json({ error: msg });
      return;
    }

    const newRecord: DomainRecord = {
      id: Date.now() + Math.floor(Math.random() * 900 + 100),
      server_uuid: server.uuid,
      domain,
      root_domain: chosenRoot,
      allocation: `${parsedAlloc.ip}:${parsedAlloc.port}`,
      cf_record_id: cfRecordId,
      zone_id: zoneId,
      status: 'active',
      createdAt: new Date().toISOString(),
    };

    try {
      const mode = await syncTunnelIngressAdd(
        domain,
        parsedAlloc.port,
        [...db.domains, newRecord],
        cf,
        auth
      );
      newRecord.tunnel_mode = mode;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update tunnel config.';
      console.error(`[webdomains] syncTunnelIngressAdd error for ${domain}:`, msg);
      await deleteCloudflareRecord(
        newRecord.zone_id,
        newRecord.cf_record_id,
        auth,
        newRecord.domain,
        cf.tunnel_cname
      ).catch(() => {});
      res.status(500).json({ error: msg });
      return;
    }

    db.domains.push(newRecord);
    writeDb(db);
    res.status(201).json({
      message: `Subdomain ${domain} aktif. Jika belum langsung terbuka, tunggu sekitar 10–30 detik hingga domain siap diakses lalu muat ulang halaman.`,
      domain: newRecord,
    });
  });

  app.delete('/api/client/extensions/webdomains/servers/:uuid/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const idNum = Number(req.params.id);
    const db = readDb();
    const targetIndex = db.domains.findIndex(
      (d) => d.id === idNum && d.server_uuid === authRes.server.uuid
    );
    if (targetIndex === -1) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }

    const target = db.domains[targetIndex];
    const remaining = db.domains.filter((_, i) => i !== targetIndex);

    let auth = null;
    try {
      auth = buildCloudflareAuth(db.cf_config);
    } catch {
      auth = null;
    }

    if (auth) {
      const zoneId =
        target.zone_id ||
        (target.root_domain ? await findZoneId(target.root_domain, auth).catch(() => '') : '');
      await deleteCloudflareRecord(
        zoneId,
        target.cf_record_id,
        auth,
        target.domain,
        db.cf_config.tunnel_cname
      ).catch((err) => {
        console.warn(`[webdomains] deleteCloudflareRecord warning for ${target.domain}:`, err);
      });
    }
    await syncTunnelIngressRemove(target.domain, remaining, db.cf_config, auth).catch((err) => {
      console.warn(`[webdomains] syncTunnelIngressRemove warning for ${target.domain}:`, err);
    });

    db.domains = remaining;
    writeDb(db);
    res.json({ message: 'Deleted.' });
  });

  // --- Blueprint Extension Routes: Admin Config & Root Domains (Application API) ---
  app.get('/api/application/extensions/webdomains/config', requireAdmin, (_req, res) => {
    const db = readDb();
    const cf = db.cf_config;
    res.json({
      cf_email: cf.email || '',
      tunnel_cname: cf.tunnel_cname || '',
      root_domains: cf.root_domains || [],
      has_api_key: Boolean(cf.encrypted_api_key),
      has_tunnel_token: Boolean(cf.encrypted_tunnel_token),
      account_id: cf.account_id || '',
      tunnel_id: cf.tunnel_id || '',
    });
  });

  app.post('/api/application/extensions/webdomains/config', requireAdmin, async (req, res) => {
    const db = readDb();
    const cf = db.cf_config;
    const secret = getEncryptionSecret();

    const cfKey = typeof req.body?.cf_key === 'string' ? req.body.cf_key.trim() : '';
    const cfEmail = typeof req.body?.cf_email === 'string' ? req.body.cf_email.trim() : '';
    const tunnelCname = typeof req.body?.tunnel_cname === 'string' ? req.body.tunnel_cname.trim() : '';
    const tunnelToken = typeof req.body?.tunnel_token === 'string' ? req.body.tunnel_token.trim() : '';

    if (cfKey) {
      cf.encrypted_api_key = encryptSecret(cfKey, secret);
      cf.auth_mode = /^[a-f0-9]{32,38}$/i.test(cfKey) ? 'global_key' : 'api_token';
    }
    if (cfEmail) cf.email = cfEmail;
    if (tunnelCname) {
      const normalizedCname = normalizeTunnelCnameTarget(tunnelCname);
      if (!normalizedCname || !validateDomainHostname(normalizedCname)) {
        res.status(422).json({
          error: 'Format Tunnel CNAME Target tidak valid. Contoh: <TUNNEL-ID>.cfargotunnel.com',
        });
        return;
      }
      cf.tunnel_cname = normalizedCname;
      const cnameMatch = normalizedCname.match(
        /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:fed-)?cfargotunnel\.com$/
      );
      if (cnameMatch && !tunnelToken) {
        cf.tunnel_id = cnameMatch[1];
      }
    }
    if (tunnelToken) {
      const decoded = decodeTunnelTokenPayload(tunnelToken);
      if (!decoded.accountId || !decoded.tunnelId) {
        res.status(422).json({ error: 'Invalid Cloudflare Tunnel Token format.' });
        return;
      }
      cf.encrypted_tunnel_token = encryptSecret(tunnelToken, secret);
      cf.account_id = decoded.accountId;
      cf.tunnel_id = decoded.tunnelId;
      if (!cf.tunnel_cname || isCloudflareTunnelCnameTarget(cf.tunnel_cname)) {
        cf.tunnel_cname = `${decoded.tunnelId}.cfargotunnel.com`;
      }
    }

    db.cf_config = cf;
    writeDb(db);
    res.json({
      message: 'Saved.',
      account_id: cf.account_id || '',
      tunnel_id: cf.tunnel_id || '',
      tunnel_cname: cf.tunnel_cname || '',
      root_domains: cf.root_domains || [],
    });
  });

  app.post('/api/application/extensions/webdomains/root-domains', requireAdmin, async (req, res) => {
    const cleanRoot = validateDomainHostname(String(req.body?.domain || ''));
    if (!cleanRoot) {
      res.status(422).json({ error: 'Domain root tidak valid. Contoh: cmntydev.cv' });
      return;
    }

    const db = readDb();
    const cf = db.cf_config;
    const existing = cf.root_domains || [];
    if (existing.includes(cleanRoot)) {
      res.status(409).json({ error: `Domain root ${cleanRoot} sudah ada.` });
      return;
    }

    if (!cf.encrypted_api_key) {
      res.status(400).json({ error: 'Simpan Cloudflare API Key / Token terlebih dahulu sebelum menambahkan domain root.' });
      return;
    }

    let auth;
    try {
      auth = buildCloudflareAuth(cf);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to decrypt API Key.' });
      return;
    }

    try {
      const zoneId = await findZoneId(cleanRoot, auth);
      if (!zoneId) {
        res.status(422).json({
          error: `Domain "${cleanRoot}" tidak ditemukan di akun Cloudflare kamu. Tambahkan domain tersebut ke Cloudflare terlebih dahulu.`,
        });
        return;
      }
      await ensureZoneSslAndProtocolBestEffort(zoneId, auth);
    } catch (err) {
      res.status(422).json({
        error: err instanceof Error ? err.message : 'Gagal memeriksa domain di Cloudflare.',
      });
      return;
    }

    cf.root_domains = [...existing, cleanRoot];
    db.cf_config = cf;
    writeDb(db);
    res.status(201).json({
      message: `Domain root ${cleanRoot} berhasil ditambahkan.`,
      root_domains: cf.root_domains,
    });
  });

  app.delete('/api/application/extensions/webdomains/root-domains/:domain', requireAdmin, (req, res) => {
    const target = String(req.params.domain || '').trim().toLowerCase();
    const db = readDb();
    const current = db.cf_config.root_domains || [];
    const next = current.filter((d) => d !== target);
    if (next.length === current.length) {
      res.status(404).json({ error: 'Root domain not found.' });
      return;
    }
    db.cf_config.root_domains = next;
    writeDb(db);
    res.json({
      message: `Domain root ${target} dihapus.`,
      root_domains: next,
    });
  });

  app.put('/api/application/extensions/webdomains/root-domains/order', requireAdmin, (req, res) => {
    const db = readDb();
    const current = db.cf_config.root_domains || [];
    const nextOrder = reorderRootDomainsList(current, req.body?.domains);
    if (!nextOrder) {
      res.status(422).json({ error: 'Daftar urutan domain root tidak valid.' });
      return;
    }
    db.cf_config.root_domains = nextOrder;
    writeDb(db);
    res.json({
      message: 'Urutan domain root diperbarui.',
      root_domains: nextOrder,
    });
  });

  app.post('/api/application/extensions/webdomains/diagnose', requireAdmin, async (_req, res) => {
    const db = readDb();
    const cf = db.cf_config;
    if (!cf.encrypted_api_key) {
      res.status(400).json({ error: 'Simpan Cloudflare API Key / Token terlebih dahulu.' });
      return;
    }
    let auth;
    try {
      auth = buildCloudflareAuth(cf);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to decrypt API Key.' });
      return;
    }
    try {
      const items = await diagnoseCloudflareSetup(cf, db.domains, auth);
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Diagnostic check failed.' });
    }
  });

  // --- Admin User Management (Cascade Server & Domain Cleanup) ---
  app.get('/api/admin/users', requireAdmin, (_req, res) => {
    const db = readDb();
    const users = [...db.users]
      .sort((a, b) => {
        if (a.rootAdmin !== b.rootAdmin) return a.rootAdmin ? -1 : 1;
        return b.createdAt.localeCompare(a.createdAt);
      })
      .map((u) => {
        const ownedServers = db.servers.filter((s) => s.ownerId === u.id);
        const ownedUuids = new Set(ownedServers.map((s) => s.uuid));
        const domainCount = db.domains.filter((d) => ownedUuids.has(d.server_uuid)).length;
        return {
          id: u.id,
          email: u.email,
          rootAdmin: Boolean(u.rootAdmin),
          registeredIp: u.registeredIp || null,
          createdAt: u.createdAt,
          serverCount: ownedServers.length,
          domainCount,
        };
      });
    res.json({ users });
  });

  app.delete('/api/admin/users/:id', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const targetUserId = String(req.params.id || '').trim();
    if (!targetUserId) {
      res.status(400).json({ error: 'User ID is required.' });
      return;
    }

    const db = readDb();
    const plan = planUserCascadeDeletion(db, targetUserId);
    if (!plan) {
      res.status(404).json({ error: 'User tidak ditemukan.' });
      return;
    }
    if (plan.targetUser.id === req.user?.id) {
      res.status(400).json({ error: 'Tidak dapat menghapus akun yang sedang digunakan untuk login.' });
      return;
    }
    if (plan.targetUser.rootAdmin) {
      res.status(403).json({ error: 'Akun Root Admin tidak dapat dihapus.' });
      return;
    }

    await Promise.allSettled(plan.ownedServers.map((srv) => stopServerRuntime(srv.uuid)));

    let auth = null;
    try {
      auth = buildCloudflareAuth(db.cf_config);
    } catch {
      auth = null;
    }

    for (const dom of plan.attachedDomains) {
      if (auth) {
        const zoneId =
          dom.zone_id ||
          (dom.root_domain ? await findZoneId(dom.root_domain, auth).catch(() => '') : '');
        await deleteCloudflareRecord(
          zoneId,
          dom.cf_record_id,
          auth,
          dom.domain,
          db.cf_config.tunnel_cname
        ).catch((err) => {
          console.warn(`[admin-users] deleteCloudflareRecord warning for ${dom.domain}:`, err);
        });
      }
      await syncTunnelIngressRemove(dom.domain, plan.remainingDomains, db.cf_config, auth).catch((err) => {
        console.warn(`[admin-users] syncTunnelIngressRemove warning for ${dom.domain}:`, err);
      });
    }

    const latestDb = readDb();
    const applied = applyUserCascadeDeletion(latestDb, targetUserId);
    if (!applied.deletedUser) {
      res.status(404).json({ error: 'User tidak ditemukan.' });
      return;
    }
    writeDb(applied.nextDb);

    const deletedServerUuids = new Set([
      ...plan.ownedServers.map((s) => s.uuid),
      ...applied.deletedServers.map((s) => s.uuid),
    ]);
    for (const uuid of deletedServerUuids) {
      deleteServerWorkspace(uuid);
    }

    res.json({
      message: `User ${applied.deletedUser.email} dihapus beserta ${applied.deletedServers.length} server dan ${applied.deletedDomains.length} domain.`,
      deletedUserId: applied.deletedUser.id,
      deletedServersCount: applied.deletedServers.length,
      deletedDomainsCount: applied.deletedDomains.length,
    });
  });

  // --- SEO Routes (/robots.txt & /sitemap.xml) ---
  const resolveBaseUrl = (req: Request): string => {
    const configured = (process.env.APP_URL || '').trim();
    if (configured && configured !== 'MY_APP_URL') {
      return configured.replace(/\/+$/, '');
    }
    const host = req.get('host') || `localhost:${PORT}`;
    return `${req.protocol}://${host}`;
  };

  app.get('/robots.txt', (req, res) => {
    const baseUrl = resolveBaseUrl(req);
    res
      .type('text/plain; charset=utf-8')
      .send(`User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${baseUrl}/sitemap.xml\n`);
  });

  app.get('/sitemap.xml', (req, res) => {
    const baseUrl = resolveBaseUrl(req);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url>\n    <loc>${baseUrl}/</loc>\n    <changefreq>weekly</changefreq>\n    <priority>1.0</priority>\n  </url>\n</urlset>\n`;
    res.type('application/xml; charset=utf-8').send(xml);
  });

  // Explicit 404 JSON for unknown /api/* routes so they never fall through to SPA HTML
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // --- Vite / Static Frontend Serving ---
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (err instanceof multer.MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      const msg =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'File terlalu besar (maksimal 50MB per file).'
          : err.code === 'LIMIT_FILE_COUNT'
          ? 'Terlalu banyak file sekaligus (maksimal 50 file).'
          : err.message;
      res.status(status).json({ error: msg });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Format JSON tidak valid.' });
      return;
    }
    console.error('Unhandled Express error:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Internal server error.',
    });
  });

  await bootPersistedServers();

  const server = http.createServer(app);
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 65_000;
  server.maxHeadersCount = 100;
  server.maxRequestsPerSocket = 1000;
  server.maxConnections = 1500;
  server.on('clientError', (_err, socket) => {
    if (socket.writable && !socket.destroyed) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } else if (!socket.destroyed) {
      socket.destroy();
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`cmnty running on http://0.0.0.0:${PORT}`);
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

const TRANSIENT_SOCKET_ERROR_CODES = new Set([
  'EPIPE',
  'ECONNRESET',
  'ECONNABORTED',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  if (err && typeof err.code === 'string' && TRANSIENT_SOCKET_ERROR_CODES.has(err.code)) {
    console.warn(`[runtime] Ignored transient socket error (${err.code}): ${err.message}`);
    return;
  }
  console.error('Uncaught fatal exception:', err);
  process.exit(1);
});

startApplication().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
