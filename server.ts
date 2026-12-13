import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import {
  encryptSecret,
  hashPassword,
  isTextEditableFile,
  parseAllocation,
  resolveConfinedPath,
  validateDomainHostname,
  verifyPassword,
} from './server/core.ts';
import {
  bootPersistedServers,
  deleteServerWorkspace,
  getRuntimeSnapshot,
  getServerDir,
  provisionServerWorkspace,
  restartServerRuntime,
  startServerRuntime,
  stopServerRuntime,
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
  findZoneId,
  syncTunnelIngressAdd,
  syncTunnelIngressRemove,
} from './server/tunnel.ts';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const SESSION_SECRET = getSessionSecret();

interface SessionPayload {
  uid: string;
  email: string;
  rootAdmin: boolean;
  exp: number;
}

interface AuthenticatedRequest extends Request {
  user?: PanelUser;
}

function signSessionToken(user: PanelUser): string {
  const payload: SessionPayload = {
    uid: user.id,
    email: user.email,
    rootAdmin: user.rootAdmin,
    exp: Date.now() + 1000 * 60 * 60 * 24 * 7,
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

function extractBearerUser(req: Request): PanelUser | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  const payload = verifySessionToken(token);
  if (!payload) return null;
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

function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const user = extractBearerUser(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  req.user = user;
  next();
}

function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const user = extractBearerUser(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (!user.rootAdmin) {
    res.status(403).json({ error: 'Administrator privileges required.' });
    return;
  }
  req.user = user;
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

function proxyToLocalPort(req: Request, res: Response, targetPort: number, rewritePath: string): void {
  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  delete headers['content-length'];
  headers['x-forwarded-host'] = req.headers.host;
  headers['x-forwarded-proto'] = req.protocol;

  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: targetPort,
      path: rewritePath,
      method: req.method,
      headers,
    },
    (proxyRes) => {
      res.status(proxyRes.statusCode || 502);
      for (const [key, val] of Object.entries(proxyRes.headers)) {
        if (val !== undefined && key.toLowerCase() !== 'transfer-encoding') {
          res.setHeader(key, val);
        }
      }
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('error', () => {
    if (!res.headersSent) {
      res.status(502).send('502 Bad Gateway: Hosted server is offline or unreachable.');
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
  app.set('trust proxy', true);

  // Virtual host routing for custom domains hitting Express directly
  app.use((req, res, next) => {
    const rawHost = (req.headers.host || '').split(':')[0].toLowerCase().trim();
    if (rawHost && rawHost !== 'localhost' && rawHost !== '127.0.0.1') {
      const db = readDb();
      const matched = db.domains.find((d) => d.domain === rawHost && d.status === 'active');
      if (matched) {
        const parsed = parseAllocation(matched.allocation);
        if (parsed) {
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
  app.get('/api/auth/status', (req, res) => {
    const db = readDb();
    const current = extractBearerUser(req);
    res.json({
      initialized: db.users.length > 0,
      envPasscodeConfigured: Boolean(process.env.ADMIN_PASSCODE),
      user: current
        ? { id: current.id, email: current.email, rootAdmin: current.rootAdmin }
        : null,
    });
  });

  app.post('/api/auth/setup', (req, res) => {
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
    const user: PanelUser = {
      id: crypto.randomUUID(),
      email,
      passwordHash: hashPassword(password),
      rootAdmin: true,
      createdAt: new Date().toISOString(),
    };
    db.users.push(user);
    writeDb(db);
    const token = signSessionToken(user);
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
    res.json({
      token,
      user: { id: found.id, email: found.email, rootAdmin: found.rootAdmin },
    });
  });

  app.post('/api/auth/register', (req, res) => {
    const db = readDb();
    if (db.users.length === 0) {
      res.status(400).json({ error: 'Claim panel administrator first.' });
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
      createdAt: new Date().toISOString(),
    };
    db.users.push(user);
    writeDb(db);
    const token = signSessionToken(user);
    res.status(201).json({
      token,
      user: { id: user.id, email: user.email, rootAdmin: user.rootAdmin },
    });
  });

  // --- VPS Server Management ---
  app.get('/api/servers', requireAuth, (req: AuthenticatedRequest, res) => {
    const db = readDb();
    const visible = req.user!.rootAdmin
      ? db.servers
      : db.servers.filter((s) => s.ownerId === req.user!.id);

    const enriched = visible.map((s) => {
      const runtime = getRuntimeSnapshot(s.uuid);
      const domainCount = db.domains.filter((d) => d.server_uuid === s.uuid).length;
      return {
        ...s,
        isRunning: runtime.isRunning,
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
    const entryFile = String(req.body?.entryFile || (runtime === 'node' ? 'server.js' : 'index.html')).trim();

    if (!name || name.length > 60) {
      res.status(422).json({ error: 'Server name is required (1-60 characters).' });
      return;
    }

    const db = readDb();
    try {
      const port = await allocateNextFreePort(db);
      const uuid = crypto.randomUUID().slice(0, 8);
      const newServer: VpsServerRecord = {
        uuid,
        name,
        ownerId: req.user!.id,
        runtime,
        entryFile,
        allocations: [{ id: Date.now(), ip: '127.0.0.1', port, isDefault: true }],
        status: 'running',
        createdAt: new Date().toISOString(),
      };

      provisionServerWorkspace(uuid, name, runtime);
      await startServerRuntime(newServer);

      db.servers.push(newServer);
      writeDb(db);
      res.status(201).json({ server: { ...newServer, isRunning: true } });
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
    res.json({
      server: {
        ...server,
        ...runtime,
        domainCount,
      },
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
        await startServerRuntime(target);
        target.status = 'running';
      } else if (action === 'stop') {
        await stopServerRuntime(target.uuid);
        target.status = 'stopped';
      } else if (action === 'restart') {
        await restartServerRuntime(target);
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
        await deleteCloudflareRecord(dom.zone_id, dom.cf_record_id, auth).catch(() => {});
      }
      await syncTunnelIngressRemove(dom.domain, remainingDomains, db.cf_config, auth).catch(() => {});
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
    if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
      res.status(404).json({ error: 'File not found.' });
      return;
    }
    const stat = fs.statSync(targetFile);
    if (stat.size > 2 * 1024 * 1024) {
      res.status(413).json({ error: 'File is too large for inline editor (max 2MB).' });
      return;
    }
    const content = fs.readFileSync(targetFile, 'utf8');
    res.json({ path: relPath, content });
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
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, content, 'utf8');
    res.json({ message: 'File saved.' });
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
    fs.mkdirSync(targetDir, { recursive: true });
    res.status(201).json({ message: 'Folder created.' });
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

    res.status(201).json({ uploaded: uploadedNames });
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
    fs.mkdirSync(path.dirname(toAbs), { recursive: true });
    fs.renameSync(fromAbs, toAbs);
    res.json({ message: 'Renamed.' });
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
    if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
      res.status(404).json({ error: 'File not found.' });
      return;
    }
    res.download(targetFile, path.basename(targetFile));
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
    fs.rmSync(targetPath, { recursive: true, force: true });
    res.json({ message: 'Deleted.' });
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
      const copiedPath = copyServerEntry(getServerDir(authRes.server.uuid), relPath);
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
      const moved = moveServerEntries(getServerDir(authRes.server.uuid), files, destination);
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
      const archive = await archiveServerEntries(getServerDir(authRes.server.uuid), root, files, format);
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
      const result = await unarchiveServerEntry(getServerDir(authRes.server.uuid), file);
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
      const deleted = deleteServerEntries(getServerDir(authRes.server.uuid), files);
      res.json({ deleted });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode || 400;
      res.status(status).json({ error: err instanceof Error ? err.message : 'Bulk delete failed.' });
    }
  });

  // --- Blueprint Extension Routes: Custom Domains (Client API) ---
  app.get('/api/client/extensions/webdomains/servers/:uuid', requireAuth, (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const db = readDb();
    const domains = db.domains.filter((d) => d.server_uuid === authRes.server.uuid);
    res.json({ domains });
  });

  app.post('/api/client/extensions/webdomains/servers/:uuid', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authRes = getAuthorizedServer(req, String(req.params.uuid));
    if ('error' in authRes) {
      res.status(authRes.errorStatus).json({ error: authRes.error });
      return;
    }
    const { server } = authRes;
    const domain = validateDomainHostname(String(req.body?.domain || ''));
    const allocationRaw = String(req.body?.allocation || '').trim();
    const parsedAlloc = parseAllocation(allocationRaw);

    if (!domain) {
      res.status(422).json({ error: 'Invalid domain name. Enter a valid hostname like app.domainkamu.com.' });
      return;
    }
    if (!parsedAlloc) {
      res.status(422).json({ error: 'Invalid allocation format.' });
      return;
    }

    const ownedAlloc = server.allocations.some((a) => `${a.ip}:${a.port}` === `${parsedAlloc.ip}:${parsedAlloc.port}`);
    if (!ownedAlloc) {
      res.status(422).json({ error: 'Selected allocation does not belong to this server.' });
      return;
    }

    const db = readDb();
    if (db.domains.some((d) => d.domain === domain)) {
      res.status(409).json({ error: 'Domain is already attached to a server.' });
      return;
    }

    const cf = db.cf_config;
    if (!cf.encrypted_api_key || !cf.tunnel_cname) {
      res.status(400).json({ error: 'Admin has not configured Cloudflare or Tunnel CNAME.' });
      return;
    }

    let auth;
    try {
      auth = buildCloudflareAuth(cf);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to decrypt API Key.' });
      return;
    }

    let zoneId = '';
    try {
      zoneId = await findZoneId(domain, auth);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Cloudflare zone lookup failed.';
      console.error(`[webdomains] findZoneId error for ${domain}:`, msg);
      res.status(502).json({ error: msg });
      return;
    }

    if (!zoneId) {
      res.status(400).json({ error: 'Domain not found in your Cloudflare account.' });
      return;
    }

    let cfRecordId = '';
    try {
      cfRecordId = await createCloudflareCname(zoneId, domain, cf.tunnel_cname, auth);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Cloudflare DNS record creation failed.';
      console.error(`[webdomains] createCloudflareCname error for ${domain}:`, msg);
      res.status(502).json({ error: msg });
      return;
    }

    const newRecord: DomainRecord = {
      id: Date.now() + Math.floor(Math.random() * 900 + 100),
      server_uuid: server.uuid,
      domain,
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
      await deleteCloudflareRecord(zoneId, cfRecordId, auth).catch(() => {});
      res.status(500).json({ error: msg });
      return;
    }

    db.domains.push(newRecord);
    writeDb(db);
    res.status(201).json({ message: 'Domain created successfully.', domain: newRecord });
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
      await deleteCloudflareRecord(target.zone_id, target.cf_record_id, auth).catch(() => {});
    }
    await syncTunnelIngressRemove(target.domain, remaining, db.cf_config, auth).catch(() => {});

    db.domains = remaining;
    writeDb(db);
    res.json({ message: 'Deleted.' });
  });

  // --- Blueprint Extension Routes: Admin Config (Application API) ---
  app.get('/api/application/extensions/webdomains/config', requireAdmin, (_req, res) => {
    const db = readDb();
    const cf = db.cf_config;
    res.json({
      cf_email: cf.email || '',
      tunnel_cname: cf.tunnel_cname || '',
      has_api_key: Boolean(cf.encrypted_api_key),
      has_tunnel_token: Boolean(cf.encrypted_tunnel_token),
      account_id: cf.account_id || '',
      tunnel_id: cf.tunnel_id || '',
    });
  });

  app.post('/api/application/extensions/webdomains/config', requireAdmin, (req, res) => {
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
      cf.tunnel_cname = tunnelCname;
      const cnameMatch = tunnelCname
        .toLowerCase()
        .match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.cfargotunnel\.com$/);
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
      if (!cf.tunnel_cname) {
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
    console.error('Unhandled Express error:', err);
    if (!res.headersSent) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Internal server error.',
      });
    }
  });

  await bootPersistedServers();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`cmnty running on http://0.0.0.0:${PORT}`);
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

startApplication().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
