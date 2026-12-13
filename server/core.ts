import crypto from 'node:crypto';
import path from 'node:path';
import type { DomainRecord, PanelDatabase, PanelUser, VpsServerRecord } from './store.ts';
import { normalizeIp } from './security.ts';

export const RESERVED_SUBDOMAIN_LABELS = new Set([
  // System, admin & panel
  'api',
  'apis',
  'admin',
  'admins',
  'administrator',
  'administrators',
  'superadmin',
  'superuser',
  'mod',
  'moderator',
  'moderators',
  'staff',
  'owner',
  'owners',
  'panel',
  'panels',
  'hosting',
  'hostings',
  'host',
  'hosts',
  'webhost',
  'cmnty',
  'pterodactyl',
  'wings',
  'daemon',
  'daemons',
  'cpanel',
  'whm',
  'plesk',
  'directadmin',
  'cyberpanel',
  'aapanel',
  'cloudpanel',
  'portainer',
  'proxmox',
  'rancher',
  'dashboard',
  'portal',
  'console',
  'control',
  'manage',
  'manager',
  'system',
  'systems',
  'sys',
  'sysadmin',
  'root',
  'sudo',
  'internal',
  'intranet',
  'private',
  'secret',
  'secrets',
  'vault',
  'kms',
  'core',
  'kernel',
  'infra',

  // Abuse, security & bypass
  'bypass',
  'bypasser',
  'hack',
  'hacker',
  'exploit',
  'phish',
  'phishing',
  'spam',
  'scam',
  'malware',
  'ddos',
  'botnet',
  'security',
  'sec',
  'soc',
  'abuse',
  'noc',
  'waf',
  'firewall',
  'ssl',
  'tls',
  'cert',
  'certs',
  'certbot',
  'acme',
  'pki',
  'ca',
  'crl',
  'ocsp',
  'letsencrypt',

  // Server, VPS & runtime names
  'server',
  'servers',
  'vps',
  'cloud',
  'node',
  'nodes',
  'nodejs',
  'npm',
  'npx',
  'yarn',
  'pnpm',
  'bun',
  'deno',
  'next',
  'nextjs',
  'nuxt',
  'react',
  'vue',
  'vite',
  'express',
  'fastify',
  'nestjs',
  'remix',
  'astro',
  'svelte',
  'sveltekit',
  'php',
  'python',
  'django',
  'flask',
  'fastapi',
  'ruby',
  'rails',
  'go',
  'golang',
  'rust',
  'java',
  'spring',
  'dotnet',
  'docker',
  'container',
  'containers',
  'k8s',
  'kubernetes',
  'helm',
  'kvm',
  'lxc',
  'vm',
  'vms',
  'cluster',
  'clusters',
  'master',
  'worker',
  'workers',
  'agent',
  'agents',
  'nginx',
  'apache',
  'caddy',
  'traefik',
  'haproxy',
  'envoy',
  'pm2',
  'systemd',
  'linux',
  'ubuntu',
  'debian',
  'alpine',

  // Network, DNS & tunnel
  'www',
  'ww',
  'w3',
  'web',
  'webs',
  'http',
  'https',
  'localhost',
  'local',
  'loopback',
  'home',
  'gateway',
  'router',
  'routing',
  'balancer',
  'lb',
  'ingress',
  'egress',
  'origin',
  'origins',
  'upstream',
  'backend',
  'backends',
  'frontend',
  'proxy',
  'proxies',
  'socks',
  'socks5',
  'vpn',
  'wireguard',
  'wg',
  'openvpn',
  'tor',
  'relay',
  'relays',
  'cdn',
  'edge',
  'ns',
  'mx',
  'dns',
  'whois',
  'rdap',
  'ntp',
  'ldap',
  'ldaps',
  'radius',
  'dhcp',
  'snmp',
  'syslog',
  'ftp',
  'ftps',
  'sftp',
  'ssh',
  'scp',
  'telnet',
  'rdp',
  'vnc',
  'cloudflare',
  'cf',
  'cloudflared',
  'tunnel',
  'tunnels',
  'argo',
  'warp',
  'zerotrust',
  'zero-trust',

  // Mail & messaging
  'mail',
  'email',
  'webmail',
  'smtp',
  'smtps',
  'imap',
  'imaps',
  'pop',
  'pop3',
  'pops',
  'postfix',
  'dovecot',
  'dkim',
  'spf',
  'dmarc',
  'mta-sts',
  'bimi',
  'autodiscover',
  'autoconfig',
  'postmaster',
  'hostmaster',
  'webmaster',
  'noreply',
  'no-reply',
  'mailer-daemon',

  // Auth, account & billing
  'auth',
  'oauth',
  'oauth2',
  'oidc',
  'saml',
  'sso',
  'jwt',
  'token',
  'tokens',
  'session',
  'sessions',
  'login',
  'logout',
  'register',
  'signup',
  'signin',
  'account',
  'accounts',
  'user',
  'users',
  'profile',
  'profiles',
  'member',
  'members',
  'client',
  'clients',
  'customer',
  'customers',
  'billing',
  'invoice',
  'invoices',
  'pay',
  'payment',
  'payments',
  'checkout',
  'order',
  'orders',
  'cart',
  'verify',
  'verified',
  'verification',
  'confirm',
  'confirmation',
  'reset',
  'password',
  'forgot',

  // Database, cache, queue, devops & monitoring
  'db',
  'dbs',
  'database',
  'databases',
  'sql',
  'mysql',
  'mariadb',
  'postgres',
  'postgresql',
  'mongo',
  'mongodb',
  'redis',
  'valkey',
  'memcached',
  'sqlite',
  'prisma',
  'drizzle',
  'supabase',
  'firebase',
  'elastic',
  'elasticsearch',
  'opensearch',
  'kafka',
  'rabbitmq',
  'mq',
  'queue',
  'queues',
  'git',
  'gitlab',
  'github',
  'gitea',
  'forgejo',
  'repo',
  'repos',
  'registry',
  'ci',
  'cd',
  'cicd',
  'jenkins',
  'runner',
  'runners',
  'deploy',
  'deployment',
  'deployments',
  'build',
  'builds',
  'staging',
  'stage',
  'prod',
  'production',
  'dev',
  'devs',
  'developer',
  'developers',
  'sandbox',
  'preview',
  'beta',
  'alpha',
  'canary',
  'qa',
  'uat',
  'test',
  'testing',
  'demo',
  'webhook',
  'webhooks',
  'callback',
  'callbacks',
  'graphql',
  'rest',
  'grpc',
  'rpc',
  'socket',
  'sockets',
  'ws',
  'wss',
  'static',
  'assets',
  'media',
  'files',
  'file',
  'storage',
  'bucket',
  'buckets',
  's3',
  'minio',
  'backup',
  'backups',
  'snapshot',
  'snapshots',
  'restore',
  'logs',
  'log',
  'monitor',
  'monitoring',
  'grafana',
  'prometheus',
  'kibana',
  'sentry',
  'metrics',
  'telemetry',
  'status',
  'uptime',
  'health',
  'healthcheck',
  'ping',

  // Official / support / vendor brand protection
  'support',
  'help',
  'helpdesk',
  'ticket',
  'tickets',
  'docs',
  'doc',
  'documentation',
  'wiki',
  'kb',
  'faq',
  'blog',
  'news',
  'press',
  'about',
  'contact',
  'legal',
  'terms',
  'tos',
  'privacy',
  'policy',
  'policies',
  'dmca',
  'copyright',
  'trademark',
  'compliance',
  'gdpr',
  'career',
  'careers',
  'jobs',
  'official',
  'info',
  'sales',
  'marketing',
  'hr',
  'finance',
  'ceo',
  'cto',
  'founder',
  'google',
  'microsoft',
  'apple',
  'meta',
  'facebook',
  'instagram',
  'whatsapp',
  'tiktok',
  'telegram',
  'discord',
  'vercel',
  'netlify',
  'heroku',
  'railway',
  'render',
  'fly',
  'aws',
  'azure',
  'gcp',
  'digitalocean',
  'linode',
  'vultr',
  'hetzner',
  'null',
  'undefined',
  'none',
  'void',
  'error',
  '403',
  '404',
  '500',
]);

const RESERVED_NUMBERED_LABEL_PATTERN =
  /^(?:node|ns|mx|www|server|vps|panel|api|cdn|edge|mail|smtp|pop|db|sql|worker|agent|runner)-?\d+$/;

export function findReservedSubdomainLabel(subdomainPrefix: string): string | null {
  const clean = subdomainPrefix.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!clean) return null;
  const labels = clean.split('.').filter(Boolean);
  for (const label of labels) {
    if (RESERVED_SUBDOMAIN_LABELS.has(label) || RESERVED_NUMBERED_LABEL_PATTERN.test(label)) {
      return label;
    }
  }
  return null;
}

export function validateDomainHostname(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!cleaned || cleaned.length > 253) return null;
  if (cleaned === 'localhost' || cleaned.endsWith('.localhost')) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(cleaned)) return null;
  const labelRegex = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const parts = cleaned.split('.');
  if (parts.length < 2) return null;
  if (!parts.every((part) => labelRegex.test(part))) return null;
  return cleaned;
}

export function parseAllocation(allocation: string): { ip: string; port: number } | null {
  const trimmed = allocation.trim();
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0) return null;
  const ip = trimmed.slice(0, idx).trim();
  const portStr = trimmed.slice(idx + 1).trim();
  if (!/^\d+$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip !== 'localhost') return null;
  return { ip, port };
}

export function resolveConfinedPath(baseDir: string, relativePath: string): string {
  const normalizedBase = path.resolve(baseDir);
  const cleanedRel = (relativePath || '').replace(/^[/\\]+/, '');
  const resolved = path.resolve(normalizedBase, cleanedRel);
  if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Path traversal rejected.');
  }
  return resolved;
}

export function getZoneCandidates(domain: string): string[] {
  const parts = domain.toLowerCase().split('.').filter(Boolean);
  const candidates: string[] = [];
  for (let i = 0; i <= parts.length - 2; i += 1) {
    candidates.push(parts.slice(i).join('.'));
  }
  return candidates;
}

export function appendIngressRuleToYaml(yaml: string, hostname: string, serviceUrl: string): string {
  if (new RegExp(`hostname:\\s*${escapeRegExp(hostname)}(?:\\s|$)`).test(yaml)) {
    return yaml;
  }
  const ruleBlock = `  - hostname: ${hostname}\n    service: ${serviceUrl}\n`;
  const catchAllPattern = /(\n[ \t]*-\s*service:\s*http_status:404\s*)$/;
  if (catchAllPattern.test(yaml)) {
    return yaml.replace(catchAllPattern, `\n${ruleBlock}$1`.replace(/\n\n/, '\n'));
  }
  const trimmed = yaml.replace(/\s+$/, '');
  const prefix = trimmed.includes('ingress:') ? trimmed : `${trimmed}\ningress:`;
  return `${prefix}\n${ruleBlock}  - service: http_status:404\n`;
}

export function removeIngressRuleFromYaml(yaml: string, hostname: string): string {
  const escaped = escapeRegExp(hostname);
  const pattern = new RegExp(
    `(?:^|\\n)[ \\t]*-\\s*hostname:\\s*${escaped}\\s*\\n[ \\t]*service:\\s*[^\\n]+`,
    'g'
  );
  const updated = yaml.replace(pattern, '');
  return updated.replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deriveAesKey(secretMaterial: string): Buffer {
  return crypto.scryptSync(secretMaterial, 'webdomains-aes-gcm-salt', 32);
}

export function encryptSecret(plaintext: string, secretMaterial: string): string {
  const key = deriveAesKey(secretMaterial);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string, secretMaterial: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted payload.');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const key = deriveAesKey(secretMaterial);
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(dataB64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
};

export function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

export function isTextEditableFile(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase();
  const base = path.basename(fileName).toLowerCase();
  if (base.startsWith('.env') || base.startsWith('dockerfile')) return true;
  const textExts = new Set([
    '.html', '.htm', '.css', '.scss', '.less', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx',
    '.vue', '.svelte', '.astro', '.json', '.jsonc', '.md', '.mdx', '.txt', '.log', '.yml', '.yaml',
    '.xml', '.svg', '.env', '.sh', '.bash', '.zsh', '.conf', '.cfg', '.properties', '.toml', '.ini',
    '.csv', '.php', '.phtml', '.py', '.pyw', '.sql', '.java', '.kt', '.c', '.cc', '.cpp', '.cxx',
    '.h', '.hpp', '.rs', '.go', '.rb', '.lua', '.pl', '.pm', '.ps1', '.bat', '.nginx',
  ]);
  const textNames = new Set(['dockerfile', 'makefile', '.gitignore', '.htaccess', 'readme', 'license', 'nginx.conf']);
  return textExts.has(ext) || textNames.has(base);
}

export function isArchiveFile(fileName: string): boolean {
  const lower = path.basename(fileName).toLowerCase();
  return (
    lower.endsWith('.zip') ||
    lower.endsWith('.tar') ||
    lower.endsWith('.tar.gz') ||
    lower.endsWith('.tgz')
  );
}

export function parseChmodMode(input: string): number | null {
  const trimmed = input.trim();
  if (!/^[0-7]{3,4}$/.test(trimmed)) return null;
  const normalized = trimmed.length === 4 ? trimmed.slice(1) : trimmed;
  if (trimmed.length === 4 && trimmed[0] !== '0') return null;
  const parsed = Number.parseInt(normalized, 8);
  if (Number.isNaN(parsed) || parsed < 0 || parsed > 0o777) return null;
  return parsed;
}

export function formatFileModeOctal(mode: number): string {
  return (mode & 0o777).toString(8).padStart(4, '0');
}

export function buildCopyName(originalName: string, existingNames: Set<string>): string {
  const ext = path.extname(originalName);
  const stem = ext ? originalName.slice(0, -ext.length) : originalName;
  const firstCandidate = `${stem} copy${ext}`;
  if (!existingNames.has(firstCandidate)) return firstCandidate;
  let counter = 2;
  while (existingNames.has(`${stem} copy ${counter}${ext}`)) {
    counter += 1;
  }
  return `${stem} copy ${counter}${ext}`;
}

export interface UserCascadePlan {
  targetUser: PanelUser;
  ownedServers: VpsServerRecord[];
  attachedDomains: DomainRecord[];
  remainingDomains: DomainRecord[];
}

export function planUserCascadeDeletion(
  db: PanelDatabase,
  targetUserId: string
): UserCascadePlan | null {
  const targetUser = db.users.find((u) => u.id === targetUserId);
  if (!targetUser) return null;

  const ownedServers = db.servers.filter((s) => s.ownerId === targetUser.id);
  const ownedServerUuids = new Set(ownedServers.map((s) => s.uuid));
  const attachedDomains = db.domains.filter((d) => ownedServerUuids.has(d.server_uuid));
  const remainingDomains = db.domains.filter((d) => !ownedServerUuids.has(d.server_uuid));

  return {
    targetUser,
    ownedServers,
    attachedDomains,
    remainingDomains,
  };
}

export function applyUserCascadeDeletion(
  db: PanelDatabase,
  targetUserId: string
): {
  deletedUser: PanelUser | null;
  deletedServers: VpsServerRecord[];
  deletedDomains: DomainRecord[];
  nextDb: PanelDatabase;
} {
  const plan = planUserCascadeDeletion(db, targetUserId);
  if (!plan) {
    return {
      deletedUser: null,
      deletedServers: [],
      deletedDomains: [],
      nextDb: db,
    };
  }

  const ownedServerUuids = new Set(plan.ownedServers.map((s) => s.uuid));
  const remainingUsers = db.users.filter((u) => u.id !== targetUserId);
  const remainingServers = db.servers.filter((s) => !ownedServerUuids.has(s.uuid));

  let nextRegistrationIps = Array.isArray(db.registration_ips) ? [...db.registration_ips] : [];
  if (plan.targetUser.registeredIp) {
    const targetNormIp = normalizeIp(plan.targetUser.registeredIp);
    if (targetNormIp) {
      const stillUsedByAnotherUser = remainingUsers.some(
        (u) => !u.rootAdmin && u.registeredIp && normalizeIp(u.registeredIp) === targetNormIp
      );
      if (!stillUsedByAnotherUser) {
        nextRegistrationIps = nextRegistrationIps.filter((ip) => normalizeIp(ip) !== targetNormIp);
      }
    }
  }

  return {
    deletedUser: plan.targetUser,
    deletedServers: plan.ownedServers,
    deletedDomains: plan.attachedDomains,
    nextDb: {
      ...db,
      users: remainingUsers,
      servers: remainingServers,
      domains: plan.remainingDomains,
      registration_ips: nextRegistrationIps,
    },
  };
}

export function reorderRootDomainsList(
  current: string[],
  requestedOrder: unknown
): string[] | null {
  if (!Array.isArray(requestedOrder)) return null;

  const existingNormalized = current.map((d) => d.trim().toLowerCase()).filter(Boolean);
  const existingSet = new Set(existingNormalized);
  const nextOrder: string[] = [];
  const seen = new Set<string>();

  for (const item of requestedOrder) {
    if (typeof item !== 'string') return null;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || !existingSet.has(cleaned)) return null;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      nextOrder.push(cleaned);
    }
  }

  for (const existing of existingNormalized) {
    if (!seen.has(existing)) {
      seen.add(existing);
      nextOrder.push(existing);
    }
  }

  return nextOrder;
}


