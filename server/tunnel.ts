import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  appendIngressRuleToYaml,
  decryptSecret,
  getZoneCandidates,
  removeIngressRuleFromYaml,
} from './core.ts';
import {
  BIN_DIR,
  getEncryptionSecret,
  getLegacyEncryptionSecret,
  readDb,
  type CloudflareConfigRecord,
  type DomainRecord,
} from './store.ts';

const execFileAsync = promisify(execFile);
const LOCAL_CLOUDFLARED_CONFIG = '/etc/cloudflared/config.yml';

interface CloudflareAuth {
  headers: Record<string, string>;
  email: string;
}

interface TunnelDaemonState {
  process: ChildProcess | null;
  startedAt: number | null;
  logs: string[];
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
}

const daemonState: TunnelDaemonState = {
  process: null,
  startedAt: null,
  logs: [],
  status: 'disconnected',
};

function appendTunnelLog(line: string): void {
  const ts = new Date().toISOString().slice(11, 19);
  daemonState.logs.push(`[${ts}] ${line}`);
  if (daemonState.logs.length > 120) {
    daemonState.logs.splice(0, daemonState.logs.length - 120);
  }
}

export function decodeTunnelTokenPayload(token: string): { accountId?: string; tunnelId?: string } {
  try {
    const clean = token.trim();
    const jsonStr = Buffer.from(clean, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonStr) as { a?: string; t?: string };
    return {
      accountId: typeof parsed.a === 'string' ? parsed.a : undefined,
      tunnelId: typeof parsed.t === 'string' ? parsed.t : undefined,
    };
  } catch {
    return {};
  }
}

export function buildCloudflareAuth(cf: CloudflareConfigRecord): CloudflareAuth {
  if (!cf.encrypted_api_key) {
    throw new Error('Admin has not configured Cloudflare API credentials.');
  }
  let apiKey: string;
  try {
    apiKey = decryptSecret(cf.encrypted_api_key, getEncryptionSecret());
  } catch {
    apiKey = decryptSecret(cf.encrypted_api_key, getLegacyEncryptionSecret());
  }
  const cleanKey = apiKey.trim();
  const email = (cf.email || '').trim();
  const looksLikeGlobalKey = /^[a-f0-9]{32,38}$/i.test(cleanKey);
  if (cf.auth_mode === 'api_token' || !email || !looksLikeGlobalKey) {
    return {
      headers: {
        Authorization: `Bearer ${cleanKey}`,
        'Content-Type': 'application/json',
      },
      email,
    };
  }
  return {
    headers: {
      'X-Auth-Email': email,
      'X-Auth-Key': cleanKey,
      'Content-Type': 'application/json',
    },
    email,
  };
}

export async function findZoneId(domain: string, auth: CloudflareAuth): Promise<string> {
  const candidates = getZoneCandidates(domain);
  for (const candidate of candidates) {
    const url = `https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(candidate)}`;
    const res = await fetch(url, { headers: auth.headers });
    const data = (await res.json()) as { success?: boolean; result?: Array<{ id: string }>; errors?: Array<{ message: string }> };
    if (!res.ok || data.success === false) {
      const msg = data.errors?.[0]?.message || `HTTP ${res.status}`;
      throw new Error(`Cloudflare zone lookup failed: ${msg}`);
    }
    if (data.result && data.result.length > 0 && data.result[0].id) {
      return data.result[0].id;
    }
  }
  return '';
}

export async function createCloudflareCname(
  zoneId: string,
  domain: string,
  cnameTarget: string,
  auth: CloudflareAuth
): Promise<string> {
  const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records`, {
    method: 'POST',
    headers: auth.headers,
    body: JSON.stringify({
      type: 'CNAME',
      name: domain,
      content: cnameTarget,
      ttl: 1,
      proxied: true,
    }),
  });
  const data = (await res.json()) as { success?: boolean; result?: { id: string }; errors?: Array<{ message: string }> };
  if (!res.ok || !data.success || !data.result?.id) {
    const msg = data.errors?.[0]?.message || 'Cloudflare API error';
    throw new Error(`Cloudflare: ${msg}`);
  }
  return data.result.id;
}

export async function deleteCloudflareRecord(zoneId: string, recordId: string, auth: CloudflareAuth): Promise<void> {
  if (!zoneId || !recordId) return;
  await fetch(
    `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
    {
      method: 'DELETE',
      headers: auth.headers,
    }
  );
}

export async function resolveCloudflaredBinary(): Promise<string | null> {
  const localBin = path.join(BIN_DIR, 'cloudflared');
  const candidates = ['/usr/local/bin/cloudflared', '/usr/bin/cloudflared', localBin];
  for (const bin of candidates) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }
  try {
    const { stdout } = await execFileAsync('which', ['cloudflared']);
    const found = stdout.trim();
    return found || null;
  } catch {
    return null;
  }
}

export async function installCloudflaredBinary(): Promise<{ binaryPath: string; version: string }> {
  const existing = await resolveCloudflaredBinary();
  if (existing) {
    const { stdout } = await execFileAsync(existing, ['--version']);
    return { binaryPath: existing, version: stdout.trim() };
  }

  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`;
  const target = path.join(BIN_DIR, 'cloudflared');
  fs.mkdirSync(BIN_DIR, { recursive: true });

  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Failed to download cloudflared (${resp.status} ${resp.statusText}).`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(target, buf, { mode: 0o755 });
  fs.chmodSync(target, 0o755);

  const { stdout } = await execFileAsync(target, ['--version']);
  return { binaryPath: target, version: stdout.trim() };
}

export async function startManagedTunnelDaemon(token: string): Promise<void> {
  const bin = await resolveCloudflaredBinary();
  if (!bin) {
    throw new Error('cloudflared binary is not installed yet.');
  }
  await stopManagedTunnelDaemon();

  daemonState.status = 'connecting';
  daemonState.startedAt = Date.now();
  appendTunnelLog(`Starting cloudflared daemon using ${bin}...`);

  const child = spawn(bin, ['tunnel', '--no-autoupdate', 'run', '--token', token.trim()], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  daemonState.process = child;

  const handleOutput = (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/).filter(Boolean)) {
      appendTunnelLog(line);
      if (line.includes('Registered tunnel connection') || line.includes('Connection registered')) {
        daemonState.status = 'connected';
      }
    }
  };

  child.stdout?.on('data', handleOutput);
  child.stderr?.on('data', handleOutput);
  child.on('exit', (code, signal) => {
    appendTunnelLog(`cloudflared exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
    daemonState.process = null;
    if (daemonState.status !== 'disconnected') {
      daemonState.status = code === 0 ? 'disconnected' : 'error';
    }
  });
}

export async function stopManagedTunnelDaemon(): Promise<void> {
  const proc = daemonState.process;
  daemonState.status = 'disconnected';
  if (!proc) return;
  daemonState.process = null;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 1500);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    proc.kill('SIGTERM');
  });
}

interface RemoteIngressRule {
  hostname?: string;
  service: string;
  originRequest?: Record<string, unknown>;
}

async function syncRemoteTunnelConfigurations(
  accountId: string,
  tunnelId: string,
  domains: DomainRecord[],
  auth: CloudflareAuth,
  removedHostname?: string
): Promise<void> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`;

  let preservedRules: RemoteIngressRule[] = [];
  try {
    const existingRes = await fetch(url, { headers: auth.headers });
    if (existingRes.ok) {
      const existingData = (await existingRes.json()) as {
        success?: boolean;
        result?: { config?: { ingress?: RemoteIngressRule[] } };
      };
      const existingIngress = existingData.result?.config?.ingress || [];
      const managedHostnames = new Set(domains.map((d) => d.domain.toLowerCase()));
      if (removedHostname) {
        managedHostnames.add(removedHostname.toLowerCase());
      }
      preservedRules = existingIngress.filter((rule) => {
        if (!rule.hostname) return false;
        return !managedHostnames.has(rule.hostname.toLowerCase());
      });
    }
  } catch {
    preservedRules = [];
  }

  const ingress: RemoteIngressRule[] = [
    ...preservedRules,
    ...domains.map((d) => {
      const port = d.allocation.split(':')[1];
      return {
        hostname: d.domain,
        service: `http://127.0.0.1:${port}`,
      };
    }),
    { service: 'http_status:404' },
  ];

  const res = await fetch(url, {
    method: 'PUT',
    headers: auth.headers,
    body: JSON.stringify({ config: { ingress } }),
  });
  const data = (await res.json()) as { success?: boolean; errors?: Array<{ message: string }> };
  if (!res.ok || !data.success) {
    const msg = data.errors?.[0]?.message || `HTTP ${res.status}`;
    throw new Error(`Tunnel API ingress update failed: ${msg}`);
  }
}

async function syncLocalConfigAdd(hostname: string, port: number): Promise<void> {
  if (!fs.existsSync(LOCAL_CLOUDFLARED_CONFIG)) {
    throw new Error('Local /etc/cloudflared/config.yml not found.');
  }
  const previous = fs.readFileSync(LOCAL_CLOUDFLARED_CONFIG, 'utf8');
  const next = appendIngressRuleToYaml(previous, hostname, `http://127.0.0.1:${port}`);
  fs.writeFileSync(LOCAL_CLOUDFLARED_CONFIG, next, 'utf8');

  const bin = await resolveCloudflaredBinary();
  if (bin) {
    try {
      await execFileAsync(bin, ['tunnel', 'ingress', 'validate']);
    } catch (err) {
      fs.writeFileSync(LOCAL_CLOUDFLARED_CONFIG, previous, 'utf8');
      throw new Error(`Invalid tunnel ingress rule: ${err instanceof Error ? err.message : 'validation failed'}`);
    }
  }
  scheduleCloudflaredRestart();
}

function scheduleCloudflaredRestart(): void {
  setTimeout(() => {
    execFile('systemctl', ['restart', 'cloudflared'], () => {
      // ignore if systemd is not active or non-root
    });
  }, 500);
}

async function syncLocalConfigRemove(hostname: string): Promise<void> {
  if (!fs.existsSync(LOCAL_CLOUDFLARED_CONFIG)) return;
  const previous = fs.readFileSync(LOCAL_CLOUDFLARED_CONFIG, 'utf8');
  const next = removeIngressRuleFromYaml(previous, hostname);
  if (next !== previous) {
    fs.writeFileSync(LOCAL_CLOUDFLARED_CONFIG, next, 'utf8');
    scheduleCloudflaredRestart();
  }
}

async function resolveAccountAndTunnelIds(
  cf: CloudflareConfigRecord,
  auth: CloudflareAuth | null
): Promise<{ accountId: string; tunnelId: string } | null> {
  if (cf.account_id && cf.tunnel_id) {
    return { accountId: cf.account_id, tunnelId: cf.tunnel_id };
  }

  if (cf.encrypted_tunnel_token) {
    try {
      let token = '';
      try {
        token = decryptSecret(cf.encrypted_tunnel_token, getEncryptionSecret());
      } catch {
        token = decryptSecret(cf.encrypted_tunnel_token, getLegacyEncryptionSecret());
      }
      const decoded = decodeTunnelTokenPayload(token);
      if (decoded.accountId && decoded.tunnelId) {
        return { accountId: decoded.accountId, tunnelId: decoded.tunnelId };
      }
    } catch {
      // fall through
    }
  }

  if (auth && cf.tunnel_cname) {
    const match = cf.tunnel_cname
      .trim()
      .toLowerCase()
      .match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.cfargotunnel\.com$/);
    if (match) {
      const tunnelId = match[1];
      try {
        const res = await fetch('https://api.cloudflare.com/client/v4/accounts?per_page=20', {
          headers: auth.headers,
        });
        const data = (await res.json()) as {
          success?: boolean;
          result?: Array<{ id: string }>;
        };
        if (res.ok && data.success && Array.isArray(data.result)) {
          for (const acct of data.result) {
            if (!acct.id) continue;
            const checkRes = await fetch(
              `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(acct.id)}/cfd_tunnel/${encodeURIComponent(tunnelId)}`,
              { headers: auth.headers }
            );
            if (checkRes.ok) {
              return { accountId: acct.id, tunnelId };
            }
          }
        }
      } catch {
        // ignore lookup failure and fall back to local config
      }
    }
  }

  return null;
}

export async function syncTunnelIngressAdd(
  hostname: string,
  port: number,
  allDomainsAfterAdd: DomainRecord[],
  cf: CloudflareConfigRecord,
  auth: CloudflareAuth
): Promise<'local_config' | 'remote_api'> {
  const remoteTarget = await resolveAccountAndTunnelIds(cf, auth);
  if (remoteTarget) {
    await syncRemoteTunnelConfigurations(
      remoteTarget.accountId,
      remoteTarget.tunnelId,
      allDomainsAfterAdd,
      auth
    );
    if (fs.existsSync(LOCAL_CLOUDFLARED_CONFIG)) {
      await syncLocalConfigAdd(hostname, port).catch(() => {});
    }
    return 'remote_api';
  }

  if (fs.existsSync(LOCAL_CLOUDFLARED_CONFIG)) {
    await syncLocalConfigAdd(hostname, port);
    return 'local_config';
  }

  throw new Error(
    'Tunnel ingress is not configured. Add a Cloudflare Tunnel Token (or <TUNNEL-ID>.cfargotunnel.com CNAME) in Admin Config, or configure /etc/cloudflared/config.yml.'
  );
}

export async function syncTunnelIngressRemove(
  hostname: string,
  remainingDomains: DomainRecord[],
  cf: CloudflareConfigRecord,
  auth: CloudflareAuth | null
): Promise<void> {
  if (auth) {
    const remoteTarget = await resolveAccountAndTunnelIds(cf, auth);
    if (remoteTarget) {
      await syncRemoteTunnelConfigurations(
        remoteTarget.accountId,
        remoteTarget.tunnelId,
        remainingDomains,
        auth,
        hostname
      ).catch(() => {});
    }
  }
  await syncLocalConfigRemove(hostname);
}

export async function getTunnelDiagnostics(): Promise<{
  cloudflaredInstalled: boolean;
  cloudflaredPath: string | null;
  cloudflaredVersion: string | null;
  localConfigExists: boolean;
  daemonStatus: TunnelDaemonState['status'];
  daemonLogs: string[];
}> {
  const bin = await resolveCloudflaredBinary();
  let version: string | null = null;
  if (bin) {
    try {
      const { stdout } = await execFileAsync(bin, ['--version']);
      version = stdout.trim();
    } catch {
      version = null;
    }
  }

  return {
    cloudflaredInstalled: Boolean(bin),
    cloudflaredPath: bin,
    cloudflaredVersion: version,
    localConfigExists: fs.existsSync(LOCAL_CLOUDFLARED_CONFIG),
    daemonStatus: daemonState.status,
    daemonLogs: [...daemonState.logs],
  };
}

export async function bootPersistedTunnel(): Promise<void> {
  const db = readDb();
  const cf = db.cf_config;
  if (!cf.encrypted_tunnel_token) return;
  try {
    const token = decryptSecret(cf.encrypted_tunnel_token, getEncryptionSecret());
    const bin = await resolveCloudflaredBinary();
    if (bin && token) {
      await startManagedTunnelDaemon(token);
    }
  } catch (err) {
    appendTunnelLog(`Auto-start tunnel skipped: ${err instanceof Error ? err.message : 'error'}`);
  }
}
