import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import {
  appendIngressRuleToYaml,
  decryptSecret,
  getZoneCandidates,
  removeIngressRuleFromYaml,
} from './core.ts';
import {
  getEncryptionSecret,
  getLegacyEncryptionSecret,
  type CloudflareConfigRecord,
  type DomainRecord,
} from './store.ts';

const execFileAsync = promisify(execFile);
const LOCAL_CLOUDFLARED_CONFIG = '/etc/cloudflared/config.yml';

interface CloudflareAuth {
  headers: Record<string, string>;
  email: string;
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

export interface CloudflareDnsRecordSummary {
  id: string;
  type: string;
  name?: string;
  content: string;
  proxied?: boolean;
}

export function classifyExistingDnsConflict(
  records: CloudflareDnsRecordSummary[],
  domain: string,
  tunnelCnameTarget: string
): string | null {
  const cleanDomain = domain.trim().toLowerCase().replace(/\.$/, '');
  const cleanTarget = tunnelCnameTarget.trim().toLowerCase().replace(/\.$/, '');
  const matching = records.filter(
    (r) => !r.name || r.name.trim().toLowerCase().replace(/\.$/, '') === cleanDomain
  );
  if (matching.length === 0) return null;

  const nonTunnelRecords = matching.filter((r) => {
    if (r.type.toUpperCase() !== 'CNAME') return true;
    const target = (r.content || '').trim().toLowerCase().replace(/\.$/, '');
    return target !== cleanTarget;
  });

  if (nonTunnelRecords.length > 0) {
    const summary = nonTunnelRecords
      .slice(0, 3)
      .map((r) => `${r.type} (${r.content})`)
      .join(', ');
    return `Subdomain ${cleanDomain} sudah memiliki DNS record eksternal [${summary}] yang bukan milik Cloudflare Tunnel sehingga tidak dapat diubah atau ditimpa.`;
  }

  return `Subdomain ${cleanDomain} sudah terdaftar di Cloudflare DNS dan tidak dapat dipakai ulang.`;
}

export function isCloudflareTunnelCnameTarget(target: string): boolean {
  const clean = target.trim().toLowerCase().replace(/\.$/, '');
  return /\.(?:fed-)?cfargotunnel\.com$/.test(clean);
}

export async function createCloudflareCname(
  zoneId: string,
  domain: string,
  cnameTarget: string,
  auth: CloudflareAuth,
  fetcher: typeof fetch = fetch
): Promise<string> {
  // Pre-check existing DNS records so non-tunnel records (e.g., Vercel CNAME, A, AAAA, TXT) are never altered or overwritten
  const existingRes = await fetcher(
    `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(domain)}`,
    { headers: auth.headers }
  );
  if (!existingRes.ok) {
    let errMsg = `HTTP ${existingRes.status}`;
    try {
      const errData = (await existingRes.json()) as { errors?: Array<{ message: string }> };
      errMsg = errData.errors?.[0]?.message || errMsg;
    } catch {
      // ignore json parse failure
    }
    throw new Error(`Cloudflare DNS lookup failed: ${errMsg}`);
  }

  const existingData = (await existingRes.json()) as {
    success?: boolean;
    result?: CloudflareDnsRecordSummary[];
  };
  const conflictMsg = classifyExistingDnsConflict(existingData.result || [], domain, cnameTarget);
  if (conflictMsg) {
    throw new Error(conflictMsg);
  }

  // Cloudflare Tunnel endpoints (*.cfargotunnel.com) only resolve inside Cloudflare's edge proxy (proxied: true);
  // non-tunnel CNAME targets keep proxy disabled (proxied: false).
  const shouldProxy = isCloudflareTunnelCnameTarget(cnameTarget);

  const res = await fetcher(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records`, {
    method: 'POST',
    headers: auth.headers,
    body: JSON.stringify({
      type: 'CNAME',
      name: domain,
      content: cnameTarget,
      ttl: 1,
      proxied: shouldProxy,
    }),
  });
  const data = (await res.json()) as {
    success?: boolean;
    result?: { id: string };
    errors?: Array<{ code?: number; message: string }>;
  };
  if (res.ok && data.success && data.result?.id) {
    return data.result.id;
  }

  const firstErr = data.errors?.[0];
  const msg = firstErr?.message || 'Cloudflare API error';
  if (firstErr?.code === 81053 || /already exists/i.test(msg)) {
    throw new Error(
      `Subdomain ${domain} sudah memiliki DNS record di Cloudflare dan tidak dapat diubah atau ditimpa.`
    );
  }

  throw new Error(`Cloudflare: ${msg}`);
}

export async function deleteCloudflareRecord(
  zoneId: string,
  recordId: string,
  auth: CloudflareAuth,
  expectedDomain?: string,
  expectedTunnelCname?: string,
  fetcher: typeof fetch = fetch
): Promise<void> {
  if (!zoneId) return;

  let deletedById = false;

  // Guard: verify the record is still our tunnel CNAME before deleting (works whether proxied is true or false),
  // so external records (e.g., Vercel CNAME) are never touched
  if (recordId) {
    let skipDirectDelete = false;
    if (expectedDomain && expectedTunnelCname) {
      try {
        const checkRes = await fetcher(
          `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
          { headers: auth.headers }
        );
        if (checkRes.ok) {
          const checkData = (await checkRes.json()) as {
            success?: boolean;
            result?: CloudflareDnsRecordSummary;
          };
          const rec = checkData.result;
          if (rec) {
            const recName = (rec.name || '').trim().toLowerCase().replace(/\.$/, '');
            const expName = expectedDomain.trim().toLowerCase().replace(/\.$/, '');
            const recTarget = (rec.content || '').trim().toLowerCase().replace(/\.$/, '');
            const expTarget = expectedTunnelCname.trim().toLowerCase().replace(/\.$/, '');
            if (rec.type.toUpperCase() !== 'CNAME' || recName !== expName || recTarget !== expTarget) {
              console.warn(
                `[webdomains] Skipped deleting non-tunnel DNS record ${recordId} (${rec.type} ${recName} -> ${recTarget})`
              );
              skipDirectDelete = true;
            }
          }
        }
      } catch {
        // continue
      }
    }

    if (!skipDirectDelete) {
      const delRes = await fetcher(
        `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
        {
          method: 'DELETE',
          headers: auth.headers,
        }
      );
      if (delRes.ok) {
        deletedById = true;
      } else if (delRes.status !== 404) {
        console.warn(`[webdomains] Cloudflare delete record ${recordId} returned HTTP ${delRes.status}`);
      }
    }
  }

  // Fallback sweep: if recordId was missing/stale, remove only CNAMEs matching BOTH expectedDomain and expectedTunnelCname
  if (!deletedById && expectedDomain && expectedTunnelCname) {
    try {
      const expName = expectedDomain.trim().toLowerCase().replace(/\.$/, '');
      const expTarget = expectedTunnelCname.trim().toLowerCase().replace(/\.$/, '');
      const listRes = await fetcher(
        `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records?type=CNAME&name=${encodeURIComponent(expName)}`,
        { headers: auth.headers }
      );
      if (listRes.ok) {
        const listData = (await listRes.json()) as {
          success?: boolean;
          result?: CloudflareDnsRecordSummary[];
        };
        for (const rec of listData.result || []) {
          const recName = (rec.name || '').trim().toLowerCase().replace(/\.$/, '');
          const recTarget = (rec.content || '').trim().toLowerCase().replace(/\.$/, '');
          if (rec.type.toUpperCase() === 'CNAME' && recName === expName && recTarget === expTarget && rec.id) {
            await fetcher(
              `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(rec.id)}`,
              { method: 'DELETE', headers: auth.headers }
            ).catch(() => {});
          }
        }
      }
    } catch {
      // ignore fallback sweep error
    }
  }
}

export async function disableZoneHttp3BestEffort(
  zoneId: string,
  auth: CloudflareAuth,
  fetcher: typeof fetch = fetch
): Promise<boolean> {
  if (!zoneId) return false;
  try {
    const res = await fetcher(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/settings/http3`,
      {
        method: 'PATCH',
        headers: auth.headers,
        body: JSON.stringify({ value: 'off' }),
      }
    );
    if (res.ok) {
      return true;
    }
  } catch {
    // ignore best-effort network/permission failure (e.g., DNS-only API token without Zone Settings edit)
  }
  return false;
}

export async function isHostnameInRemoteTunnel(
  hostname: string,
  cf: CloudflareConfigRecord,
  auth: CloudflareAuth
): Promise<boolean> {
  const target = await resolveAccountAndTunnelIds(cf, auth);
  if (!target) return false;
  try {
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(target.accountId)}/cfd_tunnel/${encodeURIComponent(target.tunnelId)}/configurations`;
    const res = await fetch(url, { headers: auth.headers });
    if (!res.ok) return false;
    const data = (await res.json()) as {
      success?: boolean;
      result?: { config?: { ingress?: RemoteIngressRule[] } };
    };
    const ingress = data.result?.config?.ingress || [];
    const clean = hostname.toLowerCase();
    return ingress.some((rule) => rule.hostname && rule.hostname.toLowerCase() === clean);
  } catch {
    return false;
  }
}

export async function resolveCloudflaredBinary(): Promise<string | null> {
  const candidates = ['/usr/local/bin/cloudflared', '/usr/bin/cloudflared'];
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
  } else if (existingRes.status !== 404) {
    throw new Error(`Failed to read existing tunnel ingress config (HTTP ${existingRes.status}).`);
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
      ).catch((err) => {
        console.warn(`[webdomains] syncTunnelIngressRemove warning for ${hostname}:`, err);
      });
      return;
    }
  }
  await syncLocalConfigRemove(hostname);
}
