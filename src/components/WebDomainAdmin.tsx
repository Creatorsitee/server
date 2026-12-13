import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Trash2, Users } from 'lucide-react';
import {
  apiRequest,
  type AdminConfigResponse,
  type AdminUserSummary,
  type PanelUser,
} from '../api/client';

interface WebDomainAdminProps {
  user: PanelUser;
  onUsersChanged?: () => void;
}

export default function WebDomainAdmin({ user, onUsersChanged }: WebDomainAdminProps) {
  const [cfKey, setCfKey] = useState('');
  const [cfEmail, setCfEmail] = useState('');
  const [tunnelCname, setTunnelCname] = useState('');
  const [tunnelToken, setTunnelToken] = useState('');
  const [rootDomains, setRootDomains] = useState<string[]>([]);
  const [newRootDomain, setNewRootDomain] = useState('');
  const [hasApiKey, setHasApiKey] = useState(false);
  const [hasTunnelToken, setHasTunnelToken] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [addingRoot, setAddingRoot] = useState(false);
  const [removingRoot, setRemovingRoot] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [rootNotice, setRootNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagItems, setDiagItems] = useState<Array<{ scope: string; status: 'ok' | 'warning' | 'error'; detail: string }> | null>(null);
  const [diagError, setDiagError] = useState<string | null>(null);

  const [usersList, setUsersList] = useState<AdminUserSummary[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [usersNotice, setUsersNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [confirmDeleteUserId, setConfirmDeleteUserId] = useState<string | null>(null);
  const [deletingUserId, setDeletingUserId] = useState<string | null>(null);

  const loadAdminUsers = useCallback(() => {
    if (!user.rootAdmin) return;
    setLoadingUsers(true);
    apiRequest<{ users: AdminUserSummary[] }>('/api/admin/users')
      .then((res) => {
        setUsersList(res.users || []);
      })
      .catch((err) => {
        setUsersNotice({
          type: 'error',
          text: err instanceof Error ? err.message : 'Gagal memuat daftar user.',
        });
      })
      .finally(() => setLoadingUsers(false));
  }, [user.rootAdmin]);

  useEffect(() => {
    if (!user.rootAdmin) {
      setLoading(false);
      return;
    }
    apiRequest<AdminConfigResponse>('/api/application/extensions/webdomains/config')
      .then((res) => {
        setCfEmail(res.cf_email || '');
        setTunnelCname(res.tunnel_cname || '');
        setRootDomains(res.root_domains || []);
        setHasApiKey(Boolean(res.has_api_key));
        setHasTunnelToken(Boolean(res.has_tunnel_token));
      })
      .catch((err) => {
        setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Failed to load config.' });
      })
      .finally(() => setLoading(false));
    loadAdminUsers();
  }, [user.rootAdmin, loadAdminUsers]);

  const handleDeleteUser = (target: AdminUserSummary) => {
    setDeletingUserId(target.id);
    setUsersNotice(null);
    apiRequest<{
      message: string;
      deletedUserId: string;
      deletedServersCount: number;
      deletedDomainsCount: number;
    }>(`/api/admin/users/${encodeURIComponent(target.id)}`, {
      method: 'DELETE',
    })
      .then((res) => {
        setUsersList((prev) => prev.filter((u) => u.id !== target.id));
        setConfirmDeleteUserId(null);
        setUsersNotice({
          type: 'success',
          text: res.message || `User ${target.email} dihapus.`,
        });
        onUsersChanged?.();
      })
      .catch((err) => {
        setUsersNotice({
          type: 'error',
          text: err instanceof Error ? err.message : 'Gagal menghapus user.',
        });
      })
      .finally(() => setDeletingUserId(null));
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setNotice(null);
    apiRequest<{
      message: string;
      tunnel_cname?: string;
      root_domains?: string[];
    }>('/api/application/extensions/webdomains/config', {
      method: 'POST',
      body: JSON.stringify({
        cf_key: cfKey,
        cf_email: cfEmail,
        tunnel_cname: tunnelCname,
        tunnel_token: tunnelToken,
      }),
    })
      .then((res) => {
        if (cfKey) setHasApiKey(true);
        if (tunnelToken) setHasTunnelToken(true);
        if (res.tunnel_cname) setTunnelCname(res.tunnel_cname);
        if (Array.isArray(res.root_domains)) setRootDomains(res.root_domains);
        setCfKey('');
        setTunnelToken('');
        setNotice({ type: 'success', text: 'Saved.' });
      })
      .catch((err) => {
        setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Failed to save.' });
      })
      .finally(() => setSaving(false));
  };

  const handleAddRootDomain = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newRootDomain.trim().toLowerCase();
    if (!cleaned) return;
    setAddingRoot(true);
    setRootNotice(null);
    apiRequest<{ message: string; root_domains: string[] }>('/api/application/extensions/webdomains/root-domains', {
      method: 'POST',
      body: JSON.stringify({ domain: cleaned }),
    })
      .then((res) => {
        setRootDomains(res.root_domains || []);
        setNewRootDomain('');
        setRootNotice({ type: 'success', text: res.message || 'Root domain added.' });
      })
      .catch((err) => {
        setRootNotice({
          type: 'error',
          text: err instanceof Error ? err.message : 'Failed to add root domain.',
        });
      })
      .finally(() => setAddingRoot(false));
  };

  const handleRemoveRootDomain = (domain: string) => {
    setRemovingRoot(domain);
    setRootNotice(null);
    apiRequest<{ message: string; root_domains: string[] }>(
      `/api/application/extensions/webdomains/root-domains/${encodeURIComponent(domain)}`,
      { method: 'DELETE' }
    )
      .then((res) => {
        setRootDomains(res.root_domains || []);
        setRootNotice({ type: 'success', text: res.message || 'Root domain removed.' });
      })
      .catch((err) => {
        setRootNotice({
          type: 'error',
          text: err instanceof Error ? err.message : 'Failed to remove root domain.',
        });
      })
      .finally(() => setRemovingRoot(null));
  };

  const handleDiagnose = () => {
    setDiagnosing(true);
    setDiagError(null);
    apiRequest<{ items: Array<{ scope: string; status: 'ok' | 'warning' | 'error'; detail: string }> }>(
      '/api/application/extensions/webdomains/diagnose',
      { method: 'POST' }
    )
      .then((res) => {
        setDiagItems(res.items || []);
      })
      .catch((err) => {
        setDiagError(err instanceof Error ? err.message : 'Gagal memeriksa koneksi Cloudflare.');
      })
      .finally(() => setDiagnosing(false));
  };

  if (!user.rootAdmin) return <p className="p-6 text-red-500">Unauthorized.</p>;
  if (loading) return <p className="p-6 text-neutral-400">Loading...</p>;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
      <div className="bg-neutral-800 rounded p-5 sm:p-6 border border-neutral-700">
        <h2 className="text-lg sm:text-xl font-bold text-white mb-1.5">Cloudflare &amp; Tunnel</h2>
        <p className="text-sm text-neutral-400 mb-5">
          Konfigurasi Cloudflare API + Tunnel CNAME target untuk subdomain gratis.
        </p>

        {notice && (
          <div
            role="alert"
            className={`mb-4 p-3 rounded text-sm border ${
              notice.type === 'success'
                ? 'bg-green-900/40 border-green-600 text-green-200'
                : 'bg-red-900/50 border-red-500 text-red-200'
            }`}
          >
            {notice.text}
          </div>
        )}

        <form onSubmit={handleSave} className="space-y-4">
          <div>
            <label htmlFor="cf-api-key" className="block text-xs font-semibold text-neutral-300 mb-1">
              Cloudflare Global API Key / Token {hasApiKey && <span className="text-green-400">(tersimpan)</span>}
            </label>
            <input
              id="cf-api-key"
              type="password"
              value={cfKey}
              onChange={(e) => setCfKey(e.target.value)}
              className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
              placeholder={hasApiKey ? 'Kosongkan jika tidak ingin mengubah' : 'API Key'}
            />
          </div>
          <div>
            <label htmlFor="cf-email" className="block text-xs font-semibold text-neutral-300 mb-1">
              Cloudflare Email
            </label>
            <input
              id="cf-email"
              type="email"
              value={cfEmail}
              onChange={(e) => setCfEmail(e.target.value)}
              className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
              placeholder="nama@email.com"
              required
            />
          </div>
          <div>
            <label htmlFor="cf-tunnel-cname" className="block text-xs font-semibold text-neutral-300 mb-1">
              Tunnel CNAME Target
            </label>
            <input
              id="cf-tunnel-cname"
              type="text"
              value={tunnelCname}
              onChange={(e) => setTunnelCname(e.target.value)}
              className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm font-mono text-neutral-200 focus:outline-none focus:border-blue-500"
              placeholder="<TUNNEL-ID>.cfargotunnel.com"
              required
            />
            <p className="text-xs text-neutral-500 mt-1">Subdomain user otomatis di-CNAME ke sini.</p>
          </div>
          <div>
            <label htmlFor="cf-tunnel-token" className="block text-xs font-semibold text-neutral-300 mb-1">
              Cloudflare Tunnel Token (Opsional){' '}
              {hasTunnelToken && <span className="text-green-400">(tersimpan)</span>}
            </label>
            <input
              id="cf-tunnel-token"
              type="password"
              value={tunnelToken}
              onChange={(e) => setTunnelToken(e.target.value)}
              className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
              placeholder={hasTunnelToken ? 'Kosongkan jika tidak ingin mengubah' : 'eyJhIjoi...'}
            />
            <p className="text-xs text-neutral-500 mt-1">
              Diambil dari Cloudflare Zero Trust → Tunnels jika memakai Tunnel Token dari web Cloudflare.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={saving}
              className="w-full sm:w-auto min-h-[42px] bg-green-600 hover:bg-green-500 text-white px-6 py-2 rounded text-sm font-semibold disabled:opacity-50 transition"
            >
              {saving ? 'Saving...' : 'Save'}
            </button>
            <button
              type="button"
              disabled={diagnosing}
              onClick={handleDiagnose}
              className="w-full sm:w-auto min-h-[42px] bg-neutral-700 hover:bg-neutral-600 text-neutral-100 px-4 py-2 rounded text-sm font-medium disabled:opacity-50 transition"
            >
              {diagnosing ? 'Memeriksa...' : 'Cek Koneksi Cloudflare'}
            </button>
          </div>
        </form>

        {diagError && (
          <div role="alert" className="mt-4 p-3 rounded text-sm border bg-red-900/50 border-red-500 text-red-200">
            {diagError}
          </div>
        )}

        {diagItems && (
          <div className="mt-4 space-y-2">
            {diagItems.map((item, idx) => (
              <div
                key={`${item.scope}-${idx}`}
                className={`p-3 rounded text-xs border ${
                  item.status === 'ok'
                    ? 'bg-green-900/25 border-green-700/70 text-green-200'
                    : item.status === 'warning'
                    ? 'bg-yellow-900/30 border-yellow-700/70 text-yellow-200'
                    : 'bg-red-900/35 border-red-600/80 text-red-200'
                }`}
              >
                <span className="font-mono font-semibold">{item.scope}:</span> {item.detail}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="bg-neutral-800 rounded p-5 sm:p-6 border border-neutral-700">
        <h3 className="text-lg font-bold text-white mb-1.5">Root Domains</h3>
        <p className="text-sm text-neutral-400 mb-5">
          Tambahkan domain utama yang ada di akun Cloudflare kamu agar user bisa memilih dan membuat subdomain gratis.
        </p>

        {rootNotice && (
          <div
            role="alert"
            className={`mb-4 p-3 rounded text-sm border ${
              rootNotice.type === 'success'
                ? 'bg-green-900/40 border-green-600 text-green-200'
                : 'bg-red-900/50 border-red-500 text-red-200'
            }`}
          >
            {rootNotice.text}
          </div>
        )}

        <form onSubmit={handleAddRootDomain} className="flex flex-col sm:flex-row gap-3 mb-5">
          <input
            id="new-root-domain"
            type="text"
            value={newRootDomain}
            onChange={(e) => setNewRootDomain(e.target.value)}
            placeholder="contoh: cmntydev.cv"
            aria-label="Domain root baru"
            className="flex-1 min-w-0 min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm font-mono text-neutral-200 focus:outline-none focus:border-blue-500"
            required
          />
          <button
            type="submit"
            disabled={addingRoot}
            className="min-h-[42px] px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded text-sm font-semibold whitespace-nowrap shrink-0 disabled:opacity-50 transition"
          >
            {addingRoot ? 'Memeriksa...' : 'Add Root Domain'}
          </button>
        </form>

        {rootDomains.length === 0 ? (
          <p className="text-sm text-neutral-500">
            Belum ada domain root. Tambahkan minimal 1 domain (misal <span className="font-mono text-neutral-300">cmntydev.cv</span>).
          </p>
        ) : (
          <div className="space-y-2">
            {rootDomains.map((root) => (
              <div
                key={root}
                className="flex items-center justify-between gap-3 bg-neutral-900/80 border border-neutral-700 rounded px-3.5 py-2.5 min-w-0"
              >
                <span className="font-mono text-sm text-neutral-200 truncate">*.{root}</span>
                <button
                  type="button"
                  disabled={removingRoot === root}
                  onClick={() => handleRemoveRootDomain(root)}
                  className="px-3 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-xs font-medium whitespace-nowrap shrink-0 transition disabled:opacity-50"
                >
                  {removingRoot === root ? 'Removing...' : 'Remove'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      </div>

      <section
        aria-labelledby="admin-users-heading"
        className="bg-neutral-800 rounded p-5 sm:p-6 border border-neutral-700 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 id="admin-users-heading" className="text-lg font-bold text-white flex items-center gap-2">
              <Users className="w-5 h-5 text-blue-400 shrink-0" />
              User Management
            </h3>
            <p className="text-sm text-neutral-400 mt-1">
              Menghapus user akan otomatis menghentikan &amp; menghapus seluruh server, file project, serta domain milik user tersebut.
            </p>
          </div>
          <button
            type="button"
            disabled={loadingUsers}
            onClick={loadAdminUsers}
            className="min-h-[38px] px-3.5 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-100 rounded text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 self-start sm:self-auto transition disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingUsers ? 'animate-spin' : ''}`} />
            Refresh Users ({usersList.length})
          </button>
        </div>

        {usersNotice && (
          <div
            role="alert"
            className={`p-3 rounded text-sm border ${
              usersNotice.type === 'success'
                ? 'bg-green-900/40 border-green-600 text-green-200'
                : 'bg-red-900/50 border-red-500 text-red-200'
            }`}
          >
            {usersNotice.text}
          </div>
        )}

        {loadingUsers && usersList.length === 0 ? (
          <p className="text-sm text-neutral-400 py-4">Memuat daftar user...</p>
        ) : usersList.length === 0 ? (
          <p className="text-sm text-neutral-500 py-4">Belum ada user terdaftar.</p>
        ) : (
          <div className="space-y-2.5">
            {usersList.map((u) => {
              const isSelf = u.id === user.id;
              const isProtected = u.rootAdmin || isSelf;
              const isConfirming = confirmDeleteUserId === u.id;
              const isDeleting = deletingUserId === u.id;
              return (
                <div
                  key={u.id}
                  className="flex flex-col md:flex-row md:items-center justify-between gap-3 bg-neutral-900/75 border border-neutral-700/80 rounded px-4 py-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="text-sm font-semibold text-neutral-100 break-all">
                        {u.email}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded text-xs font-mono ${
                          u.rootAdmin
                            ? 'bg-blue-900/60 text-blue-300 border border-blue-700/60'
                            : 'bg-neutral-800 text-neutral-300 border border-neutral-700'
                        }`}
                      >
                        {u.rootAdmin ? 'Admin' : 'User'}
                      </span>
                      {isSelf && (
                        <span className="text-xs font-mono text-neutral-400">(You)</span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-neutral-400 font-mono">
                      <span>Servers: {u.serverCount}</span>
                      <span>Domains: {u.domainCount}</span>
                      {u.registeredIp && <span>IP: {u.registeredIp}</span>}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
                    {isProtected ? (
                      <span className="text-xs font-mono text-neutral-500 px-2.5 py-1.5">
                        Protected
                      </span>
                    ) : isConfirming ? (
                      <>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => handleDeleteUser(u)}
                          aria-label={`Confirm delete user ${u.email}`}
                          className="min-h-[38px] px-3.5 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-xs font-medium whitespace-nowrap transition disabled:opacity-50"
                        >
                          {isDeleting
                            ? 'Deleting...'
                            : `Confirm (${u.serverCount} Server, ${u.domainCount} Domain)`}
                        </button>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteUserId(null)}
                          aria-label={`Cancel delete user ${u.email}`}
                          className="min-h-[38px] px-3 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-200 rounded text-xs font-medium whitespace-nowrap transition disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={Boolean(deletingUserId)}
                        onClick={() => {
                          setUsersNotice(null);
                          setConfirmDeleteUserId(u.id);
                        }}
                        aria-label={`Delete user ${u.email}`}
                        className="min-h-[38px] px-3.5 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition disabled:opacity-50"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        Delete User
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
