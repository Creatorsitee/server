import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Globe, GripVertical, RefreshCw, Search, Shield, Trash2, Users } from 'lucide-react';
import {
  apiRequest,
  type AdminConfigResponse,
  type AdminUserSummary,
  type PanelUser,
} from '../api/client';
import { moveListItem } from '../utils/reorder';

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

  const [draggingDomain, setDraggingDomain] = useState<string | null>(null);
  const [savingOrder, setSavingOrder] = useState(false);

  const holdTimerRef = useRef<number | null>(null);
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const draggingDomainRef = useRef<string | null>(null);
  const dragOriginOrderRef = useRef<string[]>([]);
  const latestDomainsRef = useRef<string[]>([]);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const dragCleanupRef = useRef<(() => void) | null>(null);

  latestDomainsRef.current = rootDomains;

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

  useEffect(() => {
    return () => {
      if (holdTimerRef.current !== null) {
        window.clearTimeout(holdTimerRef.current);
      }
      dragCleanupRef.current?.();
    };
  }, []);

  const persistRootDomainsOrder = useCallback(
    (nextOrder: string[], rollbackOrder: string[]) => {
      if (nextOrder.join('|') === rollbackOrder.join('|')) return;
      setSavingOrder(true);
      setRootNotice(null);
      apiRequest<{ message: string; root_domains: string[] }>(
        '/api/application/extensions/webdomains/root-domains/order',
        {
          method: 'PUT',
          body: JSON.stringify({ domains: nextOrder }),
        }
      )
        .then((res) => {
          const synced = res.root_domains || nextOrder;
          latestDomainsRef.current = synced;
          setRootDomains(synced);
        })
        .catch((err) => {
          latestDomainsRef.current = rollbackOrder;
          setRootDomains(rollbackOrder);
          setRootNotice({
            type: 'error',
            text: err instanceof Error ? err.message : 'Gagal menyimpan urutan domain root.',
          });
        })
        .finally(() => setSavingOrder(false));
    },
    []
  );

  const startLongPressDrag = (domain: string, e: React.PointerEvent<HTMLElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-no-drag="true"]')) return;
    if (latestDomainsRef.current.length < 2 || savingOrder || Boolean(removingRoot)) return;

    dragCleanupRef.current?.();
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }

    pointerStartRef.current = { x: e.clientX, y: e.clientY };
    dragOriginOrderRef.current = [...latestDomainsRef.current];

    const handlePreMove = (ev: PointerEvent) => {
      const start = pointerStartRef.current;
      if (!start) return;
      if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 8) {
        cleanupAll();
      }
    };

    const handleActiveMove = (ev: PointerEvent) => {
      const activeDomain = draggingDomainRef.current;
      if (!activeDomain) return;
      if (ev.cancelable) ev.preventDefault();

      const currentList = latestDomainsRef.current;
      const currentIdx = currentList.indexOf(activeDomain);
      if (currentIdx === -1) return;

      let targetIdx = currentIdx;
      for (let i = 0; i < currentList.length; i++) {
        if (i === currentIdx) continue;
        const rowEl = rowRefs.current[currentList[i]];
        if (!rowEl) continue;
        const rect = rowEl.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (i < currentIdx && ev.clientY < mid) {
          targetIdx = i;
          break;
        }
        if (i > currentIdx && ev.clientY > mid) {
          targetIdx = i;
        }
      }

      if (targetIdx !== currentIdx) {
        const reordered = moveListItem(currentList, currentIdx, targetIdx);
        latestDomainsRef.current = reordered;
        setRootDomains(reordered);
      }
    };

    const handleFinish = () => {
      const wasActive = Boolean(draggingDomainRef.current);
      const finalOrder = [...latestDomainsRef.current];
      const originOrder = [...dragOriginOrderRef.current];
      cleanupAll();
      if (wasActive) {
        persistRootDomainsOrder(finalOrder, originOrder);
      }
    };

    const cleanupAll = () => {
      if (holdTimerRef.current !== null) {
        window.clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      window.removeEventListener('pointermove', handlePreMove);
      window.removeEventListener('pointermove', handleActiveMove);
      window.removeEventListener('pointerup', handleFinish);
      window.removeEventListener('pointercancel', handleFinish);
      pointerStartRef.current = null;
      draggingDomainRef.current = null;
      setDraggingDomain(null);
      dragCleanupRef.current = null;
    };

    dragCleanupRef.current = cleanupAll;
    window.addEventListener('pointermove', handlePreMove, { passive: true });
    window.addEventListener('pointerup', handleFinish);
    window.addEventListener('pointercancel', handleFinish);

    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      window.removeEventListener('pointermove', handlePreMove);
      window.addEventListener('pointermove', handleActiveMove, { passive: false });
      draggingDomainRef.current = domain;
      setDraggingDomain(domain);
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(15);
      }
    }, 260);
  };

  const handleDomainHandleKeyDown = (domain: string, idx: number, e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (savingOrder || rootDomains.length < 2) return;
    e.preventDefault();
    const targetIdx = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= rootDomains.length) return;
    const prevOrder = [...rootDomains];
    const nextOrder = moveListItem(prevOrder, idx, targetIdx);
    latestDomainsRef.current = nextOrder;
    setRootDomains(nextOrder);
    persistRootDomainsOrder(nextOrder, prevOrder);
    window.requestAnimationFrame(() => {
      const row = rowRefs.current[domain];
      const handleBtn = row?.querySelector<HTMLButtonElement>('[data-drag-handle="true"]');
      handleBtn?.focus();
    });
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
    <div className="flex flex-col md:flex-row gap-4 items-start">
      <aside className="w-full md:w-52 shrink-0 bg-neutral-800/80 border border-neutral-700/80 rounded p-2">
        <p className="px-2.5 pb-2 mb-1.5 border-b border-neutral-700/60 text-xs font-semibold text-neutral-300 hidden md:block">
          Admin Menu
        </p>
        <nav aria-label="Admin sections" className="flex flex-wrap md:flex-col gap-1">
          {sidebarItems.map((item) => {
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setActiveSection(item.id)}
                className={`min-h-[36px] px-2.5 py-1.5 rounded text-xs font-medium flex items-center justify-between gap-2 whitespace-nowrap flex-1 sm:flex-initial md:w-full transition ${
                  active
                    ? 'bg-blue-600 text-white'
                    : 'text-neutral-300 hover:text-white hover:bg-neutral-700/60'
                }`}
              >
                <span className="inline-flex items-center gap-2">
                  {item.icon}
                  <span>{item.label}</span>
                </span>
                {typeof item.count === 'number' && (
                  <span
                    className={`font-mono text-[11px] tabular-nums ${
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
          <section className="bg-neutral-800 rounded p-4 border border-neutral-700/80 space-y-4">
            <div className="border-b border-neutral-700/60 pb-3">
              <h2 className="text-sm sm:text-base font-semibold text-white">Cloudflare &amp; Tunnel</h2>
              <p className="text-xs text-neutral-400 mt-0.5">
                Konfigurasi Cloudflare API dan target Tunnel CNAME untuk subdomain gratis.
              </p>
            </div>

            {notice && (
              <div
                role="alert"
                className={`p-2.5 rounded text-xs border ${
                  notice.type === 'success'
                    ? 'bg-green-900/40 border-green-600 text-green-200'
                    : 'bg-red-900/50 border-red-500 text-red-200'
                }`}
              >
                {notice.text}
              </div>
            )}

            <form onSubmit={handleSave} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="cf-api-key" className="block text-xs font-medium text-neutral-300 mb-1">
                    Cloudflare API Key / Token {hasApiKey && <span className="text-green-400">(tersimpan)</span>}
                  </label>
                  <input
                    id="cf-api-key"
                    type="password"
                    value={cfKey}
                    onChange={(e) => setCfKey(e.target.value)}
                    className="w-full h-9 bg-neutral-900 border border-neutral-600 rounded px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:border-blue-500"
                    placeholder={hasApiKey ? 'Kosongkan jika tidak diubah' : 'API Key'}
                  />
                </div>
                <div>
                  <label htmlFor="cf-email" className="block text-xs font-medium text-neutral-300 mb-1">
                    Cloudflare Email
                  </label>
                  <input
                    id="cf-email"
                    type="email"
                    value={cfEmail}
                    onChange={(e) => setCfEmail(e.target.value)}
                    className="w-full h-9 bg-neutral-900 border border-neutral-600 rounded px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:border-blue-500"
                    placeholder="nama@email.com"
                    required
                  />
                </div>
                <div>
                  <label htmlFor="cf-tunnel-cname" className="block text-xs font-medium text-neutral-300 mb-1">
                    Tunnel CNAME Target
                  </label>
                  <input
                    id="cf-tunnel-cname"
                    type="text"
                    value={tunnelCname}
                    onChange={(e) => setTunnelCname(e.target.value)}
                    className="w-full h-9 bg-neutral-900 border border-neutral-600 rounded px-2.5 py-1.5 text-xs font-mono text-neutral-200 focus:outline-none focus:border-blue-500"
                    placeholder="<TUNNEL-ID>.cfargotunnel.com"
                    required
                  />
                </div>
                <div>
                  <label htmlFor="cf-tunnel-token" className="block text-xs font-medium text-neutral-300 mb-1">
                    Tunnel Token (Opsional){' '}
                    {hasTunnelToken && <span className="text-green-400">(tersimpan)</span>}
                  </label>
                  <input
                    id="cf-tunnel-token"
                    type="password"
                    value={tunnelToken}
                    onChange={(e) => setTunnelToken(e.target.value)}
                    className="w-full h-9 bg-neutral-900 border border-neutral-600 rounded px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:border-blue-500"
                    placeholder={hasTunnelToken ? 'Kosongkan jika tidak diubah' : 'eyJhIjoi...'}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={saving}
                  className="h-8 bg-green-600 hover:bg-green-500 text-white px-4 rounded text-xs font-semibold disabled:opacity-50 transition"
                >
                  {saving ? 'Saving...' : 'Save'}
                </button>
                <button
                  type="button"
                  disabled={diagnosing}
                  onClick={handleDiagnose}
                  className="h-8 bg-neutral-700 hover:bg-neutral-600 text-neutral-100 px-3.5 rounded text-xs font-medium disabled:opacity-50 transition"
                >
                  {diagnosing ? 'Memeriksa...' : 'Cek Koneksi Cloudflare'}
                </button>
              </div>
            </form>

            {diagError && (
              <div role="alert" className="p-2.5 rounded text-xs border bg-red-900/50 border-red-500 text-red-200">
                {diagError}
              </div>
            )}

            {diagItems && (
              <div className="space-y-1.5">
                {diagItems.map((item, idx) => (
                  <div
                    key={`${item.scope}-${idx}`}
                    className={`p-2.5 rounded text-xs border ${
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
          <section className="bg-neutral-800 rounded p-4 border border-neutral-700/80 space-y-4">
            <div className="border-b border-neutral-700/60 pb-3">
              <h3 className="text-sm sm:text-base font-semibold text-white">Root Domains</h3>
              <p className="text-xs text-neutral-400 mt-0.5">
                Tambahkan domain utama Cloudflare agar user dapat membuat subdomain gratis.
              </p>
            </div>

            {rootNotice && (
              <div
                role="alert"
                className={`p-2.5 rounded text-xs border ${
                  rootNotice.type === 'success'
                    ? 'bg-green-900/40 border-green-600 text-green-200'
                    : 'bg-red-900/50 border-red-500 text-red-200'
                }`}
              >
                {rootNotice.text}
              </div>
            )}

            <form onSubmit={handleAddRootDomain} className="flex flex-col sm:flex-row gap-2">
              <input
                id="new-root-domain"
                type="text"
                value={newRootDomain}
                onChange={(e) => setNewRootDomain(e.target.value)}
                placeholder="contoh: cmntydev.cv"
                aria-label="Domain root baru"
                className="flex-1 min-w-0 h-9 bg-neutral-900 border border-neutral-600 rounded px-2.5 py-1.5 text-xs font-mono text-neutral-200 focus:outline-none focus:border-blue-500"
                required
              />
              <button
                type="submit"
                disabled={addingRoot}
                className="h-9 px-3.5 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs font-semibold whitespace-nowrap shrink-0 disabled:opacity-50 transition"
              >
                {addingRoot ? 'Memeriksa...' : 'Add Root Domain'}
              </button>
            </form>

            {rootDomains.length === 0 ? (
              <p className="text-xs text-neutral-500">
                Belum ada domain root. Tambahkan minimal 1 domain (misal <span className="font-mono text-neutral-300">cmntydev.cv</span>).
              </p>
            ) : (
              <div className="space-y-2">
                {rootDomains.length > 1 && (
                  <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-400">
                    <span>
                      {draggingDomain
                        ? `Menggeser *.${draggingDomain} — lepas untuk menyimpan urutan.`
                        : 'Tahan lama pada domain lalu geser atas/bawah untuk mengurutkan.'}
                    </span>
                    {savingOrder && <span className="font-mono text-blue-400 shrink-0">Menyimpan...</span>}
                  </div>
                )}
                <div
                  data-testid="root-domains-list"
                  className="border border-neutral-700/70 rounded bg-neutral-900/40 divide-y divide-neutral-700/60"
                >
                  {rootDomains.map((root, idx) => {
                    const isDragging = draggingDomain === root;
                    const canReorder = rootDomains.length > 1;
                    return (
                      <div
                        key={root}
                        ref={(el) => {
                          rowRefs.current[root] = el;
                        }}
                        data-root-domain={root}
                        onPointerDown={(e) => startLongPressDrag(root, e)}
                        onContextMenu={(e) => {
                          if (draggingDomainRef.current) e.preventDefault();
                        }}
                        className={`flex items-center justify-between gap-2.5 px-2.5 py-1.5 min-w-0 select-none transition-colors ${
                          isDragging
                            ? 'bg-blue-950/75 ring-1 ring-blue-500 rounded relative z-10 shadow-lg cursor-grabbing touch-none'
                            : canReorder
                            ? 'hover:bg-neutral-800/50 cursor-grab touch-pan-y'
                            : ''
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {canReorder && (
                            <button
                              type="button"
                              data-drag-handle="true"
                              onKeyDown={(e) => handleDomainHandleKeyDown(root, idx, e)}
                              aria-label={`Urutkan *.${root}, posisi ${idx + 1} dari ${rootDomains.length}`}
                              className={`p-1 rounded text-neutral-500 hover:text-neutral-200 focus:outline-none focus:ring-1 focus:ring-blue-500 touch-none shrink-0 ${
                                isDragging ? 'text-blue-300 cursor-grabbing' : 'cursor-grab'
                              }`}
                            >
                              <GripVertical className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <span className="font-mono text-xs text-neutral-200 truncate">*.{root}</span>
                        </div>
                        <button
                          type="button"
                          data-no-drag="true"
                          disabled={removingRoot === root || Boolean(draggingDomain)}
                          onClick={() => handleRemoveRootDomain(root)}
                          aria-label={`Remove *.${root}`}
                          className="px-2.5 py-1 bg-red-950/60 hover:bg-red-600 border border-red-800/70 hover:border-red-500 text-red-200 hover:text-white rounded text-xs font-medium whitespace-nowrap shrink-0 transition disabled:opacity-50"
                        >
                          {removingRoot === root ? 'Removing...' : 'Remove'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        )}

        {activeSection === 'users' && (
          <section
            aria-labelledby="admin-users-heading"
            className="bg-neutral-800 rounded p-4 border border-neutral-700/80 space-y-3.5"
          >
            <div className="flex items-start justify-between gap-3 border-b border-neutral-700/60 pb-3">
              <div className="min-w-0">
                <h2 id="admin-users-heading" className="text-sm sm:text-base font-semibold text-white">
                  User Management
                </h2>
                <p className="text-xs text-neutral-400 mt-0.5">
                  Hapus user otomatis menghapus seluruh server, file, dan domain miliknya.
                </p>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-neutral-400 font-mono tabular-nums mt-1.5">
                  <span>{usersList.length} Users</span>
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
                className="h-8 px-3 bg-neutral-700 hover:bg-neutral-600 text-neutral-100 rounded text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${loadingUsers ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>

            {usersNotice && (
              <div
                role="alert"
                className={`p-2.5 rounded text-xs border ${
                  usersNotice.type === 'success'
                    ? 'bg-green-900/40 border-green-600 text-green-200'
                    : 'bg-red-900/50 border-red-500 text-red-200'
                }`}
              >
                {usersNotice.text}
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="relative flex-1 min-w-0">
                <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={userSearch}
                  onChange={(e) => setUserSearch(e.target.value)}
                  placeholder="Cari email atau IP user..."
                  aria-label="Cari user berdasarkan email atau IP"
                  className="w-full h-8 bg-neutral-900 border border-neutral-600 rounded pl-8 pr-2.5 py-1 text-xs text-neutral-200 focus:outline-none focus:border-blue-500"
                />
              </div>
              <div
                role="group"
                aria-label="Filter role user"
                className="flex items-center gap-0.5 p-0.5 bg-neutral-900 border border-neutral-700 rounded self-start sm:self-auto shrink-0"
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
                    className={`h-7 px-2.5 rounded text-xs font-medium whitespace-nowrap transition ${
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
              <p className="text-xs text-neutral-400 py-4">Memuat daftar user...</p>
            ) : filteredUsers.length === 0 ? (
              <div className="py-6 px-4 text-center border border-neutral-700/70 rounded bg-neutral-900/40 space-y-1.5">
                <p className="text-xs text-neutral-300 font-medium">
                  {usersList.length === 0 ? 'Belum ada user terdaftar.' : 'Tidak ada user yang cocok dengan filter.'}
                </p>
                {usersList.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setUserSearch('');
                      setRoleFilter('all');
                    }}
                    className="px-2.5 py-1 text-xs font-medium text-blue-400 hover:text-blue-300"
                  >
                    Reset filter
                  </button>
                )}
              </div>
            ) : (
              <div className="border border-neutral-700/80 rounded bg-neutral-900/40 divide-y divide-neutral-700/60 overflow-hidden">
                <div className="hidden md:grid md:grid-cols-[minmax(0,1.6fr)_72px_72px_minmax(0,1fr)_auto] gap-3 px-3 py-2 bg-neutral-900/80 text-[11px] font-semibold text-neutral-400">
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
                      className="flex flex-col md:grid md:grid-cols-[minmax(0,1.6fr)_72px_72px_minmax(0,1fr)_auto] md:items-center gap-2 md:gap-3 px-3 py-2.5 hover:bg-neutral-800/40 transition-colors"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-neutral-100 truncate">
                          {u.email}
                        </p>
                        <div className="flex items-center gap-1.5 text-[11px] text-neutral-400 mt-0.5">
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
                            {u.serverCount} Srv · {u.domainCount} Dom
                          </span>
                        </div>
                      </div>

                      <span className="hidden md:block text-right font-mono text-xs tabular-nums text-neutral-200">
                        {u.serverCount}
                      </span>

                      <span className="hidden md:block text-right font-mono text-xs tabular-nums text-neutral-200">
                        {u.domainCount}
                      </span>

                      <span className="font-mono text-[11px] tabular-nums text-neutral-400 truncate">
                        {u.registeredIp || '—'}
                      </span>

                      <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
                        {isProtected ? (
                          <span className="text-[11px] font-mono text-neutral-500 py-1">
                            Protected
                          </span>
                        ) : isConfirming ? (
                          <>
                            <button
                              type="button"
                              disabled={isDeleting}
                              onClick={() => handleDeleteUser(u)}
                              aria-label={`Confirm delete user ${u.email}`}
                              className="h-7 px-2.5 bg-red-600 hover:bg-red-500 text-white rounded text-xs font-medium whitespace-nowrap transition disabled:opacity-50"
                            >
                              {isDeleting
                                ? 'Deleting...'
                                : `Confirm (${u.serverCount}S, ${u.domainCount}D)`}
                            </button>
                            <button
                              type="button"
                              disabled={isDeleting}
                              onClick={() => setConfirmDeleteUserId(null)}
                              aria-label={`Cancel delete user ${u.email}`}
                              className="h-7 px-2.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-200 rounded text-xs font-medium whitespace-nowrap transition disabled:opacity-50"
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
                            className="h-7 px-2.5 bg-red-950/60 hover:bg-red-600 border border-red-800/70 hover:border-red-500 text-red-200 hover:text-white rounded text-xs font-medium inline-flex items-center gap-1 whitespace-nowrap transition disabled:opacity-50"
                          >
                            <Trash2 className="w-3 h-3 shrink-0" />
                            Delete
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
