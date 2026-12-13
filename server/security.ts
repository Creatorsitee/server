import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import type { PanelDatabase } from './store.ts';

export const ALLOWED_COUNTRIES = new Set(['ID', 'MY']);
const GEO_CACHE_TTL_MS = 1000 * 60 * 60 * 24;
const MAX_GEO_CACHE_SIZE = 10_000;
const MAX_INFLIGHT_GEO_LOOKUPS = 40;

interface GeoCacheEntry {
  country: string | null;
  expiresAt: number;
}

const geoCache = new Map<string, GeoCacheEntry>();
const pendingGeoLookups = new Map<string, Promise<string | null>>();

export function getGeoCacheSize(): number {
  return geoCache.size;
}

export function clearGeoCacheForTest(): void {
  geoCache.clear();
  pendingGeoLookups.clear();
}

function setGeoCacheBounded(ip: string, entry: GeoCacheEntry, maxSize = MAX_GEO_CACHE_SIZE): void {
  if (geoCache.has(ip)) {
    geoCache.delete(ip);
  } else if (geoCache.size >= maxSize) {
    const now = Date.now();
    for (const [k, v] of geoCache.entries()) {
      if (v.expiresAt <= now) {
        geoCache.delete(k);
      }
      if (geoCache.size < maxSize) break;
    }
    while (geoCache.size >= maxSize) {
      const oldestKey = geoCache.keys().next().value;
      if (oldestKey === undefined) break;
      geoCache.delete(oldestKey);
    }
  }
  geoCache.set(ip, entry);
}

export interface ClientRequestContext {
  ip: string;
  cfCountry: string | null;
  isLocalInternal: boolean;
}

export function normalizeIp(raw: string): string {
  let ip = (raw || '').trim();
  if (!ip) return '';

  // Remove bracketed IPv6 port: [::1]:1234 -> ::1
  if (ip.startsWith('[')) {
    const endBracket = ip.indexOf(']');
    if (endBracket > 0) {
      ip = ip.slice(1, endBracket);
    }
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
    // Remove IPv4 port: 1.2.3.4:5678 -> 1.2.3.4
    ip = ip.slice(0, ip.lastIndexOf(':'));
  }

  // Strip IPv6 zone index (%eth0)
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx > 0) {
    ip = ip.slice(0, zoneIdx);
  }

  ip = ip.toLowerCase();
  if (ip.startsWith('::ffff:')) {
    const v4Candidate = ip.slice(7);
    if (net.isIPv4(v4Candidate)) {
      return v4Candidate;
    }
  }
  return net.isIP(ip) ? ip : '';
}

export function isPrivateOrLoopbackIp(ip: string): boolean {
  const clean = normalizeIp(ip);
  if (!clean) return true;
  if (clean === '::1' || clean === 'localhost') return true;

  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    const [a, b] = parts;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 private
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / internal proxy
    if (a === 0) return true;
    return false;
  }

  // IPv6 ULA (fc00::/7) and link-local (fe80::/10)
  if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
    return true;
  }
  return false;
}

export function extractClientContext(
  req: Pick<IncomingMessage, 'socket' | 'headers'>
): ClientRequestContext {
  const socketIp = normalizeIp(req.socket?.remoteAddress || '');
  const trustedProxyHop = isPrivateOrLoopbackIp(socketIp);

  if (trustedProxyHop) {
    const cfConnecting = normalizeIp(String(req.headers['cf-connecting-ip'] || ''));
    const cfRay = String(req.headers['cf-ray'] || '').trim();
    if (cfConnecting && cfRay) {
      const rawCountry = String(req.headers['cf-ipcountry'] || '').trim().toUpperCase();
      const cfCountry = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : null;
      return {
        ip: cfConnecting,
        cfCountry,
        isLocalInternal: false,
      };
    }

    const xff = String(req.headers['x-forwarded-for'] || '');
    if (xff) {
      const candidates = xff
        .split(',')
        .map((part) => normalizeIp(part))
        .filter(Boolean);
      const firstPublic = candidates.find((ip) => !isPrivateOrLoopbackIp(ip));
      if (firstPublic) {
        return {
          ip: firstPublic,
          cfCountry: null,
          isLocalInternal: false,
        };
      }
      if (candidates.length > 0) {
        return {
          ip: candidates[0],
          cfCountry: null,
          isLocalInternal: true,
        };
      }
    }

    return {
      ip: socketIp || '127.0.0.1',
      cfCountry: null,
      isLocalInternal: true,
    };
  }

  // Direct public connection: ignore spoofable forwarding headers
  return {
    ip: socketIp,
    cfCountry: null,
    isLocalInternal: false,
  };
}

export async function resolveIpCountry(
  ip: string,
  cfCountryHint: string | null = null,
  fetcher: typeof fetch = fetch,
  maxCacheSize = MAX_GEO_CACHE_SIZE
): Promise<string | null> {
  if (cfCountryHint && /^[A-Z]{2}$/.test(cfCountryHint)) {
    return cfCountryHint;
  }

  const normalized = normalizeIp(ip);
  if (!normalized || isPrivateOrLoopbackIp(normalized)) {
    return 'LOCAL';
  }

  const cached = geoCache.get(normalized);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.country;
  }

  const inFlight = pendingGeoLookups.get(normalized);
  if (inFlight) {
    return inFlight;
  }

  if (pendingGeoLookups.size >= MAX_INFLIGHT_GEO_LOOKUPS) {
    return null;
  }

  const lookupPromise = (async () => {
    let detected: string | null = null;

    // Primary: api.country.is (fast, HTTPS, zero API key)
    try {
      const res = await fetcher(`https://api.country.is/${encodeURIComponent(normalized)}`, {
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const data = (await res.json()) as { country?: string };
        const code = typeof data.country === 'string' ? data.country.trim().toUpperCase() : '';
        if (/^[A-Z]{2}$/.test(code)) {
          detected = code;
        }
      }
    } catch {
      // try fallback
    }

    // Fallback: ipwho.is
    if (!detected) {
      try {
        const res = await fetcher(`https://ipwho.is/${encodeURIComponent(normalized)}`, {
          signal: AbortSignal.timeout(2500),
        });
        if (res.ok) {
          const data = (await res.json()) as { success?: boolean; country_code?: string };
          const code = typeof data.country_code === 'string' ? data.country_code.trim().toUpperCase() : '';
          if (data.success !== false && /^[A-Z]{2}$/.test(code)) {
            detected = code;
          }
        }
      } catch {
        // lookup failed
      }
    }

    setGeoCacheBounded(
      normalized,
      {
        country: detected,
        expiresAt: Date.now() + (detected ? GEO_CACHE_TTL_MS : 1000 * 60 * 5),
      },
      maxCacheSize
    );

    return detected;
  })().finally(() => {
    pendingGeoLookups.delete(normalized);
  });

  pendingGeoLookups.set(normalized, lookupPromise);
  return lookupPromise;
}

export function isGeoAccessAllowed(country: string | null, isLocalInternal: boolean): boolean {
  if (isLocalInternal) return true;
  if (!country) return false;
  return ALLOWED_COUNTRIES.has(country.toUpperCase());
}

export function hasIpRegisteredAccount(db: PanelDatabase, clientIp: string): boolean {
  const normalized = normalizeIp(clientIp);
  if (!normalized) return false;
  if ((db.registration_ips || []).some((ip) => normalizeIp(ip) === normalized)) {
    return true;
  }
  return db.users.some((u) => !u.rootAdmin && u.registeredIp && normalizeIp(u.registeredIp) === normalized);
}

export function recordIpRegistration(db: PanelDatabase, clientIp: string): void {
  const normalized = normalizeIp(clientIp);
  if (!normalized) return;
  const list = Array.isArray(db.registration_ips) ? db.registration_ips : [];
  if (!list.some((ip) => normalizeIp(ip) === normalized)) {
    list.push(normalized);
  }
  db.registration_ips = list;
}

export function renderGeoBlockedHtml(country: string | null): string {
  const safeCode = (country || 'UNKNOWN').replace(/[^A-Z0-9_-]/gi, '');
  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Akses Ditolak – cmnty</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #171717; color: #e5e5e5; min-height: 100vh; display: grid; place-items: center; padding: 16px; }
    main { max-width: 460px; width: 100%; background: #262626; border: 1px solid #404040; border-radius: 8px; padding: 28px; box-sizing: border-box; }
    h1 { margin: 0 0 10px; font-size: 20px; color: #ffffff; }
    p { margin: 0 0 12px; font-size: 14px; line-height: 1.6; color: #a3a3a3; }
    .meta { margin-top: 16px; padding-top: 14px; border-top: 1px solid #404040; font-size: 12px; font-family: ui-monospace, monospace; color: #737373; }
  </style>
</head>
<body>
  <main>
    <h1>Akses Regional Dibatasi</h1>
    <p>Layanan panel hosting ini hanya dapat diakses dari wilayah <strong>Indonesia (ID)</strong> dan <strong>Malaysia (MY)</strong>.</p>
    <p>Access to this hosting panel is restricted to Indonesia and Malaysia IP addresses only.</p>
    <div class="meta">HTTP 403 · Region: ${safeCode}</div>
  </main>
</body>
</html>`;
}
