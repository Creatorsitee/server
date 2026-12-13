import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Globe, RefreshCw, Search, Shield, Trash2, Users } from 'lucide-react';
import {
  apiRequest,
  type AdminConfigResponse,
  type AdminUserSummary,
  type PanelUser,
} from '../api/client';

type AdminSection = 'cloudflare' | 'domains' | 'users';
type UserRoleFilter = 'all' | 'users' | 'admins';

interface WebDomainAdminProps {
  user: PanelUser;
  onUsersChanged?: () => void;
}

export default function WebDomainAdmin({ user, onUsersChanged }: WebDomainAdminProps) {
  const [activeSection, setActiveSection] = useState<AdminSection>('users');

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
  const [userSearch, setUserSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<UserRoleFilter>('all');

  const filteredUsers = useMemo(() => {
    const query = userSearch.trim().toLowerCase();
    return usersList.filter((u) => {
      if (roleFilter === 'admins' && !u.rootAdmin) return false;
      if (roleFilter === 'users' && u.rootAdmin) return false;
      if (!query) return true;
      return (
        u.email.toLowerCase().includes(query) ||
        (u.registeredIp ? u.registeredIp.toLowerCase().includes(query) : false)
      );
    });
  }, [usersList, userSearch, roleFilter]);

  const userTotals = useMemo(
    () =>
      usersList.reduce(
        (acc, u) => {
          acc.servers += u.serverCount;
          acc.domains += u.domainCount;
          return acc;
        },
        { servers: 0, domains: 0 }
      ),
    [usersList]
  );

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

  const sidebarItems: Array<{
    id: AdminSection;
    label: string;
    icon: React.ReactNode;
    count?: number;
  }> = [
    {
      id: 'users',
      label: 'User Management',
      icon: <Users className="w-4 h-4 shrink-0" />,
      count: usersList.length,
    },
    {
      id: 'cloudflare',
      label: 'Cloudflare & Tunnel',
      icon: <Shield className="w-4 h-4 shrink-0" />,
    },
    {
      id: 'domains',
      label: 'Root Domains',
      icon: <Globe className="w-4 h-4 shrink-0" />,
      count: rootDomains.length,
    },
  ];

  return (
    <div className="flex flex-col md:flex-row gap-6 items-start">
      <aside className="w-full md:w-64 shrink-0 bg-neutral-800/80 border border-neutral-700 rounded p-3">
        <div className="px-2.5 pb-2.5 mb-2 border-b border-neutral-700/70 hidden md:block">
          <h2 className="text-sm font-semibold text-neutral-100">Admin Panel</h2>
          <p className="text-xs text-neutral-400 mt-0.5">Kelola akun, domain &amp; tunnel</p>
        </div>
        <nav aria-label="Admin sections" className="flex flex-wrap md:flex-col gap-1.5">
          {sidebarItems.map((item) => {
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setActiveSection(item.id)}
                className={`min-h-[42px] px-3 py-2 rounded text-xs sm:text-sm font-medium flex items-center justify-between gap-2.5 whitespace-nowrap flex-1 sm:flex-initial md:w-full transition ${
                  active
                    ? 'bg-blue-600 text-white'
                    : 'text-neutral-300 hover:text-white hover:bg-neutral-700/60'
                }`}
              >
                <span className="inline-flex items-center gap-2.5">
                  {item.icon}
                  <span>{item.label}</span>
                </span>
                {typeof item.count === 'number' && (
                  <span
                    className={`font-mono text-xs tabular-nums ${
                      active ? 'text-blue-100' : 'text-neutral-400'
                    }`}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </aside>

      <div className="flex-1 min-w-0 w-full">
        {activeSection === 'cloudflare' && (
          <section className="bg-neutral-800 rounded p-5 sm:p-6 border border-neutral-700">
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
          </section>
        )}

        {activeSection === 'domains' && (
          <section className="bg-neutral-800 rounded p-5 sm:p-6 border border-neutral-700">
            <h3 className="text-lg sm:text-xl font-bold text-white mb-1.5">Root Domains</h3>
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
          </section>
        )}

        {activeSection === 'users' && (
          <section
            aria-labelledby="admin-users-heading"
            className="bg-neutral-800 rounded p-5 sm:p-6 border border-neutral-700 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b border-neutral-700/70 pb-4">
              <div className="min-w-0">
                <h2 id="admin-users-heading" className="text-lg sm:text-xl font-bold text-white">
                  User Management
                </h2>
                <p className="text-sm text-neutral-400 mt-1">
                  Menghapus user otomatis menghentikan dan menghapus seluruh server, file project, serta domain milik user tersebut.
                </p>
                <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-400 font-mono tabular-nums mt-2.5">
                  <span>{usersList.length} Total Users</span>
                  <span aria-hidden="true">·</span>
                  <span>{userTotals.servers} Servers</span>
                  <span aria-hidden="true">·</span>
                  <span>{userTotals.domains} Domains</span>
                </div>
              </div>
              <button
                type="button"
                disabled={loadingUsers}
                onClick={loadAdminUsers}
                className="min-h-[40px] px-4 py-2 bg-neutral-700 hover:bg-neutral-600 text-neutral-100 rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 self-start transition disabled:opacity-50"
              >
                <RefreshCw className={`w-4 h-4 shrink-0 ${loadingUsers ? 'animate-spin' : ''}`} />
                Refresh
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

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={userSearch}
                  onChange={(e) => setUserSearch(e.target.value)}
                  placeholder="Cari email atau IP user..."
                  aria-label="Cari user berdasarkan email atau IP"
                  className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded pl-9 pr-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
                />
              </div>
              <div
                role="group"
                aria-label="Filter role user"
                className="flex items-center gap-1 p-1 bg-neutral-900 border border-neutral-700 rounded self-start sm:self-auto shrink-0"
              >
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'users', label: 'Users' },
                    { id: 'admins', label: 'Admin' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setRoleFilter(opt.id)}
                    className={`min-h-[34px] px-3 py-1 rounded text-xs font-medium whitespace-nowrap transition ${
                      roleFilter === opt.id
                        ? 'bg-neutral-700 text-white'
                        : 'text-neutral-400 hover:text-neutral-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {loadingUsers && usersList.length === 0 ? (
              <p className="text-sm text-neutral-400 py-6">Memuat daftar user...</p>
            ) : filteredUsers.length === 0 ? (
              <div className="py-10 px-4 text-center border border-neutral-700/70 rounded bg-neutral-900/40 space-y-2">
                <p className="text-sm text-neutral-300 font-medium">
                  {usersList.length === 0 ? 'Belum ada user terdaftar.' : 'Tidak ada user yang cocok dengan filter.'}
                </p>
                {usersList.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setUserSearch('');
                      setRoleFilter('all');
                    }}
                    className="min-h-[36px] px-3 py-1.5 text-xs font-medium text-blue-400 hover:text-blue-300"
                  >
                    Reset filter
                  </button>
                )}
              </div>
            ) : (
              <div className="border border-neutral-700/80 rounded bg-neutral-900/40 divide-y divide-neutral-700/60 overflow-hidden">
                <div className="hidden md:grid md:grid-cols-[minmax(0,1.6fr)_84px_84px_minmax(0,1fr)_auto] gap-4 px-4 py-2.5 bg-neutral-900/80 text-xs font-semibold text-neutral-400">
                  <span>Account</span>
                  <span className="text-right">Servers</span>
                  <span className="text-right">Domains</span>
                  <span>IP Address</span>
                  <span className="text-right">Action</span>
                </div>

                {filteredUsers.map((u) => {
                  const isSelf = u.id === user.id;
                  const isProtected = u.rootAdmin || isSelf;
                  const isConfirming = confirmDeleteUserId === u.id;
                  const isDeleting = deletingUserId === u.id;
                  return (
                    <div
                      key={u.id}
                      className="flex flex-col md:grid md:grid-cols-[minmax(0,1.6fr)_84px_84px_minmax(0,1fr)_auto] md:items-center gap-3 md:gap-4 px-4 py-3.5 hover:bg-neutral-800/40 transition-colors"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-neutral-100 truncate">
                          {u.email}
                        </p>
                        <div className="flex items-center gap-2 text-xs text-neutral-400 mt-0.5">
                          <span className={u.rootAdmin ? 'text-blue-400 font-medium' : 'text-neutral-400'}>
                            {u.rootAdmin ? 'Admin' : 'User'}
                          </span>
                          {isSelf && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-neutral-400">You</span>
                            </>
                          )}
                          <span className="md:hidden" aria-hidden="true">·</span>
                          <span className="md:hidden font-mono tabular-nums">
                            {u.serverCount} Server · {u.domainCount} Domain
                          </span>
                        </div>
                      </div>

                      <span className="hidden md:block text-right font-mono text-sm tabular-nums text-neutral-200">
                        {u.serverCount}
                      </span>

                      <span className="hidden md:block text-right font-mono text-sm tabular-nums text-neutral-200">
                        {u.domainCount}
                      </span>

                      <span className="font-mono text-xs tabular-nums text-neutral-400 truncate">
                        {u.registeredIp || '—'}
                      </span>

                      <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
                        {isProtected ? (
                          <span className="text-xs font-mono text-neutral-500 py-1.5">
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
        )}
      </div>
    </div>
  );
}
