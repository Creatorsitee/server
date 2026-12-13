import type { IncomingHttpHeaders } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Request } from 'express';

export type DdosTier = 'auth' | 'heavy' | 'api' | 'hosted' | 'general';

export interface DdosTierRule {
  windowMs: number;
  maxRequests: number;
  banThresholdStrikes: number;
  banDurationMs: number;
  maxBanDurationMs: number;
}

export const DEFAULT_DDOS_TIER_RULES: Record<DdosTier, DdosTierRule> = {
  auth: {
    windowMs: 60_000,
    maxRequests: 20,
    banThresholdStrikes: 3,
    banDurationMs: 180_000,
    maxBanDurationMs: 900_000,
  },
  heavy: {
    windowMs: 60_000,
    maxRequests: 40,
    banThresholdStrikes: 3,
    banDurationMs: 120_000,
    maxBanDurationMs: 600_000,
  },
  api: {
    windowMs: 10_000,
    maxRequests: 160,
    banThresholdStrikes: 3,
    banDurationMs: 120_000,
    maxBanDurationMs: 600_000,
  },
  hosted: {
    windowMs: 10_000,
    maxRequests: 140,
    banThresholdStrikes: 3,
    banDurationMs: 120_000,
    maxBanDurationMs: 600_000,
  },
  general: {
    windowMs: 10_000,
    maxRequests: 420,
    banThresholdStrikes: 4,
    banDurationMs: 90_000,
    maxBanDurationMs: 300_000,
  },
};

export interface DdosGuardOptions {
  rules?: Partial<Record<DdosTier, DdosTierRule>>;
  maxTrackedBuckets?: number;
  maxBannedIps?: number;
  maxInFlightPerIp?: number;
  maxGlobalInFlight?: number;
}

export interface DdosDecision {
  allowed: boolean;
  statusCode: 200 | 429 | 503;
  reason?: 'banned' | 'rate_limited' | 'concurrency_ip' | 'concurrency_global';
  retryAfterSeconds: number;
  remaining: number;
  bannedUntil?: number;
}

interface RateBucket {
  count: number;
  windowStart: number;
  lastSeen: number;
}

interface StrikeRecord {
  strikes: number;
  lastStrikeAt: number;
  banCount: number;
}

interface BanRecord {
  expiresAt: number;
  reason: string;
}

const STRIKE_DECAY_MS = 120_000;

const ATTACK_TOOL_UA_PATTERN = /\b(slowhttptest|goldeneye|xerxes|torshammer|pyloris|ddosim|hulk|loic|hoic)\b/i;
const LOAD_TEST_UA_PATTERN = /\b(wrk|siege|hey\/|apachebench|locust|vegeta|k6\/|masscan|zgrab)\b/i;

export function isAttackToolUserAgent(userAgent: string | undefined): boolean {
  if (!userAgent) return false;
  return ATTACK_TOOL_UA_PATTERN.test(userAgent);
}

export function isBotFloodCandidate(userAgent: string | undefined, accept: string | undefined): boolean {
  const ua = (userAgent || '').trim();
  if (!ua) return true;
  if (LOAD_TEST_UA_PATTERN.test(ua)) return true;
  if (!accept && ua.length < 12) return true;
  return false;
}

export function hasMalformedHttpHeaders(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>
): string | null {
  const cl = headers['content-length'];
  if (Array.isArray(cl)) {
    return 'duplicate_content_length';
  }
  if (typeof cl === 'string' && cl.trim() !== '') {
    if (!/^\d+$/.test(cl.trim())) {
      return 'invalid_content_length';
    }
  }
  const ua = headers['user-agent'];
  if (typeof ua === 'string' && ua.length > 1024) {
    return 'oversized_user_agent';
  }
  return null;
}

export function classifyRequestTier(method: string, reqPath: string, isHostedVhost = false): DdosTier {
  if (isHostedVhost) {
    return 'hosted';
  }
  const cleanPath = (reqPath || '/').split('?')[0].toLowerCase();
  if (
    cleanPath === '/api/auth/login' ||
    cleanPath === '/api/auth/register' ||
    cleanPath === '/api/auth/setup'
  ) {
    return 'auth';
  }
  if (
    cleanPath.includes('/files/upload') ||
    cleanPath.includes('/files/compress') ||
    cleanPath.includes('/files/decompress') ||
    cleanPath.includes('/files/delete') ||
    cleanPath.endsWith('/power') ||
    cleanPath.includes('/webdomains/diagnose') ||
    (method !== 'GET' && cleanPath.includes('/webdomains/')) ||
    (method === 'POST' && cleanPath === '/api/servers')
  ) {
    return 'heavy';
  }
  if (cleanPath.startsWith('/api/')) {
    return 'api';
  }
  return 'general';
}

export function isStaticPanelAssetPath(reqPath: string): boolean {
  const clean = (reqPath || '/').split('?')[0].toLowerCase();
  return (
    clean.startsWith('/assets/') ||
    clean.startsWith('/@') ||
    clean.startsWith('/src/') ||
    clean.startsWith('/node_modules/') ||
    /\.(css|js|mjs|ts|tsx|map|png|jpg|jpeg|webp|svg|ico|woff2?|ttf)$/.test(clean)
  );
}

export class DdosGuard {
  private readonly rules: Record<DdosTier, DdosTierRule>;
  private readonly maxTrackedBuckets: number;
  private readonly maxBannedIps: number;
  private readonly maxInFlightPerIp: number;
  private readonly maxGlobalInFlight: number;

  private readonly buckets = new Map<string, RateBucket>();
  private readonly strikes = new Map<string, StrikeRecord>();
  private readonly bans = new Map<string, BanRecord>();
  private readonly inFlightByIp = new Map<string, number>();
  private globalInFlight = 0;

  constructor(options: DdosGuardOptions = {}) {
    this.rules = {
      ...DEFAULT_DDOS_TIER_RULES,
      ...(options.rules || {}),
    };
    this.maxTrackedBuckets = options.maxTrackedBuckets ?? 20_000;
    this.maxBannedIps = options.maxBannedIps ?? 20_000;
    this.maxInFlightPerIp = options.maxInFlightPerIp ?? 45;
    this.maxGlobalInFlight = options.maxGlobalInFlight ?? 1200;
  }

  private evictOldestIfNeeded<K, V>(map: Map<K, V>, maxSize: number): void {
    if (map.size < maxSize) return;
    const toRemove = Math.max(1, Math.floor(maxSize * 0.1));
    let removed = 0;
    for (const key of map.keys()) {
      map.delete(key);
      removed += 1;
      if (removed >= toRemove) break;
    }
  }

  public isBanned(ip: string, now = Date.now()): BanRecord | null {
    if (!ip) return null;
    const record = this.bans.get(ip);
    if (!record) return null;
    if (record.expiresAt <= now) {
      this.bans.delete(ip);
      return null;
    }
    return record;
  }

  public banIp(ip: string, durationMs: number, reason: string, now = Date.now()): number {
    const expiresAt = now + Math.max(1000, durationMs);
    this.evictOldestIfNeeded(this.bans, this.maxBannedIps);
    this.bans.set(ip || 'unknown', { expiresAt, reason });
    return expiresAt;
  }

  public checkRateLimit(
    ip: string,
    tier: DdosTier,
    now = Date.now(),
    options: { allowAutoBan?: boolean } = {}
  ): DdosDecision {
    const cleanIp = ip || 'unknown';
    const activeBan = this.isBanned(cleanIp, now);
    if (activeBan) {
      const retryAfterSeconds = Math.max(1, Math.ceil((activeBan.expiresAt - now) / 1000));
      return {
        allowed: false,
        statusCode: 429,
        reason: 'banned',
        retryAfterSeconds,
        remaining: 0,
        bannedUntil: activeBan.expiresAt,
      };
    }

    const rule = this.rules[tier] || this.rules.general;
    const bucketKey = `${tier}:${cleanIp}`;
    let bucket = this.buckets.get(bucketKey);

    if (!bucket || now - bucket.windowStart >= rule.windowMs) {
      this.evictOldestIfNeeded(this.buckets, this.maxTrackedBuckets);
      bucket = {
        count: 1,
        windowStart: now,
        lastSeen: now,
      };
      this.buckets.set(bucketKey, bucket);
      return {
        allowed: true,
        statusCode: 200,
        retryAfterSeconds: 0,
        remaining: Math.max(0, rule.maxRequests - 1),
      };
    }

    bucket.lastSeen = now;
    this.buckets.delete(bucketKey);
    this.buckets.set(bucketKey, bucket);

    if (bucket.count >= rule.maxRequests) {
      const windowRetry = Math.max(1, Math.ceil((bucket.windowStart + rule.windowMs - now) / 1000));
      const allowAutoBan = options.allowAutoBan !== false;

      if (allowAutoBan) {
        let strike = this.strikes.get(cleanIp);
        if (!strike || now - strike.lastStrikeAt > STRIKE_DECAY_MS) {
          this.evictOldestIfNeeded(this.strikes, this.maxTrackedBuckets);
          strike = { strikes: 1, lastStrikeAt: now, banCount: strike?.banCount || 0 };
        } else {
          strike.strikes += 1;
          strike.lastStrikeAt = now;
        }
        this.strikes.set(cleanIp, strike);

        if (strike.strikes >= rule.banThresholdStrikes) {
          strike.strikes = 0;
          strike.banCount += 1;
          const multiplier = Math.min(4, Math.pow(2, strike.banCount - 1));
          const banMs = Math.min(rule.maxBanDurationMs, rule.banDurationMs * multiplier);
          const expiresAt = this.banIp(cleanIp, banMs, `Auto-banned after repeated ${tier} flood`, now);
          return {
            allowed: false,
            statusCode: 429,
            reason: 'banned',
            retryAfterSeconds: Math.max(1, Math.ceil(banMs / 1000)),
            remaining: 0,
            bannedUntil: expiresAt,
          };
        }
      }

      return {
        allowed: false,
        statusCode: 429,
        reason: 'rate_limited',
        retryAfterSeconds: windowRetry,
        remaining: 0,
      };
    }

    bucket.count += 1;
    return {
      allowed: true,
      statusCode: 200,
      retryAfterSeconds: 0,
      remaining: Math.max(0, rule.maxRequests - bucket.count),
    };
  }

  public tryAcquireInFlight(
    ip: string
  ): { allowed: boolean; reason?: 'concurrency_ip' | 'concurrency_global'; release: () => void } {
    if (this.globalInFlight >= this.maxGlobalInFlight) {
      return { allowed: false, reason: 'concurrency_global', release: () => {} };
    }
    const cleanIp = ip || 'unknown';
    const currentIpCount = this.inFlightByIp.get(cleanIp) || 0;
    if (currentIpCount >= this.maxInFlightPerIp) {
      return { allowed: false, reason: 'concurrency_ip', release: () => {} };
    }

    this.globalInFlight += 1;
    this.inFlightByIp.set(cleanIp, currentIpCount + 1);

    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        this.globalInFlight = Math.max(0, this.globalInFlight - 1);
        const cur = this.inFlightByIp.get(cleanIp) || 0;
        if (cur <= 1) {
          this.inFlightByIp.delete(cleanIp);
        } else {
          this.inFlightByIp.set(cleanIp, cur - 1);
        }
      },
    };
  }

  public pruneExpired(now = Date.now()): void {
    for (const [ip, ban] of this.bans.entries()) {
      if (ban.expiresAt <= now) {
        this.bans.delete(ip);
      }
    }
    for (const [key, bucket] of this.buckets.entries()) {
      if (now - bucket.lastSeen > 120_000) {
        this.buckets.delete(key);
      }
    }
    for (const [ip, strike] of this.strikes.entries()) {
      if (now - strike.lastStrikeAt > STRIKE_DECAY_MS * 3) {
        this.strikes.delete(ip);
      }
    }
  }

  public getStats(): {
    trackedBuckets: number;
    bannedIps: number;
    globalInFlight: number;
  } {
    return {
      trackedBuckets: this.buckets.size,
      bannedIps: this.bans.size,
      globalInFlight: this.globalInFlight,
    };
  }
}

export interface PerServerDdosOptions {
  perIpWindowMs?: number;
  perIpMaxNormal?: number;
  perIpMaxSurge?: number;
  serverWindowMs?: number;
  serverMaxRequests?: number;
  surgeTriggerRequests?: number;
  surgeStrikeThreshold?: number;
  surgeDurationMs?: number;
  banThresholdStrikes?: number;
  banDurationMs?: number;
  maxBanDurationMs?: number;
  maxInFlightPerServer?: number;
  maxInFlightPerIpNormal?: number;
  maxInFlightPerIpSurge?: number;
  maxServers?: number;
  maxTrackedBuckets?: number;
}

export interface ServerDdosDecision {
  allowed: boolean;
  statusCode: 200 | 429 | 503;
  reason?:
    | 'banned'
    | 'attack_tool'
    | 'surge_bot_filtered'
    | 'server_ip_rate_limited'
    | 'server_quota_exceeded'
    | 'server_concurrency'
    | 'server_ip_concurrency';
  retryAfterSeconds: number;
  inSurgeMode: boolean;
}

interface ServerTrafficState {
  windowStart: number;
  requestCount: number;
  surgeUntil: number;
  recentRateHits: number;
  lastRateHitAt: number;
  inFlight: number;
  lastSeen: number;
}

export class PerServerDdosGuard {
  private readonly perIpWindowMs: number;
  private readonly perIpMaxNormal: number;
  private readonly perIpMaxSurge: number;
  private readonly serverWindowMs: number;
  private readonly serverMaxRequests: number;
  private readonly surgeTriggerRequests: number;
  private readonly surgeStrikeThreshold: number;
  private readonly surgeDurationMs: number;
  private readonly banThresholdStrikes: number;
  private readonly banDurationMs: number;
  private readonly maxBanDurationMs: number;
  private readonly maxInFlightPerServer: number;
  private readonly maxInFlightPerIpNormal: number;
  private readonly maxInFlightPerIpSurge: number;
  private readonly maxServers: number;
  private readonly maxTrackedBuckets: number;

  private readonly servers = new Map<string, ServerTrafficState>();
  private readonly serverIpBuckets = new Map<string, RateBucket>();
  private readonly serverIpStrikes = new Map<string, StrikeRecord>();
  private readonly bans = new Map<string, BanRecord>();
  private readonly serverIpInFlight = new Map<string, number>();

  constructor(options: PerServerDdosOptions = {}) {
    this.perIpWindowMs = options.perIpWindowMs ?? 10_000;
    this.perIpMaxNormal = options.perIpMaxNormal ?? 120;
    this.perIpMaxSurge = options.perIpMaxSurge ?? 35;
    this.serverWindowMs = options.serverWindowMs ?? 10_000;
    this.serverMaxRequests = options.serverMaxRequests ?? 650;
    this.surgeTriggerRequests = options.surgeTriggerRequests ?? 450;
    this.surgeStrikeThreshold = options.surgeStrikeThreshold ?? 5;
    this.surgeDurationMs = options.surgeDurationMs ?? 60_000;
    this.banThresholdStrikes = options.banThresholdStrikes ?? 3;
    this.banDurationMs = options.banDurationMs ?? 120_000;
    this.maxBanDurationMs = options.maxBanDurationMs ?? 600_000;
    this.maxInFlightPerServer = options.maxInFlightPerServer ?? 120;
    this.maxInFlightPerIpNormal = options.maxInFlightPerIpNormal ?? 25;
    this.maxInFlightPerIpSurge = options.maxInFlightPerIpSurge ?? 10;
    this.maxServers = options.maxServers ?? 2000;
    this.maxTrackedBuckets = options.maxTrackedBuckets ?? 25_000;
  }

  private evictOldest<K, V>(map: Map<K, V>, maxSize: number): void {
    if (map.size < maxSize) return;
    const toRemove = Math.max(1, Math.floor(maxSize * 0.1));
    let count = 0;
    for (const k of map.keys()) {
      map.delete(k);
      count += 1;
      if (count >= toRemove) break;
    }
  }

  private getOrCreateServerState(serverUuid: string, now: number): ServerTrafficState {
    let st = this.servers.get(serverUuid);
    if (!st) {
      this.evictOldest(this.servers, this.maxServers);
      st = {
        windowStart: now,
        requestCount: 0,
        surgeUntil: 0,
        recentRateHits: 0,
        lastRateHitAt: 0,
        inFlight: 0,
        lastSeen: now,
      };
      this.servers.set(serverUuid, st);
    }
    st.lastSeen = now;
    return st;
  }

  public isServerInSurge(serverUuid: string, now = Date.now()): boolean {
    const st = this.servers.get(serverUuid);
    return Boolean(st && st.surgeUntil > now);
  }

  private recordServerStrike(st: ServerTrafficState, now: number): void {
    if (now - st.lastRateHitAt > 30_000) {
      st.recentRateHits = 1;
    } else {
      st.recentRateHits += 1;
    }
    st.lastRateHitAt = now;
    if (st.recentRateHits >= this.surgeStrikeThreshold) {
      st.surgeUntil = Math.max(st.surgeUntil, now + this.surgeDurationMs);
      st.recentRateHits = 0;
    }
  }

  public evaluateServerRequest(
    serverUuid: string,
    ip: string,
    meta: { userAgent?: string; accept?: string; allowAutoBan?: boolean } = {},
    now = Date.now()
  ): ServerDdosDecision {
    const cleanIp = ip || 'unknown';
    const st = this.getOrCreateServerState(serverUuid, now);
    const inSurgeMode = st.surgeUntil > now;

    // 1. Always drop known explicit DDoS tool user-agents
    if (isAttackToolUserAgent(meta.userAgent)) {
      if (meta.allowAutoBan !== false) {
        this.evictOldest(this.bans, this.maxTrackedBuckets);
        this.bans.set(`${serverUuid}:${cleanIp}`, {
          expiresAt: now + this.banDurationMs,
          reason: 'Blocked attack tool signature',
        });
      }
      return {
        allowed: false,
        statusCode: 429,
        reason: 'attack_tool',
        retryAfterSeconds: Math.ceil(this.banDurationMs / 1000),
        inSurgeMode,
      };
    }

    // 2. Check per-(server, IP) active ban
    const banKey = `${serverUuid}:${cleanIp}`;
    const activeBan = this.bans.get(banKey);
    if (activeBan) {
      if (activeBan.expiresAt > now) {
        return {
          allowed: false,
          statusCode: 429,
          reason: 'banned',
          retryAfterSeconds: Math.max(1, Math.ceil((activeBan.expiresAt - now) / 1000)),
          inSurgeMode,
        };
      }
      this.bans.delete(banKey);
    }

    // 3. During Surge Mode, block headless/empty-UA flood candidates immediately
    if (inSurgeMode && isBotFloodCandidate(meta.userAgent, meta.accept)) {
      return {
        allowed: false,
        statusCode: 429,
        reason: 'surge_bot_filtered',
        retryAfterSeconds: 10,
        inSurgeMode: true,
      };
    }

    // 4. Per-server aggregate request window & distributed flood surge trigger
    if (now - st.windowStart >= this.serverWindowMs) {
      st.windowStart = now;
      st.requestCount = 1;
    } else {
      st.requestCount += 1;
    }

    if (st.requestCount >= this.surgeTriggerRequests) {
      st.surgeUntil = Math.max(st.surgeUntil, now + this.surgeDurationMs);
    }
    const effectiveSurge = st.surgeUntil > now;

    if (st.requestCount > this.serverMaxRequests) {
      const retryAfter = Math.max(1, Math.ceil((st.windowStart + this.serverWindowMs - now) / 1000));
      return {
        allowed: false,
        statusCode: 503,
        reason: 'server_quota_exceeded',
        retryAfterSeconds: retryAfter,
        inSurgeMode: effectiveSurge,
      };
    }

    // 5. Per-(server, IP) rate limit with stricter cap in Surge Mode
    const maxForIp = effectiveSurge ? this.perIpMaxSurge : this.perIpMaxNormal;
    const bucketKey = `${serverUuid}:${cleanIp}`;
    let bucket = this.serverIpBuckets.get(bucketKey);
    if (!bucket || now - bucket.windowStart >= this.perIpWindowMs) {
      this.evictOldest(this.serverIpBuckets, this.maxTrackedBuckets);
      bucket = { count: 1, windowStart: now, lastSeen: now };
      this.serverIpBuckets.set(bucketKey, bucket);
      return {
        allowed: true,
        statusCode: 200,
        retryAfterSeconds: 0,
        inSurgeMode: effectiveSurge,
      };
    }

    bucket.lastSeen = now;
    this.serverIpBuckets.delete(bucketKey);
    this.serverIpBuckets.set(bucketKey, bucket);

    if (bucket.count >= maxForIp) {
      const retryAfter = Math.max(1, Math.ceil((bucket.windowStart + this.perIpWindowMs - now) / 1000));
      this.recordServerStrike(st, now);

      if (meta.allowAutoBan !== false) {
        let strike = this.serverIpStrikes.get(banKey);
        if (!strike || now - strike.lastStrikeAt > STRIKE_DECAY_MS) {
          this.evictOldest(this.serverIpStrikes, this.maxTrackedBuckets);
          strike = { strikes: 1, lastStrikeAt: now, banCount: strike?.banCount || 0 };
        } else {
          strike.strikes += 1;
          strike.lastStrikeAt = now;
        }
        this.serverIpStrikes.set(banKey, strike);

        if (strike.strikes >= this.banThresholdStrikes) {
          strike.strikes = 0;
          strike.banCount += 1;
          const multiplier = Math.min(4, Math.pow(2, strike.banCount - 1));
          const banMs = Math.min(this.maxBanDurationMs, this.banDurationMs * multiplier);
          this.evictOldest(this.bans, this.maxTrackedBuckets);
          this.bans.set(banKey, {
            expiresAt: now + banMs,
            reason: `Auto-banned on server ${serverUuid}`,
          });
          return {
            allowed: false,
            statusCode: 429,
            reason: 'banned',
            retryAfterSeconds: Math.max(1, Math.ceil(banMs / 1000)),
            inSurgeMode: st.surgeUntil > now,
          };
        }
      }

      return {
        allowed: false,
        statusCode: 429,
        reason: 'server_ip_rate_limited',
        retryAfterSeconds: retryAfter,
        inSurgeMode: st.surgeUntil > now,
      };
    }

    bucket.count += 1;
    return {
      allowed: true,
      statusCode: 200,
      retryAfterSeconds: 0,
      inSurgeMode: effectiveSurge,
    };
  }

  public tryAcquireServerInFlight(
    serverUuid: string,
    ip: string,
    now = Date.now()
  ): {
    allowed: boolean;
    reason?: 'server_concurrency' | 'server_ip_concurrency';
    release: () => void;
  } {
    const cleanIp = ip || 'unknown';
    const st = this.getOrCreateServerState(serverUuid, now);
    if (st.inFlight >= this.maxInFlightPerServer) {
      return { allowed: false, reason: 'server_concurrency', release: () => {} };
    }

    const ipCap = st.surgeUntil > now ? this.maxInFlightPerIpSurge : this.maxInFlightPerIpNormal;
    const ipKey = `${serverUuid}:${cleanIp}`;
    const currentIp = this.serverIpInFlight.get(ipKey) || 0;
    if (currentIp >= ipCap) {
      return { allowed: false, reason: 'server_ip_concurrency', release: () => {} };
    }

    st.inFlight += 1;
    this.serverIpInFlight.set(ipKey, currentIp + 1);

    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        st.inFlight = Math.max(0, st.inFlight - 1);
        const cur = this.serverIpInFlight.get(ipKey) || 0;
        if (cur <= 1) {
          this.serverIpInFlight.delete(ipKey);
        } else {
          this.serverIpInFlight.set(ipKey, cur - 1);
        }
      },
    };
  }

  public clearServer(serverUuid: string): void {
    this.servers.delete(serverUuid);
    const prefix = `${serverUuid}:`;
    for (const key of this.serverIpBuckets.keys()) {
      if (key.startsWith(prefix)) this.serverIpBuckets.delete(key);
    }
    for (const key of this.serverIpStrikes.keys()) {
      if (key.startsWith(prefix)) this.serverIpStrikes.delete(key);
    }
    for (const key of this.bans.keys()) {
      if (key.startsWith(prefix)) this.bans.delete(key);
    }
  }

  public pruneExpired(now = Date.now()): void {
    for (const [k, ban] of this.bans.entries()) {
      if (ban.expiresAt <= now) this.bans.delete(k);
    }
    for (const [k, b] of this.serverIpBuckets.entries()) {
      if (now - b.lastSeen > 120_000) this.serverIpBuckets.delete(k);
    }
    for (const [k, s] of this.serverIpStrikes.entries()) {
      if (now - s.lastStrikeAt > STRIKE_DECAY_MS * 3) this.serverIpStrikes.delete(k);
    }
    for (const [uuid, st] of this.servers.entries()) {
      if (st.inFlight === 0 && st.surgeUntil <= now && now - st.lastSeen > 600_000) {
        this.servers.delete(uuid);
      }
    }
  }

  public getServerStats(serverUuid: string, now = Date.now()): {
    inFlight: number;
    requestCount: number;
    inSurgeMode: boolean;
  } {
    const st = this.servers.get(serverUuid);
    if (!st) {
      return { inFlight: 0, requestCount: 0, inSurgeMode: false };
    }
    return {
      inFlight: st.inFlight,
      requestCount: now - st.windowStart >= this.serverWindowMs ? 0 : st.requestCount,
      inSurgeMode: st.surgeUntil > now,
    };
  }
}

export interface EventLoopLoadShedder {
  isOverloaded: () => boolean;
  getLagMs: () => number;
  stop: () => void;
}

export function createEventLoopLoadShedder(maxLagMs = 650): EventLoopLoadShedder {
  const histogram = monitorEventLoopDelay({ resolution: 50 });
  histogram.enable();

  let currentLagMs = 0;
  let overloadedUntil = 0;

  const timer = setInterval(() => {
    const p95Ms = histogram.percentile(95) / 1e6;
    currentLagMs = Number.isFinite(p95Ms) ? Math.round(p95Ms) : 0;
    histogram.reset();
    if (currentLagMs >= maxLagMs) {
      overloadedUntil = Date.now() + 2500;
    }
  }, 500);
  timer.unref();

  return {
    isOverloaded: () => Date.now() < overloadedUntil || currentLagMs >= maxLagMs,
    getLagMs: () => currentLagMs,
    stop: () => {
      clearInterval(timer);
      histogram.disable();
    },
  };
}

export function wantsJsonResponse(req: Pick<Request, 'path' | 'headers'>): boolean {
  const pathStr = req.path || '';
  const accept = String(req.headers?.accept || '');
  return pathStr.startsWith('/api/') || accept.includes('application/json');
}

export function renderDdosBlockedHtml(
  statusCode: 429 | 503,
  retryAfterSeconds: number,
  reason: string
): string {
  const title = statusCode === 503 ? 'Server Sibuk – Anti-DDoS Aktif' : 'Terlalu Banyak Permintaan';
  const headline = statusCode === 503 ? 'Perlindungan Beban Tinggi Aktif' : 'Permintaan Dibatasi (Anti-DDoS)';
  const body =
    statusCode === 503
      ? 'Server sedang menahan lonjakan trafik untuk mencegah gangguan layanan (502). Silakan coba muat ulang beberapa detik lagi.'
      : 'Terlalu banyak permintaan dari alamat IP Anda dalam waktu singkat. Akses sementara dibatasi untuk menjaga kestabilan server.';
  const safeReason = reason.replace(/[^a-z0-9_-]/gi, '');
  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} – cmnty</title>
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
    <h1>${headline}</h1>
    <p>${body}</p>
    <p>Coba kembali dalam <strong>${retryAfterSeconds} detik</strong>.</p>
    <div class="meta">HTTP ${statusCode} · Guard: ${safeReason || 'rate_limit'}</div>
  </main>
</body>
</html>`;
}
