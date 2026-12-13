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

export interface VpsServer {
  uuid: string;
  name: string;
  ownerId: string;
  runtime: 'static' | 'node';
  entryFile: string;
  allocations: ServerAllocation[];
  status: 'running' | 'stopped';
  createdAt: string;
  isRunning?: boolean;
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
  allocation: string;
  status: string;
  tunnel_mode?: string;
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
  has_api_key?: boolean;
  has_tunnel_token?: boolean;
  account_id?: string;
  tunnel_id?: string;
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
  if (inMemoryToken) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...options,
    headers,
  });

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : null;

  if (!res.ok) {
    const message = (data && (data.error || data.message)) || `Request failed (${res.status})`;
    throw new Error(message);
  }
  return data as T;
}
