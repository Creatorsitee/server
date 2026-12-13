import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export interface PanelUser {
  id: string;
  email: string;
  passwordHash: string;
  rootAdmin: boolean;
  registeredIp?: string;
  createdAt: string;
}

export interface ServerAllocation {
  id: number;
  ip: string;
  port: number;
  isDefault: boolean;
}

export interface ServerStartupConfig {
  startupCommand: string;
  dockerImage: string;
  variables: Record<string, string>;
  customEnv?: Record<string, string>;
}

export interface VpsServerRecord {
  uuid: string;
  name: string;
  ownerId: string;
  runtime: 'static' | 'node';
  entryFile: string;
  startup?: ServerStartupConfig;
  allocations: ServerAllocation[];
  status: 'running' | 'stopped';
  createdAt: string;
}

export interface DomainRecord {
  id: number;
  server_uuid: string;
  domain: string;
  root_domain?: string;
  allocation: string;
  cf_record_id: string;
  zone_id: string;
  status: 'active' | 'pending' | 'error';
  tunnel_mode?: 'local_config' | 'remote_api';
  createdAt: string;
}

export interface CloudflareConfigRecord {
  encrypted_api_key?: string;
  email?: string;
  tunnel_cname?: string;
  encrypted_tunnel_token?: string;
  account_id?: string;
  tunnel_id?: string;
  auth_mode?: 'global_key' | 'api_token';
  root_domains?: string[];
}

export interface PanelDatabase {
  users: PanelUser[];
  servers: VpsServerRecord[];
  domains: DomainRecord[];
  cf_config: CloudflareConfigRecord;
  registration_ips?: string[];
}

export interface PanelSecrets {
  sessionSecret: string;
  encryptionKey: string;
}

export const DATA_DIR = path.resolve(process.cwd(), 'data');
export const SERVERS_ROOT = path.join(DATA_DIR, 'servers');
const DB_PATH = path.join(DATA_DIR, 'panel_db.json');
const SECRETS_PATH = path.join(DATA_DIR, '.panel_secrets.json');

export function ensureStorageDirs(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(SERVERS_ROOT, { recursive: true });
}

export function ensurePanelSecrets(secretsFile = SECRETS_PATH): PanelSecrets {
  fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
  let existing: Partial<PanelSecrets> = {};
  if (fs.existsSync(secretsFile)) {
    try {
      existing = JSON.parse(fs.readFileSync(secretsFile, 'utf8')) as Partial<PanelSecrets>;
    } catch {
      existing = {};
    }
  }

  const sessionSecret =
    typeof existing.sessionSecret === 'string' && existing.sessionSecret.length >= 32
      ? existing.sessionSecret
      : crypto.randomBytes(32).toString('hex');
  const encryptionKey =
    typeof existing.encryptionKey === 'string' && existing.encryptionKey.length >= 32
      ? existing.encryptionKey
      : crypto.randomBytes(32).toString('hex');

  if (existing.sessionSecret !== sessionSecret || existing.encryptionKey !== encryptionKey) {
    const tmpPath = `${secretsFile}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({ sessionSecret, encryptionKey }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, secretsFile);
  }

  return { sessionSecret, encryptionKey };
}

export function readDb(): PanelDatabase {
  ensureStorageDirs();
  if (!fs.existsSync(DB_PATH)) {
    return { users: [], servers: [], domains: [], cf_config: {}, registration_ips: [] };
  }
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PanelDatabase>;
    return {
      users: Array.isArray(parsed.users) ? parsed.users : [],
      servers: Array.isArray(parsed.servers) ? parsed.servers : [],
      domains: Array.isArray(parsed.domains) ? parsed.domains : [],
      cf_config: parsed.cf_config && typeof parsed.cf_config === 'object' ? parsed.cf_config : {},
      registration_ips: Array.isArray(parsed.registration_ips) ? parsed.registration_ips : [],
    };
  } catch {
    return { users: [], servers: [], domains: [], cf_config: {}, registration_ips: [] };
  }
}

export function writeDb(db: PanelDatabase): void {
  ensureStorageDirs();
  const tmpPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, DB_PATH);
}

export function getSessionSecret(): string {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET;
  }
  return ensurePanelSecrets().sessionSecret;
}

export function getEncryptionSecret(): string {
  if (process.env.APP_ENCRYPTION_KEY && process.env.APP_ENCRYPTION_KEY.length >= 16) {
    return process.env.APP_ENCRYPTION_KEY;
  }
  return ensurePanelSecrets().encryptionKey;
}

export function getLegacyEncryptionSecret(): string {
  return `${process.env.APP_URL || process.cwd()}::webdomains-panel-key`;
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, '127.0.0.1');
  });
}

export async function allocateNextFreePort(db: PanelDatabase): Promise<number> {
  const used = new Set<number>();
  for (const s of db.servers) {
    for (const a of s.allocations) {
      used.add(a.port);
    }
  }
  for (let port = 10001; port <= 19999; port += 1) {
    if (used.has(port)) continue;
    const free = await isPortAvailable(port);
    if (free) return port;
  }
  throw new Error('No free allocation ports available in range 10001-19999.');
}
