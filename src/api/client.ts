export interface PanelUser {
  id: string;
  email: string;
  rootAdmin: boolean;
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

export interface DockerImageOption {
  id: string;
  label: string;
  runtime: 'node' | 'static';
  spaMode?: boolean;
  defaultCommand: string;
}

export interface ServerStartupResponse {
  runtime: 'static' | 'node';
  startup: ServerStartupConfig;
  resolvedCommand: string;
  dockerImages: DockerImageOption[];
}

export interface VpsServer {
  uuid: string;
  name: string;
  ownerId: string;
  ownerEmail?: string;
  runtime: 'static' | 'node';
  entryFile: string;
  startup?: ServerStartupConfig;
  resolvedStartupCommand?: string;
  allocations: ServerAllocation[];
  status: 'running' | 'stopped';
  createdAt: string;
  isRunning?: boolean;
  phase?: 'stopped' | 'installing' | 'building' | 'starting' | 'running' | 'crashed';
  uptimeSeconds?: number;
  fileCount?: number;
  totalBytes?: number;
  domainCount?: number;
  logs?: string[];
}

export interface DomainItem {
  id: number;
  server_uuid: string;
  domain: string;
  root_domain?: string;
  allocation: string;
  status: string;
  tunnel_mode?: string;
}

export interface DomainsListResponse {
  domains: DomainItem[];
  rootDomains: string[];
}

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  modifiedAt: string;
  editable: boolean;
  isArchive?: boolean;
  mode?: string;
}

export interface AdminConfigResponse {
  cf_email: string;
  tunnel_cname: string;
  root_domains?: string[];
  has_api_key?: boolean;
  has_tunnel_token?: boolean;
  account_id?: string;
  tunnel_id?: string;
}

export interface AuthStatusResponse {
  initialized: boolean;
  envPasscodeConfigured: boolean;
  canRegister?: boolean;
  clientCountry?: string | null;
  user: PanelUser | null;
}

export interface AdminUserSummary {
  id: string;
  email: string;
  rootAdmin: boolean;
  registeredIp: string | null;
  createdAt: string;
  serverCount: number;
  domainCount: number;
}

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

let inMemoryToken: string | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryToken;
}

export async function apiRequest<T>(
  url: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('X-Requested-With', 'cmnty-panel');
  if (inMemoryToken) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...options,
    credentials: 'include',
    headers,
  });

  const rawText = await res.text();
  let data: Record<string, unknown> | null = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const errMsg =
      data && typeof data.error === 'string'
        ? data.error
        : data && typeof data.message === 'string'
        ? data.message
        : `Request failed (${res.status})`;
    const errCode = data && typeof data.code === 'string' ? data.code : undefined;
    throw new ApiError(errMsg, res.status, errCode);
  }
  return data as T;
}
