import React, { useState } from 'react';
import { Server, Plus, Trash2, X } from 'lucide-react';
import { apiRequest, type VpsServer } from '../api/client';

interface ServerListProps {
  servers: VpsServer[];
  currentUserId?: string;
  isAdmin?: boolean;
  loading: boolean;
  onSelectServer: (uuid: string) => void;
  onCreated: (server: VpsServer) => void;
  onDeleted?: (uuid: string) => void;
}

export default function ServerList({
  servers,
  currentUserId,
  isAdmin = false,
  loading,
  onSelectServer,
  onCreated,
  onDeleted,
}: ServerListProps) {
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [runtime, setRuntime] = useState<'static' | 'node'>('static');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteUuid, setConfirmDeleteUuid] = useState<string | null>(null);
  const [deletingUuid, setDeletingUuid] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const handleDeleteServer = async (uuid: string) => {
    setDeletingUuid(uuid);
    setDeleteError(null);
    try {
      await apiRequest<{ message: string }>(`/api/servers/${encodeURIComponent(uuid)}`, {
        method: 'DELETE',
      });
      setConfirmDeleteUuid(null);
      onDeleted?.(uuid);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Gagal menghapus server.');
    } finally {
      setDeletingUuid(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const res = await apiRequest<{ server: VpsServer }>('/api/servers', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          runtime,
        }),
      });
      setIsCreateOpen(false);
      setName('');
      onCreated(res.server);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create server.');
    } finally {
      setCreating(false);
    }
  };

  if (loading) {
    return (
      <div className="py-16 text-center text-sm text-neutral-400">
        Loading your servers...
      </div>
    );
  }

  const ownedCount = currentUserId
    ? servers.filter((s) => s.ownerId === currentUserId).length
    : servers.length;
  const reachedServerLimit = ownedCount >= 3;

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-lg sm:text-xl font-bold text-neutral-100">Your Web Hosting Servers</h1>
          <p className="text-sm text-neutral-400 mt-1">
            Automated VPS instances with dedicated ports, File Explorer, and Cloudflare Tunnel routing.
          </p>
        </div>
        <button
          type="button"
          disabled={reachedServerLimit}
          onClick={() => {
            setError(null);
            setIsCreateOpen(true);
          }}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded font-medium text-sm transition inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 self-start sm:self-auto disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Plus className="w-4 h-4" />
          Create Server
        </button>
      </div>

      {deleteError && (
        <div role="alert" className="p-3 bg-red-900/50 border border-red-500 text-red-200 rounded text-sm flex items-center justify-between gap-3">
          <span>{deleteError}</span>
          <button
            type="button"
            aria-label="Tutup pesan error hapus server"
            onClick={() => setDeleteError(null)}
            className="text-red-200 hover:text-white p-1 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {servers.length === 0 ? (
        <div className="text-center py-14 px-4 bg-neutral-800/50 rounded border border-neutral-700/50 space-y-3">
          <p className="text-neutral-300 text-sm font-medium">No web hosting servers provisioned yet.</p>
          <p className="text-neutral-500 text-xs">
            Create a server to allocate a live port, upload website files, and attach a free HTTPS subdomain.
          </p>
          <button
            type="button"
            onClick={() => setIsCreateOpen(true)}
            className="mt-2 px-4 py-2 min-h-[40px] bg-blue-600 hover:bg-blue-500 text-white rounded text-sm font-medium"
          >
            Create First Server
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {servers.map((srv) => {
            const alloc = srv.allocations[0];
            const isConfirming = confirmDeleteUuid === srv.uuid;
            const isDeleting = deletingUuid === srv.uuid;
            return (
              <div
                key={srv.uuid}
                className="flex flex-col lg:flex-row lg:items-center justify-between bg-neutral-800/80 p-4 rounded border border-neutral-700/50 gap-4 hover:border-neutral-600 transition"
              >
                <div className="flex flex-col md:flex-row md:items-center gap-4 md:gap-6 min-w-0 flex-1">
                  <div className="flex items-center gap-3 min-w-0 md:min-w-[200px]">
                    <Server className="w-5 h-5 text-neutral-400 shrink-0" />
                    <div className="min-w-0">
                      <button
                        type="button"
                        onClick={() => onSelectServer(srv.uuid)}
                        className="text-sm font-semibold text-neutral-100 hover:text-blue-400 text-left truncate block max-w-full"
                      >
                        {srv.name}
                      </button>
                      <p className="text-xs font-mono text-neutral-500 mt-0.5 truncate">
                        {srv.uuid} · {srv.runtime === 'node' ? 'Node.js' : 'Static Web'}
                        {isAdmin && srv.ownerEmail ? ` · ${srv.ownerEmail}` : ''}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 sm:gap-6">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-neutral-500 uppercase">Allocation</p>
                      <p className="font-mono text-xs sm:text-sm tabular-nums bg-neutral-900 px-2 py-0.5 rounded text-neutral-200 mt-1 whitespace-nowrap">
                        {alloc ? `${alloc.ip}:${alloc.port}` : 'None'}
                      </p>
                    </div>

                    <div>
                      <p className="text-xs font-semibold text-neutral-500 uppercase">Status</p>
                      <p
                        className={`font-mono text-xs sm:text-sm px-2 py-0.5 rounded mt-1 inline-block whitespace-nowrap ${
                          srv.isRunning
                            ? 'bg-green-900/50 text-green-300'
                            : 'bg-neutral-900 text-neutral-400'
                        }`}
                      >
                        {srv.isRunning ? 'running' : 'stopped'}
                      </p>
                    </div>

                    <div>
                      <p className="text-xs font-semibold text-neutral-500 uppercase">Domains</p>
                      <p className="font-mono text-xs sm:text-sm tabular-nums text-neutral-300 mt-1">
                        {srv.domainCount ?? 0}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap sm:flex-nowrap items-center justify-end gap-2 pt-3 lg:pt-0 border-t border-neutral-700/40 lg:border-t-0 shrink-0">
                  {isAdmin && (
                    isConfirming ? (
                      <>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => handleDeleteServer(srv.uuid)}
                          aria-label={`Confirm delete server ${srv.name}`}
                          className="flex-1 sm:flex-initial min-h-[40px] px-3.5 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-sm font-medium inline-flex items-center justify-center whitespace-nowrap transition disabled:opacity-50"
                        >
                          {isDeleting ? 'Deleting...' : 'Confirm Delete'}
                        </button>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteUuid(null)}
                          aria-label={`Cancel delete server ${srv.name}`}
                          className="min-h-[40px] px-3 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-200 rounded text-sm font-medium inline-flex items-center justify-center whitespace-nowrap transition disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={Boolean(deletingUuid)}
                        onClick={() => {
                          setDeleteError(null);
                          setConfirmDeleteUuid(srv.uuid);
                        }}
                        aria-label={`Delete server ${srv.name}`}
                        className="min-h-[40px] px-3.5 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition disabled:opacity-50"
                      >
                        <Trash2 className="w-4 h-4 shrink-0" />
                        Delete
                      </button>
                    )
                  )}
                  <button
                    type="button"
                    onClick={() => onSelectServer(srv.uuid)}
                    className="flex-1 sm:flex-initial sm:w-auto min-h-[40px] justify-center px-4 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded text-sm font-medium whitespace-nowrap"
                  >
                    Manage
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {isCreateOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-server-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !creating) setIsCreateOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
        >
          <div className="bg-neutral-800 border border-neutral-700 rounded-lg shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between p-4 border-b border-neutral-700">
              <h3 id="create-server-title" className="text-lg font-semibold text-neutral-200">
                Create Web Hosting Server
              </h3>
              <button
                type="button"
                aria-label="Close create server modal"
                onClick={() => setIsCreateOpen(false)}
                className="text-neutral-400 hover:text-white transition p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreate} className="p-5 sm:p-6 space-y-4">
              {error && (
                <div role="alert" className="p-3 bg-red-900/50 border border-red-500 text-red-200 rounded text-sm">
                  {error}
                </div>
              )}

              <div>
                <label htmlFor="server-name-input" className="block text-xs font-bold text-neutral-400 uppercase mb-2">
                  Server Name
                </label>
                <input
                  id="server-name-input"
                  type="text"
                  placeholder="e.g. Company Landing Page"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
                  required
                />
              </div>

              <div>
                <label htmlFor="server-runtime-select" className="block text-xs font-bold text-neutral-400 uppercase mb-2">
                  Hosting Runtime
                </label>
                <select
                  id="server-runtime-select"
                  value={runtime}
                  onChange={(e) => setRuntime(e.target.value as 'static' | 'node')}
                  className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
                >
                  <option value="static">Static Web Hosting</option>
                  <option value="node">Node.js Web Application</option>
                </select>
              </div>

              <div className="pt-2 flex justify-end">
                <button
                  type="submit"
                  disabled={creating}
                  className="w-full sm:w-auto min-h-[42px] px-6 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded font-medium text-sm transition disabled:opacity-50"
                >
                  {creating ? 'Creating...' : 'Create Server'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
