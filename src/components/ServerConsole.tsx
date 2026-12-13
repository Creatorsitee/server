import React, { useEffect, useState } from 'react';
import { Play, Square, RotateCw, Trash2 } from 'lucide-react';
import { apiRequest, type VpsServer } from '../api/client';

interface ServerConsoleProps {
  server: VpsServer;
  onRefreshServer: () => void;
  onDeleted: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function ServerConsole({
  server,
  onRefreshServer,
  onDeleted,
}: ServerConsoleProps) {
  const [detail, setDetail] = useState<VpsServer>(server);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchDetail = () => {
    apiRequest<{ server: VpsServer }>(`/api/servers/${server.uuid}`)
      .then((res) => {
        setDetail(res.server);
        setError(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load runtime status.'));
  };

  useEffect(() => {
    fetchDetail();
    const timer = setInterval(fetchDetail, 4000);
    return () => clearInterval(timer);
  }, [server.uuid]);

  const handlePower = (action: 'start' | 'stop' | 'restart') => {
    setBusyAction(action);
    setError(null);
    apiRequest(`/api/servers/${server.uuid}/power`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    })
      .then(() => {
        fetchDetail();
        onRefreshServer();
      })
      .catch((err) => setError(err instanceof Error ? err.message : `Failed to ${action} server.`))
      .finally(() => setBusyAction(null));
  };

  const handleDeleteServer = () => {
    setBusyAction('delete');
    setError(null);
    apiRequest(`/api/servers/${server.uuid}`, { method: 'DELETE' })
      .then(() => onDeleted())
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to delete server.');
        setBusyAction(null);
      });
  };

  const primaryAlloc = detail.allocations[0];
  const isRunning = Boolean(detail.isRunning);

  return (
    <div className="space-y-5">
      {error && (
        <div role="alert" className="p-3 bg-red-900/50 border border-red-500 text-red-200 rounded text-sm">
          {error}
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="bg-neutral-800/80 border border-neutral-700/60 rounded p-3.5 sm:p-4 min-w-0">
          <p className="text-xs font-semibold text-neutral-500 uppercase">Status</p>
          <p
            className={`font-mono text-xs sm:text-sm mt-1.5 inline-block px-2 py-0.5 rounded ${
              isRunning ? 'bg-green-900/50 text-green-300' : 'bg-neutral-900 text-neutral-400'
            }`}
          >
            {isRunning ? 'running' : 'stopped'}
          </p>
        </div>

        <div className="bg-neutral-800/80 border border-neutral-700/60 rounded p-3.5 sm:p-4 min-w-0">
          <p className="text-xs font-semibold text-neutral-500 uppercase">Allocation</p>
          <p className="font-mono text-xs sm:text-sm tabular-nums text-neutral-200 mt-1.5 truncate">
            {primaryAlloc ? `${primaryAlloc.ip}:${primaryAlloc.port}` : 'Unassigned'}
          </p>
        </div>

        <div className="bg-neutral-800/80 border border-neutral-700/60 rounded p-3.5 sm:p-4 min-w-0">
          <p className="text-xs font-semibold text-neutral-500 uppercase">Runtime</p>
          <p
            title={detail.resolvedStartupCommand || detail.entryFile}
            className="font-mono text-xs sm:text-sm text-neutral-200 mt-1.5 truncate"
          >
            {detail.resolvedStartupCommand
              ? detail.resolvedStartupCommand
              : detail.runtime === 'node'
              ? `node ${detail.entryFile}`
              : 'Static Web Server'}
          </p>
        </div>

        <div className="bg-neutral-800/80 border border-neutral-700/60 rounded p-3.5 sm:p-4 min-w-0">
          <p className="text-xs font-semibold text-neutral-500 uppercase">Disk Usage</p>
          <p className="font-mono text-xs sm:text-sm tabular-nums text-neutral-200 mt-1.5 truncate">
            {formatBytes(detail.totalBytes || 0)} · {detail.fileCount || 0} files
          </p>
        </div>
      </div>

      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-neutral-800/80 border border-neutral-700/60 rounded p-4">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isRunning || busyAction !== null}
            onClick={() => handlePower('start')}
            className="flex-1 sm:flex-initial min-w-[92px] min-h-[40px] px-3 sm:px-4 py-2 bg-green-600 hover:bg-green-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-40"
          >
            <Play className="w-4 h-4 shrink-0" />
            Start
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => handlePower('restart')}
            className="flex-1 sm:flex-initial min-w-[92px] min-h-[40px] px-3 sm:px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-40"
          >
            <RotateCw className="w-4 h-4 shrink-0" />
            Restart
          </button>
          <button
            type="button"
            disabled={!isRunning || busyAction !== null}
            onClick={() => handlePower('stop')}
            className="flex-1 sm:flex-initial min-w-[92px] min-h-[40px] px-3 sm:px-4 py-2 bg-red-600 hover:bg-red-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-40"
          >
            <Square className="w-4 h-4 shrink-0" />
            Stop
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {confirmDelete ? (
            <div className="flex items-center gap-2 flex-1 sm:flex-initial">
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={handleDeleteServer}
                className="flex-1 sm:flex-initial min-h-[40px] px-3 py-2 bg-red-600 hover:bg-red-500 text-white rounded text-xs sm:text-sm font-medium whitespace-nowrap"
              >
                Confirm Delete
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="flex-1 sm:flex-initial min-h-[40px] px-3 py-2 bg-neutral-700 text-neutral-200 rounded text-xs sm:text-sm font-medium whitespace-nowrap"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              aria-label={`Delete server ${detail.name}`}
              className="flex-1 sm:flex-initial min-h-[40px] justify-center px-3 py-2 bg-neutral-900 border border-neutral-700 hover:border-red-500 text-red-400 rounded text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Trash2 className="w-4 h-4 shrink-0" />
              Delete Server
            </button>
          )}
        </div>
      </div>

      <div className="bg-neutral-950 border border-neutral-800 rounded overflow-hidden">
        <div className="flex items-center justify-between px-4 py-2.5 bg-neutral-900 border-b border-neutral-800">
          <span className="text-xs font-semibold text-neutral-400 uppercase">
            Output
          </span>
          <button
            type="button"
            onClick={fetchDetail}
            className="text-xs text-neutral-400 hover:text-neutral-200 whitespace-nowrap py-1 px-2"
          >
            Refresh
          </button>
        </div>
        <pre className="p-4 font-mono text-xs text-neutral-300 h-64 sm:h-80 overflow-y-auto overflow-x-auto whitespace-pre-wrap break-words">
          {detail.logs && detail.logs.length > 0
            ? detail.logs.join('\n')
            : isRunning
            ? 'Server is running and listening on allocated port. Requests and process output will appear here.'
            : 'Server is offline. Click Start to launch hosting runtime.'}
        </pre>
      </div>
    </div>
  );
}
