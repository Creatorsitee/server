import crypto from 'node:crypto';
import path from 'node:path';

export const RESERVED_SUBDOMAIN_LABELS = new Set([
  'api',
  'admin',
  'administrator',
  'panel',
  'hosting',
  'bypass',
  'www',
  'mail',
  'webmail',
  'smtp',
  'imap',
  'pop',
  'pop3',
  'ftp',
  'sftp',
  'ssh',
  'vpn',
  'proxy',
  'cdn',
  'ns',
  'ns1',
  'ns2',
  'ns3',
  'ns4',
  'dns',
  'auth',
  'oauth',
  'sso',
  'login',
  'logout',
  'register',
  'signup',
  'signin',
  'dashboard',
  'portal',
  'console',
  'status',
  'root',
  'system',
  'sys',
  'internal',
  'localhost',
  'local',
  'cloudflare',
  'cf',
  'tunnel',
  'cpanel',
  'whm',
  'plesk',
  'autodiscover',
  'autoconfig',
  'billing',
  'support',
  'help',
  'security',
  'abuse',
  'noc',
  'postmaster',
  'hostmaster',
  'webmaster',
  'server',
  'vps',
  'node',
  'db',
  'database',
  'sql',
  'redis',
  'git',
  'ci',
  'cd',
  'webhook',
  'webhooks',
  'socket',
  'ws',
  'wss',
  'static',
  'assets',
  'edge',
  'gateway',
  'metrics',
  'telemetry',
  'health',
  'healthcheck',
]);

export function findReservedSubdomainLabel(subdomainPrefix: string): string | null {
  const clean = subdomainPrefix.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!clean) return null;
  const labels = clean.split('.').filter(Boolean);
  for (const label of labels) {
    if (RESERVED_SUBDOMAIN_LABELS.has(label)) {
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

