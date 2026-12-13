import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { getMimeType, resolveConfinedPath } from './core.ts';
import {
  PerServerDdosGuard,
  hasMalformedHttpHeaders,
  renderDdosBlockedHtml,
} from './ddos.ts';
import { extractClientContext } from './security.ts';
import {
  isValidEnvKey,
  isValidGitBranch,
  normalizeServerStartup,
  parseSafeBuildInvocation,
  parseSafeStartupInvocation,
  resolveStartupCommand,
  validateGitAddress,
} from './startup.ts';
import { readDb, SERVERS_ROOT, writeDb, type VpsServerRecord } from './store.ts';

export type RuntimePhase =
  | 'stopped'
  | 'installing'
  | 'building'
  | 'starting'
  | 'running'
  | 'crashed';

interface RunningInstance {
  uuid: string;
  port: number;
  runtime: 'static' | 'node';
  httpServer?: http.Server;
  child?: ChildProcess;
  hookChild?: ChildProcess;
  aborted?: boolean;
  startedAt: number;
}

export type ServerStreamEvent =
  | { type: 'log'; line: string }
  | { type: 'status'; isRunning: boolean; phase: RuntimePhase }
  | { type: 'clear' };

const MAX_LOG_LINES = 500;
const instances = new Map<string, RunningInstance>();
const serverLogs = new Map<string, string[]>();
const serverPhases = new Map<string, RuntimePhase>();
const streamSubscribers = new Map<string, Set<(event: ServerStreamEvent) => void>>();
const activeBootPromises = new Map<string, Promise<void>>();

export const perServerDdosGuard = new PerServerDdosGuard();
const hostedPruneTimer = setInterval(() => {
  perServerDdosGuard.pruneExpired();
}, 60_000);
hostedPruneTimer.unref();

const httpLogWindowByServer = new Map<string, { second: number; count: number; suppressed: number }>();
const dirStatsCache = new Map<string, { fileCount: number; totalBytes: number; expiresAt: number }>();

export function invalidateDirectoryStats(dirPath: string): void {
  dirStatsCache.delete(path.resolve(dirPath));
}

function appendStaticHttpAccessLog(uuid: string, line: string): void {
  const nowSec = Math.floor(Date.now() / 1000);
  let state = httpLogWindowByServer.get(uuid);
  if (!state || state.second !== nowSec) {
    if (state && state.suppressed > 0) {
      appendLog(uuid, `[http] (+${state.suppressed} high-traffic requests suppressed to protect runtime)`);
    }
    state = { second: nowSec, count: 0, suppressed: 0 };
    httpLogWindowByServer.set(uuid, state);
  }
  if (state.count < 8) {
    state.count += 1;
    appendLog(uuid, line);
  } else {
    state.suppressed += 1;
  }
}

function safeStatFile(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function streamFileSafely(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  statusCode: number,
  headers: Record<string, string>
): void {
  const stat = safeStatFile(filePath);
  if (!stat || !stat.isFile()) {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
    }
    return;
  }

  res.writeHead(statusCode, {
    ...headers,
    'Content-Length': String(stat.size),
    'X-Content-Type-Options': 'nosniff',
  });

  if ((req.method || 'GET').toUpperCase() === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath);
  const cleanup = () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  };

  res.once('close', cleanup);
  res.once('error', cleanup);
  stream.once('error', () => {
    cleanup();
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Read Error');
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });

  stream.pipe(res);
}

function notifySubscribers(uuid: string, event: ServerStreamEvent): void {
  const subs = streamSubscribers.get(uuid);
  if (!subs || subs.size === 0) return;
  for (const listener of subs) {
    try {
      listener(event);
    } catch {
      // ignore subscriber failure
    }
  }
}

export function appendLog(uuid: string, line: string): void {
  const ts = new Date().toISOString().slice(11, 19);
  const formatted = `[${ts}] ${line}`;
  let buffer = serverLogs.get(uuid);
  if (!buffer) {
    buffer = [];
    serverLogs.set(uuid, buffer);
  }
  buffer.push(formatted);
  if (buffer.length > MAX_LOG_LINES) {
    buffer.splice(0, buffer.length - MAX_LOG_LINES);
  }
  notifySubscribers(uuid, { type: 'log', line: formatted });
}

function setPhase(uuid: string, phase: RuntimePhase): void {
  serverPhases.set(uuid, phase);
  notifySubscribers(uuid, {
    type: 'status',
    isRunning: instances.has(uuid),
    phase,
  });
}

export function clearServerLogs(uuid: string): void {
  serverLogs.set(uuid, []);
  notifySubscribers(uuid, { type: 'clear' });
}

export function subscribeServerEvents(
  uuid: string,
  listener: (event: ServerStreamEvent) => void
): () => void {
  let subs = streamSubscribers.get(uuid);
  if (!subs) {
    subs = new Set();
    streamSubscribers.set(uuid, subs);
  }
  subs.add(listener);
  return () => {
    const current = streamSubscribers.get(uuid);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      streamSubscribers.delete(uuid);
    }
  };
}

export function getServerDir(uuid: string): string {
  return resolveConfinedPath(SERVERS_ROOT, uuid);
}

function killChildGracefully(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.killed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish();
    }, 1500);
    child.once('exit', () => {
      clearTimeout(timer);
      finish();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

function runHookCommand(
  instance: RunningInstance,
  tag: 'setup' | 'install' | 'build',
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (instance.aborted) {
      reject(new Error('Startup aborted.'));
      return;
    }

    appendLog(instance.uuid, `[${tag}] Running: ${command} ${args.join(' ')}`);
    const proc = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    instance.hookChild = proc;

    let stdoutRemainder = '';
    let stderrRemainder = '';

    const flushLines = (chunk: string, isStderr: boolean) => {
      const combined = (isStderr ? stderrRemainder : stdoutRemainder) + chunk;
      const lines = combined.split(/\r?\n/);
      const tail = lines.pop() ?? '';
      if (isStderr) {
        stderrRemainder = tail;
      } else {
        stdoutRemainder = tail;
      }
      for (const line of lines) {
        if (line.trim()) {
          appendLog(instance.uuid, `[${tag}] ${line}`);
        }
      }
    };

    proc.stdout?.on('data', (chunk: Buffer) => {
      flushLines(chunk.toString('utf8'), false);
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      flushLines(chunk.toString('utf8'), true);
    });

    proc.on('error', (err) => {
      instance.hookChild = undefined;
      reject(err);
    });

    proc.on('exit', (code) => {
      instance.hookChild = undefined;
      if (stdoutRemainder.trim()) appendLog(instance.uuid, `[${tag}] ${stdoutRemainder}`);
      if (stderrRemainder.trim()) appendLog(instance.uuid, `[${tag}] ${stderrRemainder}`);
      if (instance.aborted) {
        reject(new Error('Process stopped during deployment.'));
      } else if (code === 0) {
        appendLog(instance.uuid, `[${tag}] Completed successfully.`);
        resolve();
      } else {
        reject(new Error(`${command} ${args[0] || ''} exited with code ${code ?? 'unknown'}.`));
      }
    });
  });
}

function replaceWorkspaceWithClone(stagingDir: string, serverDir: string): void {
  const existingEntries = fs.readdirSync(serverDir);
  const clonedEntries = new Set(fs.readdirSync(stagingDir));

  for (const entry of existingEntries) {
    // Keep user-created .env* files unless the cloned repository provides its own
    if (entry.startsWith('.env') && !clonedEntries.has(entry)) {
      continue;
    }
    fs.rmSync(path.join(serverDir, entry), { recursive: true, force: true });
  }

  for (const entry of fs.readdirSync(stagingDir)) {
    const src = path.join(stagingDir, entry);
    const dst = path.join(serverDir, entry);
    fs.cpSync(src, dst, { recursive: true, force: true });
  }
}

async function syncGitRepository(
  instance: RunningInstance,
  serverDir: string,
  variables: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv
): Promise<void> {
  const userUpload = variables.USER_UPLOAD === '1';
  const autoUpdate = variables.AUTO_UPDATE === '1';
  const rawGitUrl = (variables.GIT_ADDRESS || '').trim();
  const rawBranch = (variables.BRANCH || '').trim();
  const gitDir = path.join(serverDir, '.git');
  const hasGitDir = fs.existsSync(gitDir);

  if (userUpload) {
    if (autoUpdate || rawGitUrl) {
      appendLog(instance.uuid, '[setup] USER_UPLOAD=1 active — skipping Git sync.');
    }
    return;
  }

  const validGitUrl = rawGitUrl ? validateGitAddress(rawGitUrl) : '';
  if (rawGitUrl && validGitUrl === null) {
    throw new Error('GIT_ADDRESS must be a valid public HTTPS repository URL.');
  }

  if (rawBranch && !isValidGitBranch(rawBranch)) {
    throw new Error('BRANCH contains invalid characters.');
  }

  const gitEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: '0',
  };

  if (hasGitDir) {
    if (!autoUpdate) return;
    setPhase(instance.uuid, 'installing');

    if (validGitUrl) {
      let currentOrigin = '';
      try {
        currentOrigin = execFileSync('git', ['remote', 'get-url', 'origin'], {
          cwd: serverDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {
        currentOrigin = '';
      }
      if (!currentOrigin) {
        await runHookCommand(instance, 'setup', 'git', ['remote', 'add', 'origin', validGitUrl], serverDir, gitEnv);
      } else if (currentOrigin !== validGitUrl) {
        await runHookCommand(instance, 'setup', 'git', ['remote', 'set-url', 'origin', validGitUrl], serverDir, gitEnv);
      }
    }

    if (rawBranch) {
      await runHookCommand(instance, 'setup', 'git', ['fetch', '--prune', 'origin', rawBranch], serverDir, gitEnv);
      await runHookCommand(
        instance,
        'setup',
        'git',
        ['checkout', '-B', rawBranch, `origin/${rawBranch}`],
        serverDir,
        gitEnv
      );
      await runHookCommand(instance, 'setup', 'git', ['pull', '--ff-only', 'origin', rawBranch], serverDir, gitEnv);
    } else {
      await runHookCommand(instance, 'setup', 'git', ['pull', '--ff-only'], serverDir, gitEnv);
    }
    return;
  }

  if (!validGitUrl) {
    return;
  }

  setPhase(instance.uuid, 'installing');
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmnty-git-'));
  try {
    const cloneArgs = ['clone', '--depth', '1'];
    if (rawBranch) {
      cloneArgs.push('-b', rawBranch);
    }
    cloneArgs.push(validGitUrl, stagingDir);
    await runHookCommand(instance, 'setup', 'git', cloneArgs, serverDir, gitEnv);
    replaceWorkspaceWithClone(stagingDir, serverDir);
    appendLog(instance.uuid, '[setup] Repository files synced to workspace.');
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

export function provisionServerWorkspace(
  uuid: string,
  name: string,
  runtime: 'static' | 'node',
  entryFile?: string
): void {
  const dir = getServerDir(uuid);
  fs.mkdirSync(dir, { recursive: true });
  const existing = fs.readdirSync(dir);
  if (existing.length > 0) return;

  if (runtime === 'static') {
    const safeTitle = name.replace(/[<>&"']/g, '');
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #171717; color: #e5e5e5; display: grid; place-items: center; min-height: 100vh; }
    main { max-width: 560px; padding: 32px; background: #262626; border: 1px solid #404040; border-radius: 8px; }
    h1 { margin: 0 0 8px; font-size: 22px; color: #ffffff; }
    p { margin: 0 0 16px; color: #a3a3a3; line-height: 1.5; font-size: 14px; }
    code { background: #171717; padding: 2px 6px; border-radius: 4px; color: #93c5fd; font-size: 13px; }
  </style>
</head>
<body>
  <main>
    <h1>${safeTitle}</h1>
    <p>Server provisioned and serving live files from <code>/index.html</code>.</p>
    <p>Upload or edit files in the File Explorer to update this site immediately.</p>
  </main>
</body>
</html>
`;
    const targetFile = entryFile && !entryFile.includes('/') ? entryFile : 'index.html';
    fs.writeFileSync(path.join(dir, targetFile), html, 'utf8');
  } else {
    const safeTitle = name.replace(/['"\\`]/g, '');
    const mainFile = (entryFile || 'index.js').trim() || 'index.js';
    const pkg = {
      name: safeTitle.toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'web-app',
      version: '1.0.0',
      main: mainFile,
      type: 'module',
      scripts: { start: `node ${mainFile}` },
    };
    const appCode = `import http from 'node:http';

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(\`<!doctype html>
<html>
<head><meta charset="utf-8"><title>${safeTitle}</title></head>
<body style="font-family:system-ui;background:#171717;color:#e5e5e5;padding:40px;">
  <h1>${safeTitle} (Node.js)</h1>
  <p>Listening on port \${port} &middot; Request: \${req.method} \${req.url}</p>
</body>
</html>\`);
});

server.listen(port, host, () => {
  console.log(\`Node app listening on http://\${host}:\${port}\`);
});
`;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8');
    const mainAbs = resolveConfinedPath(dir, mainFile);
    fs.mkdirSync(path.dirname(mainAbs), { recursive: true });
    fs.writeFileSync(mainAbs, appCode, 'utf8');
  }
}

export async function startServerRuntime(
  server: VpsServerRecord,
  options: { backgroundHooks?: boolean } = {}
): Promise<void> {
  if (instances.has(server.uuid)) {
    return;
  }
  const primaryAlloc = server.allocations[0];
  if (!primaryAlloc) {
    throw new Error('Server has no port allocation.');
  }

  const serverDir = getServerDir(server.uuid);
  fs.mkdirSync(serverDir, { recursive: true });

  const startup = normalizeServerStartup(server);
  const resolvedCommand = resolveStartupCommand(
    startup.startupCommand,
    startup.variables,
    primaryAlloc.port
  );
  const invocation = parseSafeStartupInvocation(resolvedCommand, server.runtime, serverDir);
  const buildInvocation =
    server.runtime === 'node' && startup.variables.BUILD_COMMAND
      ? parseSafeBuildInvocation(startup.variables.BUILD_COMMAND, serverDir)
      : null;

  const instance: RunningInstance = {
    uuid: server.uuid,
    port: primaryAlloc.port,
    runtime: server.runtime,
    startedAt: Date.now(),
  };
  instances.set(server.uuid, instance);

  const safeCustomEnv: Record<string, string> = {};
  if (startup.customEnv) {
    for (const [k, v] of Object.entries(startup.customEnv)) {
      if (isValidEnvKey(k) && typeof v === 'string') {
        safeCustomEnv[k] = v;
      }
    }
  }

  const childEnv: NodeJS.ProcessEnv = {
    NODE_OPTIONS: '--max-old-space-size=256',
    ...safeCustomEnv,
    PORT: String(primaryAlloc.port),
    HOST: primaryAlloc.ip,
    HOSTNAME: primaryAlloc.ip,
    SERVER_PORT: String(primaryAlloc.port),
    SERVER_IP: primaryAlloc.ip,
    NODE_ENV: startup.variables.NODE_ENV === 'development' ? 'development' : 'production',
    MAIN_FILE: startup.variables.MAIN_FILE || server.entryFile || 'index.js',
    PATH: process.env.PATH || '',
  };

  const hasGitDir = fs.existsSync(path.join(serverDir, '.git'));
  const hasPendingGitSync =
    startup.variables.USER_UPLOAD !== '1' &&
    ((!hasGitDir && Boolean((startup.variables.GIT_ADDRESS || '').trim())) ||
      (hasGitDir && startup.variables.AUTO_UPDATE === '1'));

  if (server.runtime === 'static') {
    const mainHtml = invocation.resolvedEntryFile || startup.variables.MAIN_FILE || 'index.html';
    const isSpa = startup.dockerImage.endsWith(':spa');
    const fallbackFile = (startup.variables.FALLBACK_FILE || (isSpa ? mainHtml : '404.html')).trim();
    const cacheControl = (startup.variables.CACHE_CONTROL || 'no-cache').trim() || 'no-cache';

    const startStaticPipeline = async () => {
      try {
        await syncGitRepository(instance, serverDir, startup.variables, childEnv);
        if (instance.aborted) {
          throw new Error('Startup aborted.');
        }

        setPhase(server.uuid, 'starting');
        appendLog(server.uuid, `[start] Launching static web server (${resolvedCommand})`);

        const httpServer = http.createServer((req, res) => {
          const malformed = hasMalformedHttpHeaders(req.headers);
          if (malformed) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
            res.end('Bad Request');
            return;
          }

          const clientCtx = extractClientContext(req);
          const clientIp = clientCtx.ip || 'unknown';
          const rateCheck = perServerDdosGuard.evaluateServerRequest(
            server.uuid,
            clientIp,
            {
              userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '',
              accept: typeof req.headers.accept === 'string' ? req.headers.accept : '',
              allowAutoBan: !clientCtx.isLocalInternal,
            }
          );
          if (!rateCheck.allowed) {
            res.writeHead(rateCheck.statusCode, {
              'Content-Type': 'text/html; charset=utf-8',
              'Retry-After': String(rateCheck.retryAfterSeconds),
              'Cache-Control': 'no-store',
              Connection: 'close',
            });
            res.end(
              renderDdosBlockedHtml(
                rateCheck.statusCode === 503 ? 503 : 429,
                rateCheck.retryAfterSeconds,
                rateCheck.reason || 'server_rate_limit'
              )
            );
            return;
          }

          const inFlight = perServerDdosGuard.tryAcquireServerInFlight(server.uuid, clientIp);
          if (!inFlight.allowed) {
            res.writeHead(503, {
              'Content-Type': 'text/html; charset=utf-8',
              'Retry-After': '3',
              'Cache-Control': 'no-store',
              Connection: 'close',
            });
            res.end(renderDdosBlockedHtml(503, 3, inFlight.reason || 'server_concurrency'));
            return;
          }
          res.once('close', inFlight.release);
          res.once('finish', inFlight.release);

          const rawUrl = req.url || '/';
          if (rawUrl.length > 4096) {
            res.writeHead(414, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('URI Too Long');
            return;
          }

          const urlPath = rawUrl.split('?')[0];
          let decoded = '/';
          try {
            decoded = decodeURIComponent(urlPath);
          } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Bad Request');
            return;
          }

          let targetPath: string;
          try {
            const rel = decoded === '/' ? mainHtml : decoded.replace(/^\/+/, '');
            targetPath = resolveConfinedPath(serverDir, rel);
          } catch {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Forbidden');
            return;
          }

          let targetStat = safeStatFile(targetPath);
          if (targetStat?.isDirectory()) {
            targetPath = path.join(targetPath, mainHtml);
            targetStat = safeStatFile(targetPath);
          }

          if (!targetStat || !targetStat.isFile()) {
            let fallbackPath: string | null = null;
            try {
              fallbackPath = fallbackFile ? resolveConfinedPath(serverDir, fallbackFile) : null;
            } catch {
              fallbackPath = null;
            }
            const fallbackStat = fallbackPath ? safeStatFile(fallbackPath) : null;

            if (isSpa && fallbackPath && fallbackStat?.isFile()) {
              streamFileSafely(req, res, fallbackPath, 200, {
                'Content-Type': getMimeType(fallbackPath),
                'Cache-Control': cacheControl,
              });
              appendStaticHttpAccessLog(server.uuid, `[http] ${req.method || 'GET'} ${decoded} -> 200 (SPA fallback)`);
              return;
            }

            if (fallbackPath && fallbackStat?.isFile()) {
              streamFileSafely(req, res, fallbackPath, 404, {
                'Content-Type': getMimeType(fallbackPath),
              });
            } else {
              res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('404 Not Found');
            }
            appendStaticHttpAccessLog(server.uuid, `[http] ${req.method || 'GET'} ${decoded} -> 404`);
            return;
          }

          const mime = getMimeType(targetPath);
          streamFileSafely(req, res, targetPath, 200, {
            'Content-Type': mime,
            'Cache-Control': cacheControl,
          });
          appendStaticHttpAccessLog(server.uuid, `[http] ${req.method || 'GET'} ${decoded} -> 200`);
        });

        httpServer.requestTimeout = 30_000;
        httpServer.headersTimeout = 10_000;
        httpServer.keepAliveTimeout = 65_000;
        httpServer.maxHeadersCount = 100;
        httpServer.maxRequestsPerSocket = 1000;
        httpServer.maxConnections = 500;
        httpServer.on('clientError', (_err, socket) => {
          if (socket.writable && !socket.destroyed) {
            socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          } else if (!socket.destroyed) {
            socket.destroy();
          }
        });

        await new Promise<void>((resolve, reject) => {
          httpServer.once('error', (err) => {
            appendLog(server.uuid, `[error] Bind error on ${primaryAlloc.ip}:${primaryAlloc.port}: ${err.message}`);
            instances.delete(server.uuid);
            setPhase(server.uuid, 'crashed');
            reject(err);
          });
          httpServer.listen(primaryAlloc.port, primaryAlloc.ip, () => {
            instance.httpServer = httpServer;
            appendLog(server.uuid, `[ready] Static web server live on http://${primaryAlloc.ip}:${primaryAlloc.port}`);
            setPhase(server.uuid, 'running');
            resolve();
          });
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Static startup failed.';
        appendLog(server.uuid, `[error] ${msg}`);
        instances.delete(server.uuid);
        setPhase(server.uuid, instance.aborted ? 'stopped' : 'crashed');
        const db = readDb();
        const target = db.servers.find((s) => s.uuid === server.uuid);
        if (target && target.status === 'running') {
          target.status = 'stopped';
          writeDb(db);
        }
        throw err;
      }
    };

    if (options.backgroundHooks && hasPendingGitSync) {
      setPhase(server.uuid, 'installing');
      appendLog(server.uuid, '[setup] Preparing Git sync for static site...');
      const p = startStaticPipeline()
        .catch(() => {})
        .finally(() => {
          activeBootPromises.delete(server.uuid);
        });
      activeBootPromises.set(server.uuid, p);
      return;
    }

    await startStaticPipeline();
    return;
  }

  // Node.js / Full-stack runtime startup sequence
  const hasHooks =
    hasPendingGitSync ||
    startup.variables.AUTO_INSTALL === '1' ||
    Boolean(buildInvocation);

  const runDeploymentPipeline = async () => {
    try {
      await syncGitRepository(instance, serverDir, startup.variables, childEnv);

      if (startup.variables.AUTO_INSTALL === '1' && fs.existsSync(path.join(serverDir, 'package.json'))) {
        setPhase(server.uuid, 'installing');
        const installEnv: NodeJS.ProcessEnv = {
          ...childEnv,
          NODE_ENV: 'development',
        };
        await runHookCommand(
          instance,
          'install',
          'npm',
          ['install', '--include=dev', '--no-audit', '--no-fund'],
          serverDir,
          installEnv
        );
      }

      if (buildInvocation) {
        setPhase(server.uuid, 'building');
        const buildCmd =
          buildInvocation.executable === 'node' ? process.execPath : buildInvocation.executable;
        await runHookCommand(instance, 'build', buildCmd, buildInvocation.args, serverDir, childEnv);
      }

      if (instance.aborted) {
        throw new Error('Startup aborted.');
      }

      if (invocation.executable === 'node' && invocation.resolvedEntryFile) {
        const entryAbs = resolveConfinedPath(serverDir, invocation.resolvedEntryFile);
        if (!fs.existsSync(entryAbs)) {
          throw new Error(`Entry file "${invocation.resolvedEntryFile}" not found in server directory.`);
        }
      }

      setPhase(server.uuid, 'starting');
      appendLog(server.uuid, `[start] Launching application: ${resolvedCommand}`);

      const spawnCmd =
        invocation.executable === 'node' ? process.execPath : invocation.executable;
      const child = spawn(spawnCmd, invocation.args, {
        cwd: serverDir,
        env: childEnv,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      instance.child = child;
      appendLog(
        server.uuid,
        `[ready] Process started (PID ${child.pid ?? 'unknown'}) on ${primaryAlloc.ip}:${primaryAlloc.port}`
      );
      setPhase(server.uuid, 'running');

      child.stdout?.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/)) {
          if (line.length > 0) appendLog(server.uuid, line);
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/)) {
          if (line.length > 0) appendLog(server.uuid, `[stderr] ${line}`);
        }
      });
      child.on('error', (err) => {
        appendLog(server.uuid, `[error] Process failed to start: ${err.message}`);
        instances.delete(server.uuid);
        setPhase(server.uuid, 'crashed');
      });
      child.on('exit', (code, signal) => {
        const wasAborted = instance.aborted;
        appendLog(
          server.uuid,
          `[exit] Process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`
        );
        instances.delete(server.uuid);
        setPhase(server.uuid, wasAborted || code === 0 ? 'stopped' : 'crashed');
        const db = readDb();
        const target = db.servers.find((s) => s.uuid === server.uuid);
        if (target && target.status === 'running') {
          target.status = 'stopped';
          writeDb(db);
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Deployment startup failed.';
      appendLog(server.uuid, `[error] ${msg}`);
      instances.delete(server.uuid);
      setPhase(server.uuid, instance.aborted ? 'stopped' : 'crashed');
      const db = readDb();
      const target = db.servers.find((s) => s.uuid === server.uuid);
      if (target && target.status === 'running') {
        target.status = 'stopped';
        writeDb(db);
      }
      throw err;
    }
  };

  if (options.backgroundHooks && hasHooks) {
    setPhase(server.uuid, 'installing');
    appendLog(server.uuid, `[setup] Preparing deployment pipeline...`);
    const p = runDeploymentPipeline()
      .catch(() => {
        // Error already logged to console stream and status updated
      })
      .finally(() => {
        activeBootPromises.delete(server.uuid);
      });
    activeBootPromises.set(server.uuid, p);
    return;
  }

  await runDeploymentPipeline();
}

export async function stopServerRuntime(uuid: string): Promise<void> {
  const inst = instances.get(uuid);
  if (!inst) {
    setPhase(uuid, 'stopped');
    return;
  }
  inst.aborted = true;
  instances.delete(uuid);

  if (inst.httpServer) {
    await new Promise<void>((resolve) => {
      inst.httpServer!.close(() => resolve());
      inst.httpServer!.closeAllConnections?.();
    });
  }
  if (inst.hookChild) {
    await killChildGracefully(inst.hookChild);
  }
  if (inst.child) {
    await killChildGracefully(inst.child);
  }
  const pendingBoot = activeBootPromises.get(uuid);
  if (pendingBoot) {
    await pendingBoot.catch(() => {});
  }
  appendLog(uuid, '[stop] Server stopped.');
  setPhase(uuid, 'stopped');
}

export async function restartServerRuntime(
  server: VpsServerRecord,
  options: { backgroundHooks?: boolean } = {}
): Promise<void> {
  await stopServerRuntime(server.uuid);
  await startServerRuntime(server, options);
}

export function deleteServerWorkspace(uuid: string): void {
  serverLogs.delete(uuid);
  serverPhases.delete(uuid);
  streamSubscribers.delete(uuid);
  httpLogWindowByServer.delete(uuid);
  perServerDdosGuard.clearServer(uuid);
  const dir = getServerDir(uuid);
  dirStatsCache.delete(path.resolve(dir));
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function getDirectoryStats(dirPath: string): { fileCount: number; totalBytes: number } {
  const resolved = path.resolve(dirPath);
  const cached = dirStatsCache.get(resolved);
  if (cached && cached.expiresAt > Date.now()) {
    return { fileCount: cached.fileCount, totalBytes: cached.totalBytes };
  }
  if (!fs.existsSync(resolved)) return { fileCount: 0, totalBytes: 0 };

  let fileCount = 0;
  let totalBytes = 0;
  let visited = 0;
  const MAX_ENTRIES = 8000;

  const walk = (current: string) => {
    if (visited >= MAX_ENTRIES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= MAX_ENTRIES) break;
      visited += 1;
      if (entry.name === '.git') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        fileCount += 1;
        try {
          totalBytes += fs.statSync(full).size;
        } catch {
          // file may have been removed concurrently
        }
      }
    }
  };
  walk(resolved);

  dirStatsCache.set(resolved, {
    fileCount,
    totalBytes,
    expiresAt: Date.now() + 6000,
  });
  return { fileCount, totalBytes };
}

export function getRuntimeSnapshot(uuid: string): {
  isRunning: boolean;
  phase: RuntimePhase;
  uptimeSeconds: number;
  logs: string[];
  fileCount: number;
  totalBytes: number;
} {
  const inst = instances.get(uuid);
  const stats = getDirectoryStats(getServerDir(uuid));
  const phase = serverPhases.get(uuid) || (inst ? 'running' : 'stopped');
  return {
    isRunning: Boolean(inst),
    phase,
    uptimeSeconds: inst ? Math.floor((Date.now() - inst.startedAt) / 1000) : 0,
    logs: [...(serverLogs.get(uuid) || [])],
    fileCount: stats.fileCount,
    totalBytes: stats.totalBytes,
  };
}

export async function bootPersistedServers(): Promise<void> {
  const db = readDb();
  for (const server of db.servers) {
    provisionServerWorkspace(server.uuid, server.name, server.runtime, server.entryFile);
    if (server.status === 'running') {
      try {
        await startServerRuntime(server, { backgroundHooks: true });
      } catch (err) {
        console.error(`Failed to auto-start server ${server.uuid}:`, err);
      }
    }
  }
}

export function getRunningPort(uuid: string): number | null {
  return instances.get(uuid)?.port ?? null;
}
