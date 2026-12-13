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

export interface CloudflareZoneInfo {
  id: string;
  accountId?: string;
}

export async function findZoneInfo(
  domain: string,
  auth: CloudflareAuth,
  fetcher: typeof fetch = fetch
): Promise<CloudflareZoneInfo | null> {
  const candidates = getZoneCandidates(domain);
  for (const candidate of candidates) {
    const url = `https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(candidate)}`;
    const res = await fetcher(url, { headers: auth.headers });
    const data = (await res.json()) as {
      success?: boolean;
      result?: Array<{ id: string; account?: { id?: string } }>;
      errors?: Array<{ message: string }>;
    };
    if (!res.ok || data.success === false) {
      const msg = data.errors?.[0]?.message || `HTTP ${res.status}`;
      throw new Error(`Cloudflare zone lookup failed: ${msg}`);
    }
    if (data.result && data.result.length > 0 && data.result[0].id) {
      return {
        id: data.result[0].id,
        accountId: data.result[0].account?.id,
      };
    }
  }
  return null;
}

export async function findZoneId(domain: string, auth: CloudflareAuth): Promise<string> {
  const info = await findZoneInfo(domain, auth);
  return info?.id || '';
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

export function normalizeTunnelCnameTarget(raw: string): string {
  const stripped = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0]
    .replace(/\.+$/, '');
  if (!stripped) return '';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(stripped)) {
    return `${stripped}.cfargotunnel.com`;
  }
  return stripped;
}

export function extractTunnelUuidFromCname(target: string): string | null {
  const normalized = normalizeTunnelCnameTarget(target);
  const match = normalized.match(
    /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:fed-)?cfargotunnel\.com$/
  );
  return match ? match[1] : null;
}

export function isCloudflareTunnelCnameTarget(target: string): boolean {
  const clean = normalizeTunnelCnameTarget(target);
  return /\.(?:fed-)?cfargotunnel\.com$/.test(clean);
}

export async function verifyCloudflareTunnelTarget(
  tunnelCname: string,
  zoneAccountId: string | undefined,
  configAccountId: string | undefined,
  auth: CloudflareAuth,
  fetcher: typeof fetch = fetch
): Promise<void> {
  const normalizedTarget = normalizeTunnelCnameTarget(tunnelCname);
  if (!normalizedTarget) {
    throw new Error('Tunnel CNAME Target di menu Admin kosong atau tidak valid.');
  }

  const tunnelUuid = extractTunnelUuidFromCname(normalizedTarget);
  if (!tunnelUuid) {
    return;
  }

  if (configAccountId && zoneAccountId && configAccountId !== zoneAccountId) {
    throw new Error(
      'Tunnel Token dan domain root berada di akun Cloudflare yang berbeda. Gunakan Tunnel dari akun Cloudflare yang sama dengan domain agar tidak terjadi Error 1016.'
    );
  }

  const checkAccountId = zoneAccountId || configAccountId;
  if (!checkAccountId) return;

  try {
    const res = await fetcher(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(checkAccountId)}/cfd_tunnel/${encodeURIComponent(tunnelUuid)}`,
      { headers: auth.headers }
    );
    if (res.status === 404) {
      throw new Error(
        `Cloudflare Tunnel (${tunnelUuid}) tidak ditemukan di akun Cloudflare pemilik domain ini. Periksa Tunnel CNAME Target / Tunnel Token di menu Admin agar tidak terjadi Error 1016.`
      );
    }
    if (res.ok) {
      const data = (await res.json()) as {
        success?: boolean;
        result?: { deleted_at?: string | null; status?: string };
      };
      if (data.result?.deleted_at) {
        throw new Error(
          `Cloudflare Tunnel (${tunnelUuid}) sudah dihapus di dashboard Cloudflare. Buat atau pasang Tunnel Token baru di menu Admin.`
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && /Error 1016|sudah dihapus|tidak ditemukan/i.test(err.message)) {
      throw err;
    }
    // Ignore transient network errors or 401/403 from tokens without Account Tunnel Read permission
  }
}

export async function createCloudflareCname(
  zoneId: string,
  domain: string,
  cnameTarget: string,
  auth: CloudflareAuth,
  fetcher: typeof fetch = fetch
): Promise<string> {
  const normalizedTarget = normalizeTunnelCnameTarget(cnameTarget);
  if (!normalizedTarget) {
    throw new Error('Tunnel CNAME Target tidak valid.');
  }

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
  const conflictMsg = classifyExistingDnsConflict(existingData.result || [], domain, normalizedTarget);
  if (conflictMsg) {
    throw new Error(conflictMsg);
  }

  // Cloudflare Tunnel endpoints (*.cfargotunnel.com) only resolve inside Cloudflare's edge proxy (proxied: true);
  // non-tunnel CNAME targets keep proxy disabled (proxied: false).
  const shouldProxy = isCloudflareTunnelCnameTarget(normalizedTarget);

  const res = await fetcher(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records`, {
    method: 'POST',
    headers: auth.headers,
    body: JSON.stringify({
      type: 'CNAME',
      name: domain,
      content: normalizedTarget,
      ttl: 1,
      proxied: shouldProxy,
    }),
  });
  const data = (await res.json()) as {
    success?: boolean;
    result?: { id: string; proxied?: boolean };
    errors?: Array<{ code?: number; message: string }>;
  };
  if (res.ok && data.success && data.result?.id) {
    if (shouldProxy && data.result.proxied === false) {
      await fetcher(
        `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(data.result.id)}`,
        {
          method: 'PATCH',
          headers: auth.headers,
          body: JSON.stringify({ proxied: true }),
        }
      ).catch(() => {});
    }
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

export async function ensureZoneSslAndProtocolBestEffort(
  zoneId: string,
  auth: CloudflareAuth,
  fetcher: typeof fetch = fetch
): Promise<void> {
  if (!zoneId) return;
  await disableZoneHttp3BestEffort(zoneId, auth, fetcher);

  // Ensure Universal SSL is enabled so subdomains don't fail TLS handshake with ERR_CONNECTION_CLOSED
  try {
    const univRes = await fetcher(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/ssl/universal/settings`,
      { headers: auth.headers }
    );
    if (univRes.ok) {
      const univData = (await univRes.json()) as { result?: { enabled?: boolean } };
      if (univData.result && univData.result.enabled === false) {
        await fetcher(
          `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/ssl/universal/settings`,
          {
            method: 'PATCH',
            headers: auth.headers,
            body: JSON.stringify({ enabled: true }),
          }
        ).catch(() => {});
      }
    }
  } catch {
    // ignore permission/network failures
  }

  // If SSL mode is literally 'off', switch to 'full' so HTTPS works over Cloudflare Tunnel
  try {
    const sslRes = await fetcher(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/settings/ssl`,
      { headers: auth.headers }
    );
    if (sslRes.ok) {
      const sslData = (await sslRes.json()) as { result?: { value?: string } };
      if (sslData.result?.value === 'off') {
        await fetcher(
          `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/settings/ssl`,
          {
            method: 'PATCH',
            headers: auth.headers,
            body: JSON.stringify({ value: 'full' }),
          }
        ).catch(() => {});
      }
    }
  } catch {
    // ignore permission/network failures
  }
}

export interface CloudflareDiagnosticItem {
  scope: string;
  status: 'ok' | 'warning' | 'error';
  detail: string;
}

export async function diagnoseCloudflareSetup(
  cf: CloudflareConfigRecord,
  domains: DomainRecord[],
  auth: CloudflareAuth,
  fetcher: typeof fetch = fetch
): Promise<CloudflareDiagnosticItem[]> {
  const items: CloudflareDiagnosticItem[] = [];
  const normalizedTarget = normalizeTunnelCnameTarget(cf.tunnel_cname || '');
  const targetUuid = extractTunnelUuidFromCname(normalizedTarget);

  if (!normalizedTarget) {
    items.push({
      scope: 'Tunnel CNAME',
      status: 'error',
      detail: 'Tunnel CNAME Target belum diisi.',
    });
  } else {
    items.push({
      scope: 'Tunnel CNAME',
      status: 'ok',
      detail: `Target aktif: ${normalizedTarget}`,
    });
  }

  let tunnelAccountId = cf.account_id || '';
  let tunnelId = cf.tunnel_id || targetUuid || '';
  const remoteTarget = await resolveAccountAndTunnelIds(cf, auth);
  if (remoteTarget) {
    tunnelAccountId = remoteTarget.accountId;
    tunnelId = remoteTarget.tunnelId;
  }

  let remoteIngressHostnames = new Set<string>();

  if (tunnelAccountId && tunnelId) {
    try {
      const tRes = await fetcher(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(tunnelAccountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}`,
        { headers: auth.headers }
      );
      if (tRes.status === 404) {
        items.push({
          scope: 'Cloudflare Tunnel',
          status: 'error',
          detail: `Tunnel ${tunnelId} tidak ditemukan (atau sudah dihapus). Penyebab utama Error 1016.`,
        });
      } else if (tRes.ok) {
        const tData = (await tRes.json()) as {
          result?: { name?: string; status?: string; deleted_at?: string | null };
        };
        const tStatus = tData.result?.status || 'unknown';
        if (tData.result?.deleted_at) {
          items.push({
            scope: 'Cloudflare Tunnel',
            status: 'error',
            detail: `Tunnel ${tunnelId} sudah dihapus di Cloudflare (Error 1016).`,
          });
        } else if (tStatus === 'healthy' || tStatus === 'degraded') {
          items.push({
            scope: 'Cloudflare Tunnel',
            status: 'ok',
            detail: `Tunnel "${tData.result?.name || tunnelId}" terhubung (${tStatus}).`,
          });
        } else {
          items.push({
            scope: 'Cloudflare Tunnel',
            status: 'warning',
            detail: `Tunnel "${tData.result?.name || tunnelId}" status: ${tStatus}. Pastikan service cloudflared aktif di VPS.`,
          });
        }

        if (targetUuid && targetUuid !== tunnelId) {
          items.push({
            scope: 'Sinkronisasi Tunnel',
            status: 'error',
            detail: `Tunnel CNAME (${targetUuid}) tidak sama dengan Tunnel Token (${tunnelId}). Simpan ulang konfigurasi Admin.`,
          });
        }

        const cfgRes = await fetcher(
          `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(tunnelAccountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
          { headers: auth.headers }
        );
        if (cfgRes.ok) {
          const cfgData = (await cfgRes.json()) as {
            result?: { config?: { ingress?: RemoteIngressRule[] } };
          };
          for (const r of cfgData.result?.config?.ingress || []) {
            if (r.hostname) remoteIngressHostnames.add(r.hostname.toLowerCase());
          }
        }
      } else {
        items.push({
          scope: 'Cloudflare Tunnel',
          status: 'warning',
          detail: `Tidak dapat membaca detail tunnel (HTTP ${tRes.status}). Pastikan API Key/Token punya izin Account Cloudflare Tunnel.`,
        });
      }
    } catch (err) {
      items.push({
        scope: 'Cloudflare Tunnel',
        status: 'warning',
        detail: err instanceof Error ? err.message : 'Gagal memeriksa status tunnel.',
      });
    }
  } else {
    items.push({
      scope: 'Cloudflare Tunnel',
      status: 'warning',
      detail: 'Tunnel Token / Account ID tidak terdeteksi — panel memakai config lokal (/etc/cloudflared/config.yml) jika tersedia.',
    });
  }

  const zoneIdByRoot = new Map<string, string>();

  for (const root of cf.root_domains || []) {
    try {
      const zInfo = await findZoneInfo(root, auth, fetcher);
      if (!zInfo) {
        items.push({
          scope: `Root: ${root}`,
          status: 'error',
          detail: `Zone ${root} tidak ditemukan di akun Cloudflare.`,
        });
        continue;
      }
      zoneIdByRoot.set(root, zInfo.id);

      if (tunnelAccountId && zInfo.accountId && tunnelAccountId !== zInfo.accountId) {
        items.push({
          scope: `Root: ${root}`,
          status: 'error',
          detail: `Akun Cloudflare zone (${zInfo.accountId}) berbeda dengan akun Tunnel (${tunnelAccountId}). Ini menyebabkan Error 1016.`,
        });
      }

      const [sslRes, univRes, packRes, h3Res] = await Promise.all([
        fetcher(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zInfo.id)}/settings/ssl`, {
          headers: auth.headers,
        }).catch(() => null),
        fetcher(
          `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zInfo.id)}/ssl/universal/settings`,
          { headers: auth.headers }
        ).catch(() => null),
        fetcher(
          `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zInfo.id)}/ssl/certificate_packs?status=all`,
          { headers: auth.headers }
        ).catch(() => null),
        fetcher(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zInfo.id)}/settings/http3`, {
          headers: auth.headers,
        }).catch(() => null),
      ]);

      const issues: string[] = [];
      let hasError = false;

      if (sslRes?.ok) {
        const sslJson = (await sslRes.json()) as { result?: { value?: string } };
        const mode = sslJson.result?.value || 'unknown';
        if (mode === 'off') {
          hasError = true;
          issues.push('SSL/TLS mode = off (aktifkan Full di Cloudflare agar HTTPS tidak ERR_CONNECTION_CLOSED)');
        }
      }

      if (univRes?.ok) {
        const univJson = (await univRes.json()) as { result?: { enabled?: boolean } };
        if (univJson.result?.enabled === false) {
          hasError = true;
          issues.push('Universal SSL mati (aktifkan agar subdomain mendapat sertifikat HTTPS)');
        }
      }

      if (packRes?.ok) {
        const packJson = (await packRes.json()) as {
          result?: Array<{ type?: string; status?: string; hosts?: string[] }>;
        };
        const packs = packJson.result || [];
        const activePack = packs.find((p) => p.status === 'active');
        if (!activePack) {
          const statuses = packs.map((p) => p.status).filter(Boolean).join(', ') || 'belum ada';
          hasError = true;
          issues.push(`Sertifikat SSL Edge belum aktif (${statuses}) — menyebabkan ERR_CONNECTION_CLOSED saat akses HTTPS`);
        }
      }

      if (h3Res?.ok) {
        const h3Json = (await h3Res.json()) as { result?: { value?: string } };
        if (h3Json.result?.value === 'on') {
          issues.push('HTTP/3 (QUIC) masih aktif (bisa memicu ERR_QUIC_PROTOCOL_ERROR di ISP Indonesia)');
        }
      }

      if (issues.length > 0) {
        items.push({
          scope: `Root: ${root}`,
          status: hasError ? 'error' : 'warning',
          detail: issues.join('; '),
        });
      } else {
        items.push({
          scope: `Root: ${root}`,
          status: 'ok',
          detail: 'Zone, Universal SSL aktif, SSL mode valid, dan HTTP/3 nonaktif.',
        });
      }
    } catch (err) {
      items.push({
        scope: `Root: ${root}`,
        status: 'error',
        detail: err instanceof Error ? err.message : 'Gagal memeriksa zone Cloudflare.',
      });
    }
  }

  for (const dom of domains) {
    const zId = dom.zone_id || (dom.root_domain ? zoneIdByRoot.get(dom.root_domain) : undefined) || '';
    if (!zId) continue;
    try {
      const dnsRes = await fetcher(
        `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zId)}/dns_records?name=${encodeURIComponent(dom.domain)}`,
        { headers: auth.headers }
      );
      if (!dnsRes.ok) continue;
      const dnsData = (await dnsRes.json()) as { result?: CloudflareDnsRecordSummary[] };
      const cnames = (dnsData.result || []).filter((r) => r.type.toUpperCase() === 'CNAME');
      if (cnames.length === 0) {
        items.push({
          scope: dom.domain,
          status: 'error',
          detail: 'DNS CNAME tidak ditemukan di Cloudflare. Hapus dan buat ulang subdomain.',
        });
        continue;
      }
      const rec = cnames[0];
      const recTarget = (rec.content || '').trim().toLowerCase().replace(/\.$/, '');
      const problems: string[] = [];
      if (normalizedTarget && recTarget !== normalizedTarget) {
        problems.push(`Target CNAME (${recTarget}) berbeda dari Tunnel aktif (${normalizedTarget}) -> Error 1016`);
      }
      if (isCloudflareTunnelCnameTarget(recTarget) && rec.proxied === false) {
        problems.push('Proxy Cloudflare mati (DNS only) pada target .cfargotunnel.com -> Error 1016');
      }
      if (remoteIngressHostnames.size > 0 && !remoteIngressHostnames.has(dom.domain.toLowerCase())) {
        problems.push('Rute hostname belum ada di konfigurasi Cloudflare Tunnel');
      }
      items.push({
        scope: dom.domain,
        status: problems.length > 0 ? 'error' : 'ok',
        detail:
          problems.length > 0
            ? problems.join('; ')
            : `DNS CNAME (${rec.proxied ? 'Proxied' : 'DNS-only'}) & rute tunnel aktif ke ${dom.allocation}.`,
      });
    } catch {
      // ignore per-domain lookup failure
    }
  }

  return items;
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
