import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { getMimeType, resolveConfinedPath } from './core.ts';
import {
  isValidEnvKey,
  normalizeServerStartup,
  parseSafeStartupInvocation,
  resolveStartupCommand,
  validateGitAddress,
} from './startup.ts';
import { readDb, SERVERS_ROOT, writeDb, type VpsServerRecord } from './store.ts';

interface RunningInstance {
  uuid: string;
  port: number;
  runtime: 'static' | 'node';
  httpServer?: http.Server;
  child?: ChildProcess;
  startedAt: number;
  logs: string[];
}

const instances = new Map<string, RunningInstance>();

function appendLog(uuid: string, line: string): void {
  const entry = instances.get(uuid);
  if (!entry) return;
  const ts = new Date().toISOString().slice(11, 19);
  entry.logs.push(`[${ts}] ${line}`);
  if (entry.logs.length > 200) {
    entry.logs.splice(0, entry.logs.length - 200);
  }
}

export function getServerDir(uuid: string): string {
  return resolveConfinedPath(SERVERS_ROOT, uuid);
}

function runHookCommand(
  uuid: string,
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  return new Promise((resolve, reject) => {
    appendLog(uuid, `container@cmnty~ ${command} ${args.join(' ')}`);
    const proc = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    proc.stdout?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/).filter(Boolean)) {
        appendLog(uuid, line);
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/).filter(Boolean)) {
        appendLog(uuid, line);
      }
    });

    proc.on('error', (err) => reject(err));
    proc.on('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited with status code ${code ?? 'unknown'}.`));
      }
    });
  });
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

export async function startServerRuntime(server: VpsServerRecord): Promise<void> {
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

  const instance: RunningInstance = {
    uuid: server.uuid,
    port: primaryAlloc.port,
    runtime: server.runtime,
    startedAt: Date.now(),
    logs: [],
  };
  instances.set(server.uuid, instance);

  if (server.runtime === 'static') {
    const mainHtml = invocation.resolvedEntryFile || startup.variables.MAIN_FILE || 'index.html';
    const isSpa = startup.dockerImage.endsWith(':spa');
    const fallbackFile = (startup.variables.FALLBACK_FILE || (isSpa ? mainHtml : '404.html')).trim();
    const cacheControl = (startup.variables.CACHE_CONTROL || 'no-cache').trim() || 'no-cache';

    const httpServer = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      let decoded = '/';
      try {
        decoded = decodeURIComponent(urlPath);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Bad Request');
        return;
      }

      let targetPath: string;
      try {
        const rel = decoded === '/' ? mainHtml : decoded.replace(/^\/+/, '');
        targetPath = resolveConfinedPath(serverDir, rel);
      } catch {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }

      if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
        targetPath = path.join(targetPath, mainHtml);
      }

      if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
        let fallbackPath: string | null = null;
        try {
          fallbackPath = fallbackFile ? resolveConfinedPath(serverDir, fallbackFile) : null;
        } catch {
          fallbackPath = null;
        }

        if (isSpa && fallbackPath && fs.existsSync(fallbackPath) && fs.statSync(fallbackPath).isFile()) {
          res.writeHead(200, {
            'Content-Type': getMimeType(fallbackPath),
            'Cache-Control': cacheControl,
          });
          fs.createReadStream(fallbackPath).pipe(res);
          appendLog(server.uuid, `${req.method || 'GET'} ${decoded} -> 200 (SPA fallback)`);
          return;
        }

        if (fallbackPath && fs.existsSync(fallbackPath) && fs.statSync(fallbackPath).isFile()) {
          res.writeHead(404, { 'Content-Type': getMimeType(fallbackPath) });
          fs.createReadStream(fallbackPath).pipe(res);
        } else {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('404 Not Found');
        }
        appendLog(server.uuid, `${req.method || 'GET'} ${decoded} -> 404`);
        return;
      }

      const mime = getMimeType(targetPath);
      res.writeHead(200, {
        'Content-Type': mime,
        'Cache-Control': cacheControl,
      });
      fs.createReadStream(targetPath).pipe(res);
      appendLog(server.uuid, `${req.method || 'GET'} ${decoded} -> 200`);
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', (err) => {
        appendLog(server.uuid, `Bind error on ${primaryAlloc.ip}:${primaryAlloc.port}: ${err.message}`);
        instances.delete(server.uuid);
        reject(err);
      });
      httpServer.listen(primaryAlloc.port, primaryAlloc.ip, () => {
        instance.httpServer = httpServer;
        appendLog(server.uuid, `container@cmnty~ ${resolvedCommand}`);
        appendLog(server.uuid, `Static web server listening on http://${primaryAlloc.ip}:${primaryAlloc.port}`);
        resolve();
      });
    });
    return;
  }

  // Node.js runtime startup sequence (Pterodactyl style)
  const safeCustomEnv: Record<string, string> = {};
  if (startup.customEnv) {
    for (const [k, v] of Object.entries(startup.customEnv)) {
      if (isValidEnvKey(k) && typeof v === 'string') {
        safeCustomEnv[k] = v;
      }
    }
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...safeCustomEnv,
    PORT: String(primaryAlloc.port),
    HOST: primaryAlloc.ip,
    SERVER_PORT: String(primaryAlloc.port),
    SERVER_IP: primaryAlloc.ip,
    NODE_ENV: startup.variables.NODE_ENV === 'development' ? 'development' : 'production',
    MAIN_FILE: startup.variables.MAIN_FILE || server.entryFile || 'index.js',
    PATH: process.env.PATH || '',
  };

  try {
    // Optional Pterodactyl Auto-Update git pull hook
    if (startup.variables.AUTO_UPDATE === '1') {
      const gitDir = path.join(serverDir, '.git');
      if (fs.existsSync(gitDir)) {
        await runHookCommand(server.uuid, 'git', ['pull'], serverDir, childEnv);
      } else if (startup.variables.GIT_ADDRESS) {
        const validGitUrl = validateGitAddress(startup.variables.GIT_ADDRESS);
        if (validGitUrl && fs.readdirSync(serverDir).length === 0) {
          const cloneArgs = ['clone'];
          if (startup.variables.BRANCH && /^[a-zA-Z0-9._/-]+$/.test(startup.variables.BRANCH)) {
            cloneArgs.push('-b', startup.variables.BRANCH);
          }
          cloneArgs.push(validGitUrl, '.');
          await runHookCommand(server.uuid, 'git', cloneArgs, serverDir, childEnv);
        }
      }
    }

    // Optional Pterodactyl Auto-Install npm dependencies hook
    if (startup.variables.AUTO_INSTALL === '1' && fs.existsSync(path.join(serverDir, 'package.json'))) {
      await runHookCommand(
        server.uuid,
        'npm',
        ['install', '--omit=dev', '--no-audit', '--no-fund'],
        serverDir,
        childEnv
      );
    }
  } catch (err) {
    instances.delete(server.uuid);
    throw err;
  }

  if (invocation.executable === 'node' && invocation.resolvedEntryFile) {
    const entryAbs = resolveConfinedPath(serverDir, invocation.resolvedEntryFile);
    if (!fs.existsSync(entryAbs)) {
      instances.delete(server.uuid);
      throw new Error(`Entry file "${invocation.resolvedEntryFile}" not found in server directory.`);
    }
  }

  appendLog(server.uuid, `Image: ${startup.dockerImage}`);
  appendLog(server.uuid, `container@cmnty~ ${resolvedCommand}`);

  const spawnCmd = invocation.executable === 'node' ? process.execPath : 'npm';
  const child = spawn(spawnCmd, invocation.args, {
    cwd: serverDir,
    env: childEnv,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  instance.child = child;
  appendLog(server.uuid, `Started Node.js process (PID ${child.pid ?? 'unknown'}) on ${primaryAlloc.ip}:${primaryAlloc.port}`);

  child.stdout?.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/).filter(Boolean)) {
      appendLog(server.uuid, line);
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/).filter(Boolean)) {
      appendLog(server.uuid, `[stderr] ${line}`);
    }
  });
  child.on('error', (err) => {
    appendLog(server.uuid, `Process failed to start: ${err.message}`);
    instances.delete(server.uuid);
  });
  child.on('exit', (code, signal) => {
    appendLog(server.uuid, `Process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
    instances.delete(server.uuid);
    const db = readDb();
    const target = db.servers.find((s) => s.uuid === server.uuid);
    if (target && target.status === 'running') {
      target.status = 'stopped';
      writeDb(db);
    }
  });
}

export async function stopServerRuntime(uuid: string): Promise<void> {
  const inst = instances.get(uuid);
  if (!inst) return;
  instances.delete(uuid);

  if (inst.httpServer) {
    await new Promise<void>((resolve) => {
      inst.httpServer!.close(() => resolve());
    });
  }
  if (inst.child && !inst.child.killed) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          inst.child?.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      inst.child!.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      inst.child!.kill('SIGTERM');
    });
  }
}

export async function restartServerRuntime(server: VpsServerRecord): Promise<void> {
  await stopServerRuntime(server.uuid);
  await startServerRuntime(server);
}

export function deleteServerWorkspace(uuid: string): void {
  const dir = getServerDir(uuid);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function getDirectoryStats(dirPath: string): { fileCount: number; totalBytes: number } {
  if (!fs.existsSync(dirPath)) return { fileCount: 0, totalBytes: 0 };
  let fileCount = 0;
  let totalBytes = 0;
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        fileCount += 1;
        totalBytes += fs.statSync(full).size;
      }
    }
  };
  walk(dirPath);
  return { fileCount, totalBytes };
}

export function getRuntimeSnapshot(uuid: string): {
  isRunning: boolean;
  uptimeSeconds: number;
  logs: string[];
  fileCount: number;
  totalBytes: number;
} {
  const inst = instances.get(uuid);
  const stats = getDirectoryStats(getServerDir(uuid));
  return {
    isRunning: Boolean(inst),
    uptimeSeconds: inst ? Math.floor((Date.now() - inst.startedAt) / 1000) : 0,
    logs: inst ? [...inst.logs] : [],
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
        await startServerRuntime(server);
      } catch (err) {
        console.error(`Failed to auto-start server ${server.uuid}:`, err);
      }
    }
  }
}

export function getRunningPort(uuid: string): number | null {
  return instances.get(uuid)?.port ?? null;
}
