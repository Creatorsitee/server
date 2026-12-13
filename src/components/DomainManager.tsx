import React, { useEffect, useState } from 'react';
import { apiRequest, type DomainItem, type ServerAllocation } from '../api/client';

interface DomainManagerProps {
  uuid: string;
  allocations: ServerAllocation[];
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

export default function DomainManager({ uuid, allocations }: DomainManagerProps) {
  const [domains, setDomains] = useState<DomainItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [domain, setDomain] = useState('');
  const [selectedAllocation, setSelectedAllocation] = useState(
    allocations[0] ? `${allocations[0].ip}:${allocations[0].port}` : ''
  );
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  const fetchData = () => {
    setLoading(true);
    apiRequest<{ domains: DomainItem[] }>(`/api/client/extensions/webdomains/servers/${uuid}`)
      .then((res) => {
        setDomains(res.domains || []);
        setError(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load domains.'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    fetchData();
  }, [uuid]);

  useEffect(() => {
    if (!selectedAllocation && allocations[0]) {
      setSelectedAllocation(`${allocations[0].ip}:${allocations[0].port}`);
    }
  }, [allocations, selectedAllocation]);

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!domain || !selectedAllocation) return;
    setSubmitting(true);
    setModalError(null);
    apiRequest<{ message: string }>(`/api/client/extensions/webdomains/servers/${uuid}`, {
      method: 'POST',
      body: JSON.stringify({
        domain: domain.toLowerCase().trim(),
        allocation: selectedAllocation,
      }),
    })
      .then(() => {
        setIsModalOpen(false);
        setDomain('');
        setModalError(null);
        fetchData();
      })
      .catch((err) => setModalError(err instanceof Error ? err.message : 'Failed to create domain.'))
      .finally(() => setSubmitting(false));
  };

  const handleDelete = (id: number) => {
    setDeletingId(id);
    setError(null);
    apiRequest(`/api/client/extensions/webdomains/servers/${uuid}/${id}`, {
      method: 'DELETE',
    })
      .then(() => {
        setConfirmDeleteId(null);
        fetchData();
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to delete domain.'))
      .finally(() => setDeletingId(null));
  };

  if (loading) {
    return (
      <div className="py-12 flex items-center justify-center text-sm text-neutral-400">
        Loading domains...
      </div>
    );
  }

  return (
    <div>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
        <p className="text-sm text-neutral-400">
          Attach a custom domain to your web app. Routed via Cloudflare Tunnel to the selected allocation port.
        </p>
        <button
          type="button"
          onClick={() => {
            setError(null);
            setModalError(null);
            setIsModalOpen(true);
          }}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded font-medium text-sm transition whitespace-nowrap shrink-0"
        >
          Add domain
        </button>
      </div>

      {error && (
        <div role="alert" className="mb-4 p-3 bg-red-900/50 border border-red-500 text-red-200 rounded text-sm">
          {error}
        </div>
      )}

      <div className="space-y-3">
        {domains.length === 0 ? (
          <div className="text-center py-10 bg-neutral-800/50 rounded border border-neutral-700/50">
            <p className="text-neutral-400 text-sm">No domains attached yet.</p>
          </div>
        ) : (
          domains.map((item) => (
            <div
              key={item.id}
              className="flex flex-col md:flex-row md:items-center justify-between bg-neutral-800/80 p-4 rounded shadow-sm border border-neutral-700/50 gap-4"
            >
              <div className="flex flex-col sm:flex-row sm:items-center gap-4 sm:gap-6 min-w-0">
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
                <div className="flex items-center gap-6">
                  <div>
                    <p className="text-xs font-semibold text-neutral-500 uppercase">Allocation</p>
                    <p className="font-mono text-sm tabular-nums bg-neutral-900 px-2 py-0.5 rounded text-neutral-200 mt-1">
                      {item.allocation}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-neutral-500 uppercase">Status</p>
                    <p
                      className={`font-mono text-sm px-2 py-0.5 rounded mt-1 inline-block ${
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
                <div className="flex items-center gap-2 self-start sm:self-auto">
                  <button
                    type="button"
                    disabled={deletingId === item.id}
                    onClick={() => handleDelete(item.id)}
                    className="px-3 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-sm font-medium transition disabled:opacity-50"
                  >
                    {deletingId === item.id ? 'Deleting...' : 'Confirm delete'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(null)}
                    className="px-3 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-200 rounded text-sm font-medium transition"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(item.id)}
                  aria-label={`Delete domain ${item.domain}`}
                  className="px-4 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-sm font-medium transition self-start sm:self-auto"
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
          <div className="bg-neutral-800 border border-neutral-700 rounded-lg shadow-xl w-full max-w-lg overflow-hidden">
            <div className="flex items-center justify-between p-4 border-b border-neutral-700">
              <h3 id="add-domain-title" className="text-lg font-semibold text-neutral-200">
                Add custom domain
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
                <label htmlFor="domain-hostname-input" className="block text-xs font-bold text-neutral-400 uppercase mb-2">
                  Domain
                </label>
                <input
                  id="domain-hostname-input"
                  type="text"
                  placeholder="e.g. app.domainkamu.com"
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                  className="w-full bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-neutral-200 focus:outline-none focus:border-blue-500"
                  required
                />
                <p className="text-xs text-neutral-500 mt-1">
                  Domain harus sudah menggunakan Cloudflare sebagai nameserver.
                </p>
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
                  {submitting ? 'Creating...' : 'Add Domain'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
