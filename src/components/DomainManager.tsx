import React, { useEffect, useState } from 'react';
import {
  apiRequest,
  type DomainItem,
  type DomainsListResponse,
  type ServerAllocation,
} from '../api/client';

interface DomainManagerProps {
  uuid: string;
  allocations: ServerAllocation[];
  onChanged?: () => void;
}

const GlobeIcon = () => (
  <svg className="w-6 h-6 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
    <path
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9"
    />
  </svg>
);

const XIcon = () => (
  <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
  </svg>
);

export default function DomainManager({ uuid, allocations, onChanged }: DomainManagerProps) {
  const [domains, setDomains] = useState<DomainItem[]>([]);
  const [rootDomains, setRootDomains] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [subdomain, setSubdomain] = useState('');
  const [selectedRoot, setSelectedRoot] = useState('');
  const [selectedAllocation, setSelectedAllocation] = useState(
    allocations[0] ? `${allocations[0].ip}:${allocations[0].port}` : ''
  );
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  const fetchData = () => {
    setLoading(true);
    apiRequest<DomainsListResponse>(`/api/client/extensions/webdomains/servers/${uuid}`)
      .then((res) => {
        const roots = res.rootDomains || [];
        setDomains(res.domains || []);
        setRootDomains(roots);
        setSelectedRoot((prev) => (prev && roots.includes(prev) ? prev : roots[0] || ''));
      })
      .catch((err) =>
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : 'Failed to load domains.',
        })
      )
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    fetchData();
  }, [uuid]);

  useEffect(() => {
    const validAllocations = allocations.map((a) => `${a.ip}:${a.port}`);
    if (validAllocations.length === 0) {
      setSelectedAllocation('');
      return;
    }
    setSelectedAllocation((prev) =>
      prev && validAllocations.includes(prev) ? prev : validAllocations[0]
    );
  }, [uuid, allocations]);

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanSub = subdomain.toLowerCase().trim().replace(/^\.+|\.+$/g, '');
    if (!cleanSub || !selectedRoot || !selectedAllocation) return;
    setSubmitting(true);
    setModalError(null);
    apiRequest<{ message: string; domain?: DomainItem }>(
      `/api/client/extensions/webdomains/servers/${uuid}`,
      {
        method: 'POST',
        body: JSON.stringify({
          subdomain: cleanSub,
          rootDomain: selectedRoot,
          allocation: selectedAllocation,
        }),
      }
    )
      .then((res) => {
        setIsModalOpen(false);
        setSubdomain('');
        setModalError(null);
        setNotice({
          type: 'success',
          text: res.message || 'Domain created.',
        });
        fetchData();
        onChanged?.();
      })
      .catch((err) => setModalError(err instanceof Error ? err.message : 'Failed to create domain.'))
      .finally(() => setSubmitting(false));
  };

  const handleDelete = (id: number) => {
    setDeletingId(id);
    setNotice(null);
    apiRequest(`/api/client/extensions/webdomains/servers/${uuid}/${id}`, {
      method: 'DELETE',
    })
      .then(() => {
        setConfirmDeleteId(null);
        fetchData();
        onChanged?.();
      })
      .catch((err) =>
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : 'Failed to delete domain.',
        })
      )
      .finally(() => setDeletingId(null));
  };

  if (loading) {
    return (
      <div className="py-12 flex items-center justify-center text-sm text-neutral-400">
        Loading domains...
      </div>
    );
  }

  const previewCleanSub = subdomain.toLowerCase().trim().replace(/^\.+|\.+$/g, '');

  const reachedDomainLimit = domains.length >= 1;

  return (
    <div>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
        <p className="text-sm text-neutral-400">
          Buat domain HTTPS gratis untuk aplikasi web kamu.
        </p>
        <button
          type="button"
          disabled={rootDomains.length === 0 || reachedDomainLimit}
          title={
            reachedDomainLimit
              ? 'Setiap server maksimal 1 domain. Hapus domain yang ada terlebih dahulu.'
              : undefined
          }
          onClick={() => {
            setNotice(null);
            setModalError(null);
            setIsModalOpen(true);
          }}
          className="w-full sm:w-auto min-h-[40px] px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded font-medium text-sm transition whitespace-nowrap shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Add Subdomains
        </button>
      </div>

      {rootDomains.length === 0 && (
        <div className="mb-4 p-3 bg-yellow-900/30 border border-yellow-700/70 text-yellow-200 rounded text-sm">
          Admin belum menambahkan domain root untuk domain gratis. Hubungi administrator panel.
        </div>
      )}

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

      <div className="space-y-3">
        {domains.length === 0 ? (
          <div className="text-center py-10 bg-neutral-800/50 rounded border border-neutral-700/50">
            <p className="text-neutral-400 text-sm">Belum ada domain yang terpasang.</p>
          </div>
        ) : (
          domains.map((item) => (
            <div
              key={item.id}
              className="flex flex-col md:flex-row md:items-center justify-between bg-neutral-800/80 p-4 rounded shadow-sm border border-neutral-700/50 gap-4"
            >
              <div className="flex flex-col sm:flex-row sm:items-center gap-4 sm:gap-6 min-w-0 flex-1">
                <div className="flex items-center gap-3 text-neutral-500 min-w-0">
                  <GlobeIcon />
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-neutral-500 uppercase">Domain</p>
                    <a
                      href={`https://${item.domain}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-block font-mono text-sm bg-neutral-900 px-2 py-0.5 rounded text-neutral-200 hover:text-blue-400 mt-1 break-all"
                    >
                      {item.domain}
                    </a>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-4 sm:gap-6">
                  <div>
                    <p className="text-xs font-semibold text-neutral-500 uppercase">Allocation</p>
                    <p className="font-mono text-sm tabular-nums bg-neutral-900 px-2 py-0.5 rounded text-neutral-200 mt-1 whitespace-nowrap">
                      {item.allocation}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-neutral-500 uppercase">Status</p>
                    <p
                      className={`font-mono text-sm px-2 py-0.5 rounded mt-1 inline-block whitespace-nowrap ${
                        item.status === 'active'
                          ? 'bg-green-900/50 text-green-300'
                          : 'bg-yellow-900/50 text-yellow-300'
                      }`}
                    >
                      {item.status}
                    </p>
                  </div>
                </div>
              </div>

              {confirmDeleteId === item.id ? (
                <div className="flex items-center gap-2 w-full md:w-auto">
                  <button
                    type="button"
                    disabled={deletingId === item.id}
                    onClick={() => handleDelete(item.id)}
                    className="flex-1 md:flex-initial min-h-[38px] px-3 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-sm font-medium transition disabled:opacity-50 whitespace-nowrap"
                  >
                    {deletingId === item.id ? 'Deleting...' : 'Confirm delete'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(null)}
                    className="flex-1 md:flex-initial min-h-[38px] px-3 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-200 rounded text-sm font-medium transition whitespace-nowrap"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(item.id)}
                  aria-label={`Delete domain ${item.domain}`}
                  className="w-full md:w-auto min-h-[38px] px-4 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-sm font-medium transition whitespace-nowrap"
                >
                  Delete
                </button>
              )}
            </div>
          ))
        )}
      </div>

      {isModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-domain-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
        >
          <div className="bg-neutral-800 border border-neutral-700 rounded-lg shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between p-4 border-b border-neutral-700">
              <h3 id="add-domain-title" className="text-lg font-semibold text-neutral-200">
                Add domain
              </h3>
              <button
                type="button"
                aria-label="Close add domain modal"
                onClick={() => setIsModalOpen(false)}
                className="text-neutral-400 hover:text-white transition"
              >
                <XIcon />
              </button>
            </div>
            <form onSubmit={handleCreate} className="p-6 space-y-4">
              {modalError && (
                <div role="alert" className="p-3 bg-red-900/50 border border-red-500 text-red-200 rounded text-sm">
                  {modalError}
                </div>
              )}
              <div>
                <label htmlFor="subdomain-name-input" className="block text-xs font-bold text-neutral-400 uppercase mb-2">
                  Domain
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    id="subdomain-name-input"
                    type="text"
                    placeholder="myapp"
                    value={subdomain}
                    onChange={(e) => setSubdomain(e.target.value)}
                    className="flex-1 min-w-0 min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-neutral-200 focus:outline-none focus:border-blue-500 font-mono text-sm"
                    required
                  />
                  <select
                    id="root-domain-select"
                    aria-label="Domain root"
                    value={selectedRoot}
                    onChange={(e) => setSelectedRoot(e.target.value)}
                    className="min-w-0 max-w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-neutral-200 focus:outline-none focus:border-blue-500 font-mono text-sm"
                    required
                  >
                    {rootDomains.map((root) => (
                      <option key={root} value={root}>
                        .{root}
                      </option>
                    ))}
                  </select>
                </div>
                {previewCleanSub && selectedRoot && (
                  <p className="text-xs text-neutral-400 mt-1.5 break-all">
                    URL aktif: <span className="font-mono text-blue-300">https://{previewCleanSub}.{selectedRoot}</span>
                  </p>
                )}
              </div>
              <div>
                <label htmlFor="domain-allocation-select" className="block text-xs font-bold text-neutral-400 uppercase mb-2">
                  Allocation (port aplikasi)
                </label>
                <select
                  id="domain-allocation-select"
                  value={selectedAllocation}
                  onChange={(e) => setSelectedAllocation(e.target.value)}
                  className="w-full bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-neutral-200 focus:outline-none focus:border-blue-500"
                  required
                >
                  <option value="" disabled>
                    Select allocation
                  </option>
                  {allocations.map((a) => (
                    <option key={a.id} value={`${a.ip}:${a.port}`}>
                      {a.ip}:{a.port}
                    </option>
                  ))}
                </select>
              </div>
              <div className="pt-2 flex justify-end">
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-6 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded font-medium transition disabled:opacity-50"
                >
                  {submitting ? 'Creating...' : 'Create Domain'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
