import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Play, Square, RotateCw } from 'lucide-react';
import { apiRequest, getAuthToken, type VpsServer } from '../api/client';

interface ServerConsoleProps {
  server: VpsServer;
  onRefreshServer: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

type RuntimePhase = 'stopped' | 'installing' | 'building' | 'starting' | 'running' | 'crashed';

export default function ServerConsole({
  server,
  onRefreshServer,
}: ServerConsoleProps) {
  const [detail, setDetail] = useState<VpsServer>(server);
  const [logs, setLogs] = useState<string[]>(server.logs || []);
  const [phase, setPhase] = useState<RuntimePhase>(
    server.phase || (server.isRunning ? 'running' : 'stopped')
  );
  const [isRunning, setIsRunning] = useState<boolean>(Boolean(server.isRunning));
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const outputRef = useRef<HTMLPreElement | null>(null);
  const stickToBottomRef = useRef(true);

  const fetchDetail = useCallback(() => {
    apiRequest<{ server: VpsServer }>(`/api/servers/${server.uuid}`)
      .then((res) => {
        setDetail(res.server);
        setIsRunning(Boolean(res.server.isRunning));
        if (res.server.phase) setPhase(res.server.phase);
        if (Array.isArray(res.server.logs)) setLogs(res.server.logs);
        setError(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load runtime status.'));
  }, [server.uuid]);

  // Real-time SSE log & status stream
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    fetchDetail();

    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let consecutiveFailures = 0;

    const connectStream = async () => {
      if (!active || controller.signal.aborted) return;
      const token = getAuthToken();
      const headers: Record<string, string> = {};
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }

      let nextDelayMs = 2000;
      try {
        const res = await fetch(`/api/servers/${server.uuid}/logs/stream`, {
          credentials: 'include',
          headers,
          signal: controller.signal,
        });
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          active = false;
          return;
        }
        if (res.status === 429 || res.status === 503) {
          nextDelayMs = 12_000;
          throw new Error('Rate limited');
        }
        if (!res.ok || !res.body) {
          throw new Error('Stream unavailable');
        }

        consecutiveFailures = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (active && !controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() ?? '';

          for (const block of blocks) {
            const dataLines = block
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
            if (dataLines.length === 0) continue;

            try {
              const payload = JSON.parse(dataLines.join('\n')) as
                | { type: 'snapshot'; logs: string[]; isRunning: boolean; phase: RuntimePhase }
                | { type: 'log'; line: string }
                | { type: 'status'; isRunning: boolean; phase: RuntimePhase }
                | { type: 'clear' };

              if (!active) break;

              if (payload.type === 'snapshot') {
                setLogs(payload.logs || []);
                setIsRunning(Boolean(payload.isRunning));
                setPhase(payload.phase);
              } else if (payload.type === 'log') {
                setLogs((prev) => {
                  const next = [...prev, payload.line];
                  return next.length > 500 ? next.slice(next.length - 500) : next;
                });
              } else if (payload.type === 'status') {
                setIsRunning(Boolean(payload.isRunning));
                setPhase(payload.phase);
                if (payload.phase === 'running' || payload.phase === 'stopped' || payload.phase === 'crashed') {
                  onRefreshServer();
                }
              } else if (payload.type === 'clear') {
                setLogs([]);
              }
            } catch {
              // ignore malformed SSE chunk
            }
          }
        }
      } catch {
        consecutiveFailures += 1;
        nextDelayMs = Math.max(nextDelayMs, Math.min(15_000, 1500 * Math.pow(2, Math.min(consecutiveFailures, 3))));
      }

      if (active && !controller.signal.aborted) {
        reconnectTimer = setTimeout(() => {
          void connectStream();
        }, nextDelayMs);
      }
    };

    void connectStream();
    const metadataTimer = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      apiRequest<{ server: VpsServer }>(`/api/servers/${server.uuid}`)
        .then((res) => {
          if (!active) return;
          setDetail(res.server);
          setIsRunning(Boolean(res.server.isRunning));
          if (res.server.phase) setPhase(res.server.phase);
        })
        .catch(() => {});
    }, 8000);

    return () => {
      active = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      controller.abort();
      clearInterval(metadataTimer);
    };
  }, [server.uuid, fetchDetail, onRefreshServer]);

  useEffect(() => {
    const el = outputRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [logs]);

  const handleOutputScroll = () => {
    const el = outputRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 48;
  };

  const handlePower = (action: 'start' | 'stop' | 'restart') => {
    setBusyAction(action);
    setError(null);
    stickToBottomRef.current = true;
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

  const handleClearLogs = () => {
    apiRequest(`/api/servers/${server.uuid}/logs/clear`, { method: 'POST' })
      .then(() => setLogs([]))
      .catch(() => {});
  };

  const primaryAlloc = detail.allocations[0];
  const statusBadgeClass =
    phase === 'running'
      ? 'bg-green-900/50 text-green-300'
      : phase === 'installing' || phase === 'building' || phase === 'starting'
      ? 'bg-blue-900/50 text-blue-300'
      : phase === 'crashed'
      ? 'bg-red-900/50 text-red-300'
      : 'bg-neutral-900 text-neutral-400';

  return (
    <div className="space-y-5">
      {error && (
        <div role="alert" className="p-3 bg-red-900/50 border border-red-500 text-red-200 rounded text-sm">
          {error}
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
        <div className="bg-neutral-800/80 border border-neutral-700/60 rounded p-4 min-w-0">
          <p className="text-xs font-semibold text-neutral-500 uppercase">Status</p>
          <p className={`font-mono text-sm mt-1 inline-block px-2 py-0.5 rounded ${statusBadgeClass}`}>
            {phase}
          </p>
        </div>

        <div className="bg-neutral-800/80 border border-neutral-700/60 rounded p-4 min-w-0">
          <p className="text-xs font-semibold text-neutral-500 uppercase">Allocation</p>
          <p className="font-mono text-sm tabular-nums text-neutral-200 mt-1.5 truncate">
            {primaryAlloc ? `${primaryAlloc.ip}:${primaryAlloc.port}` : 'Unassigned'}
          </p>
        </div>

        <div className="bg-neutral-800/80 border border-neutral-700/60 rounded p-4 min-w-0">
          <p className="text-xs font-semibold text-neutral-500 uppercase">Runtime</p>
          <p
            title={detail.resolvedStartupCommand || detail.entryFile}
            className="font-mono text-sm text-neutral-200 mt-1.5 truncate"
          >
            {detail.resolvedStartupCommand
              ? detail.resolvedStartupCommand
              : detail.runtime === 'node'
              ? `node ${detail.entryFile}`
              : 'Static Web Server'}
          </p>
        </div>

        <div className="bg-neutral-800/80 border border-neutral-700/60 rounded p-4 min-w-0">
          <p className="text-xs font-semibold text-neutral-500 uppercase">Disk Usage</p>
          <p className="font-mono text-sm tabular-nums text-neutral-200 mt-1.5 truncate">
            {formatBytes(detail.totalBytes || 0)} · {detail.fileCount || 0} files
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 bg-neutral-800/80 border border-neutral-700/60 rounded p-4">
        <button
          type="button"
          disabled={isRunning || busyAction !== null}
          onClick={() => handlePower('start')}
          className="flex-1 sm:flex-initial min-w-[92px] min-h-[40px] px-3 sm:px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-40"
        >
          <Play className="w-4 h-4 shrink-0" />
          Start
        </button>
        <button
          type="button"
          disabled={busyAction !== null}
          onClick={() => handlePower('restart')}
          className="flex-1 sm:flex-initial min-w-[92px] min-h-[40px] px-3 sm:px-4 py-2 bg-yellow-600 hover:bg-yellow-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-40"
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

      <div className="bg-neutral-950 border border-neutral-800 rounded overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-4 py-2.5 bg-neutral-900 border-b border-neutral-800">
          <span className="text-xs font-semibold text-neutral-400 uppercase">
            Output
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleClearLogs}
              className="text-xs text-neutral-400 hover:text-neutral-200 whitespace-nowrap py-1 px-2"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={fetchDetail}
              className="text-xs text-neutral-400 hover:text-neutral-200 whitespace-nowrap py-1 px-2"
            >
              Refresh
            </button>
          </div>
        </div>
        <pre
          ref={outputRef}
          onScroll={handleOutputScroll}
          className="p-4 font-mono text-xs leading-relaxed text-neutral-300 h-72 sm:h-96 overflow-y-auto overflow-x-auto whitespace-pre-wrap break-words"
        >
          {logs.length > 0
            ? logs.join('\n')
            : isRunning
            ? 'Server is running. Live installation, build, and runtime logs will stream here automatically.'
            : 'Server is offline. Click Start to launch hosting runtime.'}
        </pre>
      </div>
    </div>
  );
}
