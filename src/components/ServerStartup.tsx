import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Plus,
  RotateCcw,
  RotateCw,
  Save,
  Trash2,
} from 'lucide-react';
import {
  apiRequest,
  getAuthToken,
  type DockerImageOption,
  type ServerStartupResponse,
  type VpsServer,
} from '../api/client';

type RuntimePhase = 'stopped' | 'installing' | 'building' | 'starting' | 'running' | 'crashed';

interface ServerStartupProps {
  server: VpsServer;
  onUpdated: () => void;
  onOpenConsole?: () => void;
  onDeleted: () => void;
}

interface EnvRow {
  id: string;
  key: string;
  value: string;
}

function resolvePreviewCommand(
  template: string,
  variables: Record<string, string>,
  port?: number
): string {
  const map: Record<string, string> = {
    ...variables,
    ...(port ? { SERVER_PORT: String(port) } : {}),
  };
  return template
    .replace(/\{\{\s*([A-Z0-9_]+)\s*\}\}/gi, (_m, k: string) => map[k.toUpperCase()] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export default function ServerStartup({
  server,
  onUpdated,
  onOpenConsole,
  onDeleted,
}: ServerStartupProps) {
  const [loading, setLoading] = useState(true);
  const [dockerImages, setDockerImages] = useState<DockerImageOption[]>([]);
  const [dockerImage, setDockerImage] = useState('ghcr.io/parkervcp/yolks:nodejs_20');
  const [startupCommand, setStartupCommand] = useState('node {{NODE_ARGS}} {{MAIN_FILE}}');
  const [variables, setVariables] = useState<Record<string, string>>({
    MAIN_FILE: server.runtime === 'node' ? 'index.js' : 'index.html',
  });
  const [envRows, setEnvRows] = useState<EnvRow[]>([]);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [livePhase, setLivePhase] = useState<RuntimePhase>(
    server.phase || (server.isRunning ? 'running' : 'stopped')
  );
  const [lastLogLine, setLastLogLine] = useState<string | null>(null);
  const [savingMode, setSavingMode] = useState<'save' | 'restart' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadStartup = useCallback(() => {
    setLoading(true);
    apiRequest<ServerStartupResponse>(`/api/servers/${server.uuid}/startup`)
      .then((res) => {
        setDockerImages(res.dockerImages || []);
        setDockerImage(res.startup.dockerImage);
        setStartupCommand(res.startup.startupCommand);
        const vars = res.startup.variables || {};
        setVariables(vars);
        if (
          vars.GIT_ADDRESS ||
          vars.BRANCH ||
          vars.NODE_ARGS ||
          vars.USER_UPLOAD === '1' ||
          (vars.NPM_COMMAND && vars.NPM_COMMAND !== 'start')
        ) {
          setShowAdvanced(true);
        }
        const customEntries = Object.entries(res.startup.customEnv || {}).map(([key, value], idx) => ({
          id: `${idx}-${key}`,
          key,
          value,
        }));
        setEnvRows(customEntries);
      })
      .catch((err) => {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : 'Failed to load startup settings.',
        });
      })
      .finally(() => setLoading(false));
  }, [server.uuid]);

  useEffect(() => {
    loadStartup();
  }, [loadStartup]);

  // Real-time status & deployment feedback stream while on Startup tab
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      if (!active || controller.signal.aborted) return;
      const token = getAuthToken();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;

      try {
        const res = await fetch(`/api/servers/${server.uuid}/logs/stream`, {
          credentials: 'include',
          headers,
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new Error('Stream unavailable');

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
                setLivePhase(payload.phase);
                if (payload.logs?.length) {
                  setLastLogLine(payload.logs[payload.logs.length - 1]);
                }
              } else if (payload.type === 'log') {
                setLastLogLine(payload.line);
              } else if (payload.type === 'status') {
                setLivePhase(payload.phase);
                if (payload.phase === 'running' || payload.phase === 'stopped' || payload.phase === 'crashed') {
                  onUpdated();
                }
              } else if (payload.type === 'clear') {
                setLastLogLine(null);
              }
            } catch {
              // ignore malformed SSE chunk
            }
          }
        }
      } catch {
        // ignore abort/network close
      }

      if (active && !controller.signal.aborted) {
        reconnectTimer = setTimeout(() => {
          void connect();
        }, 2000);
      }
    };

    void connect();

    return () => {
      active = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      controller.abort();
    };
  }, [server.uuid, onUpdated]);

  const selectedImageMeta = useMemo(
    () => dockerImages.find((img) => img.id === dockerImage),
    [dockerImages, dockerImage]
  );

  const activeRuntime: 'node' | 'static' =
    selectedImageMeta?.runtime || (dockerImage.includes('static-web') ? 'static' : 'node');

  const primaryAlloc = server.allocations[0];

  const resolvedPreview = useMemo(
    () => resolvePreviewCommand(startupCommand, variables, primaryAlloc?.port),
    [startupCommand, variables, primaryAlloc?.port]
  );

  const updateVariable = (key: string, value: string) => {
    setVariables((prev) => ({ ...prev, [key]: value }));
  };

  const handleDockerImageChange = (nextImageId: string) => {
    const prevMeta = dockerImages.find((img) => img.id === dockerImage);
    const nextMeta = dockerImages.find((img) => img.id === nextImageId);
    setDockerImage(nextImageId);
    if (!nextMeta) return;

    if (prevMeta && prevMeta.runtime !== nextMeta.runtime) {
      setStartupCommand(nextMeta.defaultCommand);
      setVariables((prev): Record<string, string> => {
        if (nextMeta.runtime === 'node') {
          return {
            MAIN_FILE:
              !prev.MAIN_FILE || prev.MAIN_FILE === 'index.html' ? 'index.js' : prev.MAIN_FILE,
            NODE_ARGS: prev.NODE_ARGS ?? '',
            NODE_ENV: prev.NODE_ENV || 'production',
            BUILD_COMMAND: prev.BUILD_COMMAND ?? '',
            NPM_COMMAND: prev.NPM_COMMAND || 'start',
            AUTO_INSTALL: prev.AUTO_INSTALL || '0',
            AUTO_UPDATE: prev.AUTO_UPDATE || '0',
            GIT_ADDRESS: prev.GIT_ADDRESS ?? '',
            BRANCH: prev.BRANCH ?? '',
            USER_UPLOAD: prev.USER_UPLOAD || '0',
          };
        }
        return {
          MAIN_FILE:
            !prev.MAIN_FILE || prev.MAIN_FILE === 'index.js' || prev.MAIN_FILE === 'server.js'
              ? 'index.html'
              : prev.MAIN_FILE,
          FALLBACK_FILE: nextMeta.spaMode ? 'index.html' : '404.html',
          CACHE_CONTROL: prev.CACHE_CONTROL || 'no-cache',
          AUTO_UPDATE: prev.AUTO_UPDATE || '0',
          GIT_ADDRESS: prev.GIT_ADDRESS ?? '',
          BRANCH: prev.BRANCH ?? '',
          USER_UPLOAD: prev.USER_UPLOAD || '0',
        };
      });
    } else if (nextMeta.runtime === 'static') {
      setVariables((prev) => ({
        ...prev,
        FALLBACK_FILE: nextMeta.spaMode ? 'index.html' : prev.FALLBACK_FILE || '404.html',
      }));
    }
  };

  const handleResetDefault = () => {
    if (activeRuntime === 'node') {
      setStartupCommand('node {{NODE_ARGS}} {{MAIN_FILE}}');
      setVariables({
        MAIN_FILE: 'index.js',
        NODE_ARGS: '',
        NODE_ENV: 'production',
        BUILD_COMMAND: '',
        NPM_COMMAND: 'start',
        AUTO_INSTALL: '0',
        AUTO_UPDATE: '0',
        GIT_ADDRESS: '',
        BRANCH: '',
        USER_UPLOAD: '0',
      });
    } else {
      setStartupCommand('static-serve {{MAIN_FILE}}');
      setVariables({
        MAIN_FILE: 'index.html',
        FALLBACK_FILE: selectedImageMeta?.spaMode ? 'index.html' : '404.html',
        CACHE_CONTROL: 'no-cache',
        AUTO_UPDATE: '0',
        GIT_ADDRESS: '',
        BRANCH: '',
        USER_UPLOAD: '0',
      });
    }
    setNotice(null);
  };

  const handleSave = (andRestart: boolean) => {
    setSavingMode(andRestart ? 'restart' : 'save');
    setNotice(null);

    const customEnv: Record<string, string> = {};
    const seenKeys = new Set<string>();
    for (const row of envRows) {
      const k = row.key.trim();
      if (!k) continue;
      if (seenKeys.has(k)) {
        setNotice({
          type: 'error',
          text: `Duplicate environment variable key "${k}".`,
        });
        setSavingMode(null);
        return;
      }
      seenKeys.add(k);
      customEnv[k] = row.value;
    }

    apiRequest<{ message: string; resolvedCommand: string }>(
      `/api/servers/${server.uuid}/startup`,
      {
        method: 'PUT',
        body: JSON.stringify({
          dockerImage,
          startupCommand,
          variables,
          customEnv,
          restart: andRestart,
        }),
      }
    )
      .then((res) => {
        setNotice({
          type: 'success',
          text: res.message || 'Startup configuration saved.',
        });
        onUpdated();
      })
      .catch((err) => {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : 'Failed to save startup configuration.',
        });
      })
      .finally(() => setSavingMode(null));
  };

  const handleCopyCommand = () => {
    if (!resolvedPreview) return;
    navigator.clipboard
      ?.writeText(resolvedPreview)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      })
      .catch(() => {});
  };

  const handleAddEnvRow = () => {
    setEnvRows((prev) => [
      ...prev,
      { id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, key: '', value: '' },
    ]);
  };

  const handleUpdateEnvRow = (id: string, field: 'key' | 'value', val: string) => {
    setEnvRows((prev) => prev.map((r) => (r.id === id ? { ...r, [field]: val } : r)));
  };

  const handleRemoveEnvRow = (id: string) => {
    setEnvRows((prev) => prev.filter((r) => r.id !== id));
  };

  const handleDeleteServer = () => {
    setDeleting(true);
    setNotice(null);
    apiRequest(`/api/servers/${server.uuid}`, { method: 'DELETE' })
      .then(() => onDeleted())
      .catch((err) => {
        setNotice({
          type: 'error',
          text: err instanceof Error ? err.message : 'Failed to delete server.',
        });
        setDeleting(false);
      });
  };

  if (loading) {
    return (
      <div className="py-12 text-center text-sm text-neutral-400">
        Loading startup configuration...
      </div>
    );
  }

  const phaseBadgeClass =
    livePhase === 'running'
      ? 'bg-green-900/50 text-green-300'
      : livePhase === 'installing' || livePhase === 'building' || livePhase === 'starting'
      ? 'bg-blue-900/50 text-blue-300'
      : livePhase === 'crashed'
      ? 'bg-red-900/50 text-red-300'
      : 'bg-neutral-900 text-neutral-400';

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-lg font-bold text-neutral-100">Startup</h2>
            <span className={`font-mono text-xs px-2 py-0.5 rounded ${phaseBadgeClass}`}>
              {livePhase}
            </span>
          </div>
          <p className="text-sm text-neutral-400 mt-0.5">
            Atur runtime, startup command, GitHub repo, dan environment server.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto shrink-0">
          <button
            type="button"
            disabled={savingMode !== null}
            onClick={handleResetDefault}
            className="min-h-[38px] px-3 py-1.5 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-300 rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition disabled:opacity-50"
          >
            <RotateCcw className="w-3.5 h-3.5 shrink-0" />
            Reset
          </button>
          <button
            type="button"
            disabled={savingMode !== null}
            onClick={() => handleSave(false)}
            className="flex-1 sm:flex-initial min-h-[38px] px-4 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5 shrink-0" />
            {savingMode === 'save' ? 'Saving...' : 'Save'}
          </button>
          <button
            type="button"
            disabled={savingMode !== null}
            onClick={() => handleSave(true)}
            className="flex-1 sm:flex-initial min-h-[38px] px-4 py-1.5 bg-green-600 hover:bg-green-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition disabled:opacity-50"
          >
            <RotateCw className="w-3.5 h-3.5 shrink-0" />
            {savingMode === 'restart' ? 'Restarting...' : 'Save & Restart'}
          </button>
        </div>
      </div>

      {notice && (
        <div
          role="alert"
          className={`p-3 rounded text-sm border flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${
            notice.type === 'success'
              ? 'bg-green-900/40 border-green-600 text-green-200'
              : 'bg-red-900/50 border-red-500 text-red-200'
          }`}
        >
          <span>{notice.text}</span>
          {notice.type === 'success' && onOpenConsole && (
            <button
              type="button"
              onClick={onOpenConsole}
              className="self-start sm:self-auto px-3 py-1 bg-neutral-900/70 hover:bg-neutral-900 border border-neutral-600 rounded text-xs font-medium text-neutral-100 whitespace-nowrap"
            >
              Open Console
            </button>
          )}
        </div>
      )}

      {(livePhase === 'installing' || livePhase === 'building' || livePhase === 'starting') && lastLogLine && (
        <div className="bg-neutral-950 border border-blue-800/60 rounded px-3.5 py-2.5 flex items-center justify-between gap-3">
          <code className="font-mono text-xs text-blue-200 truncate">{lastLogLine}</code>
          {onOpenConsole && (
            <button
              type="button"
              onClick={onOpenConsole}
              className="text-xs text-blue-400 hover:text-blue-300 font-medium whitespace-nowrap shrink-0"
            >
              Live Output →
            </button>
          )}
        </div>
      )}

      {/* Main Settings Card */}
      <div className="bg-neutral-800/80 border border-neutral-700/60 rounded p-4 sm:p-5 space-y-5">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label htmlFor="startup-runtime-image" className="block text-xs font-semibold text-neutral-400 uppercase mb-1.5">
              Runtime
            </label>
            <select
              id="startup-runtime-image"
              value={dockerImage}
              onChange={(e) => handleDockerImageChange(e.target.value)}
              className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-xs sm:text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
            >
              {dockerImages.map((img) => (
                <option key={img.id} value={img.id}>
                  {img.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="var-main-file" className="block text-xs font-semibold text-neutral-400 uppercase mb-1.5">
              Main File
            </label>
            <input
              id="var-main-file"
              type="text"
              value={variables.MAIN_FILE ?? (activeRuntime === 'node' ? 'index.js' : 'index.html')}
              onChange={(e) => updateVariable('MAIN_FILE', e.target.value)}
              placeholder={activeRuntime === 'node' ? 'index.js' : 'index.html'}
              className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
            />
          </div>
        </div>

        <div className="space-y-2">
          <label htmlFor="startup-command-template" className="block text-xs font-semibold text-neutral-400 uppercase">
            Startup Command
          </label>
          <input
            id="startup-command-template"
            type="text"
            value={startupCommand}
            onChange={(e) => setStartupCommand(e.target.value)}
            placeholder={
              activeRuntime === 'node'
                ? 'node {{NODE_ARGS}} {{MAIN_FILE}}'
                : 'static-serve {{MAIN_FILE}}'
            }
            className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
          />

          <div className="bg-neutral-950 border border-neutral-800 rounded px-3 py-2 flex items-center justify-between gap-2">
            <code className="font-mono text-xs text-neutral-300 break-all">
              {resolvedPreview || '—'}
            </code>
            <button
              type="button"
              onClick={handleCopyCommand}
              aria-label="Copy resolved startup command"
              className="px-2 py-1 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-300 rounded text-xs font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition"
            >
              {copied ? <Check className="w-3 h-3 text-green-400" /> : <Copy className="w-3 h-3" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>

        {activeRuntime === 'node' ? (
          <>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-neutral-700/50">
              <div>
                <label htmlFor="var-build-cmd" className="block text-xs font-semibold text-neutral-400 uppercase mb-1.5">
                  Build Command (Opsional)
                </label>
                <input
                  id="var-build-cmd"
                  type="text"
                  value={variables.BUILD_COMMAND ?? ''}
                  onChange={(e) => updateVariable('BUILD_COMMAND', e.target.value)}
                  placeholder="npm run build"
                  className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label htmlFor="var-node-env" className="block text-xs font-semibold text-neutral-400 uppercase mb-1.5">
                  Node Environment
                </label>
                <select
                  id="var-node-env"
                  value={variables.NODE_ENV || 'production'}
                  onChange={(e) => updateVariable('NODE_ENV', e.target.value)}
                  className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
                >
                  <option value="production">production</option>
                  <option value="development">development</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="flex items-center justify-between gap-3 bg-neutral-900/70 border border-neutral-700/70 rounded px-3.5 py-2.5 cursor-pointer">
                <div className="min-w-0">
                  <span className="block text-xs font-semibold text-neutral-200">Auto Install Packages</span>
                  <span className="block text-xs text-neutral-500 font-mono">npm install</span>
                </div>
                <input
                  type="checkbox"
                  checked={variables.AUTO_INSTALL === '1'}
                  onChange={(e) => updateVariable('AUTO_INSTALL', e.target.checked ? '1' : '0')}
                  className="w-4 h-4 accent-blue-600 shrink-0"
                />
              </label>

              <label className="flex items-center justify-between gap-3 bg-neutral-900/70 border border-neutral-700/70 rounded px-3.5 py-2.5 cursor-pointer">
                <div className="min-w-0">
                  <span className="block text-xs font-semibold text-neutral-200">Auto Update (Git Pull)</span>
                  <span className="block text-xs text-neutral-500 font-mono">git pull / clone</span>
                </div>
                <input
                  type="checkbox"
                  checked={variables.AUTO_UPDATE === '1'}
                  onChange={(e) => updateVariable('AUTO_UPDATE', e.target.checked ? '1' : '0')}
                  className="w-4 h-4 accent-blue-600 shrink-0"
                />
              </label>
            </div>
          </>
        ) : (
          <div className="space-y-4 pt-2 border-t border-neutral-700/50">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="var-static-fallback" className="block text-xs font-semibold text-neutral-400 uppercase mb-1.5">
                  Fallback / 404 File
                </label>
                <input
                  id="var-static-fallback"
                  type="text"
                  value={variables.FALLBACK_FILE ?? '404.html'}
                  onChange={(e) => updateVariable('FALLBACK_FILE', e.target.value)}
                  placeholder="404.html"
                  className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label htmlFor="var-static-cache" className="block text-xs font-semibold text-neutral-400 uppercase mb-1.5">
                  Cache-Control Header
                </label>
                <input
                  id="var-static-cache"
                  type="text"
                  value={variables.CACHE_CONTROL ?? 'no-cache'}
                  onChange={(e) => updateVariable('CACHE_CONTROL', e.target.value)}
                  placeholder="no-cache"
                  className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
                />
              </div>
            </div>

            <label className="flex items-center justify-between gap-3 bg-neutral-900/70 border border-neutral-700/70 rounded px-3.5 py-2.5 cursor-pointer">
              <div className="min-w-0">
                <span className="block text-xs font-semibold text-neutral-200">Auto Update (Git Pull)</span>
                <span className="block text-xs text-neutral-500 font-mono">git pull / clone</span>
              </div>
              <input
                type="checkbox"
                checked={variables.AUTO_UPDATE === '1'}
                onChange={(e) => updateVariable('AUTO_UPDATE', e.target.checked ? '1' : '0')}
                className="w-4 h-4 accent-blue-600 shrink-0"
              />
            </label>
          </div>
        )}

        <div className="pt-1 border-t border-neutral-700/50">
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="text-xs font-medium text-neutral-400 hover:text-neutral-200 inline-flex items-center gap-1.5 py-1 transition"
          >
            {showAdvanced ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            Advanced &amp; GitHub Options
          </button>

          {showAdvanced && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-3 pt-3 border-t border-neutral-700/40">
              <div>
                <label htmlFor="var-git-address" className="block text-xs font-semibold text-neutral-400 uppercase mb-1.5">
                  GitHub Repo URL
                </label>
                <input
                  id="var-git-address"
                  type="url"
                  value={variables.GIT_ADDRESS ?? ''}
                  onChange={(e) => updateVariable('GIT_ADDRESS', e.target.value)}
                  placeholder="https://github.com/username/repo.git"
                  className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label htmlFor="var-git-branch" className="block text-xs font-semibold text-neutral-400 uppercase mb-1.5">
                  Git Branch (Opsional)
                </label>
                <input
                  id="var-git-branch"
                  type="text"
                  value={variables.BRANCH ?? ''}
                  onChange={(e) => updateVariable('BRANCH', e.target.value)}
                  placeholder="main"
                  className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
                />
              </div>

              {activeRuntime === 'node' && (
                <>
                  <div>
                    <label htmlFor="var-npm-cmd" className="block text-xs font-semibold text-neutral-400 uppercase mb-1.5">
                      NPM Script Name
                    </label>
                    <input
                      id="var-npm-cmd"
                      type="text"
                      value={variables.NPM_COMMAND ?? 'start'}
                      onChange={(e) => updateVariable('NPM_COMMAND', e.target.value)}
                      placeholder="start"
                      className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
                    />
                  </div>

                  <div>
                    <label htmlFor="var-node-args" className="block text-xs font-semibold text-neutral-400 uppercase mb-1.5">
                      Node.js Arguments
                    </label>
                    <input
                      id="var-node-args"
                      type="text"
                      value={variables.NODE_ARGS ?? ''}
                      onChange={(e) => updateVariable('NODE_ARGS', e.target.value)}
                      placeholder="--max-old-space-size=512"
                      className="w-full min-h-[40px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                </>
              )}

              <label className="md:col-span-2 flex items-center justify-between gap-3 bg-neutral-900/70 border border-neutral-700/70 rounded px-3.5 py-2.5 cursor-pointer">
                <div className="min-w-0">
                  <span className="block text-xs font-semibold text-neutral-200">User Uploaded Files Only</span>
                  <span className="block text-xs text-neutral-500">
                    Lewati Git clone/pull agar file hasil edit File Manager tidak tertimpa.
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={variables.USER_UPLOAD === '1'}
                  onChange={(e) => updateVariable('USER_UPLOAD', e.target.checked ? '1' : '0')}
                  className="w-4 h-4 accent-blue-600 shrink-0"
                />
              </label>
            </div>
          )}
        </div>
      </div>

      {/* Environment Variables Card */}
      <div className="bg-neutral-800/80 border border-neutral-700/60 rounded p-4 sm:p-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-neutral-100 uppercase">Environment Variables</h3>
            <p className="text-xs text-neutral-400 mt-0.5">
              <span className="font-mono">PORT</span> dan <span className="font-mono">HOST</span> terisi otomatis oleh sistem.
            </p>
          </div>
          <button
            type="button"
            onClick={handleAddEnvRow}
            className="min-h-[36px] px-3 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-100 rounded text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 self-start sm:self-auto transition"
          >
            <Plus className="w-3.5 h-3.5 shrink-0" />
            Add Variable
          </button>
        </div>

        <div className="divide-y divide-neutral-700/50 border border-neutral-700/60 rounded bg-neutral-900/50">
          <div className="grid grid-cols-12 gap-2 px-3 py-2 text-xs font-mono items-center">
            <span className="col-span-5 sm:col-span-4 text-neutral-300 font-semibold truncate">PORT</span>
            <span className="col-span-5 sm:col-span-6 text-neutral-400 tabular-nums truncate">
              {primaryAlloc ? String(primaryAlloc.port) : 'auto'}
            </span>
            <span className="col-span-2 text-right text-neutral-500">System</span>
          </div>
          <div className="grid grid-cols-12 gap-2 px-3 py-2 text-xs font-mono items-center">
            <span className="col-span-5 sm:col-span-4 text-neutral-300 font-semibold truncate">HOST</span>
            <span className="col-span-5 sm:col-span-6 text-neutral-400 tabular-nums truncate">
              {primaryAlloc ? primaryAlloc.ip : '127.0.0.1'}
            </span>
            <span className="col-span-2 text-right text-neutral-500">System</span>
          </div>

          {envRows.map((row) => (
            <div key={row.id} className="grid grid-cols-1 sm:grid-cols-12 gap-2 p-2.5 items-center">
              <input
                type="text"
                aria-label="Environment variable key"
                value={row.key}
                onChange={(e) => handleUpdateEnvRow(row.id, 'key', e.target.value)}
                placeholder="KEY_NAME"
                className="sm:col-span-4 min-h-[36px] bg-neutral-900 border border-neutral-600 rounded px-2.5 py-1.5 font-mono text-xs text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <input
                type="text"
                aria-label="Environment variable value"
                value={row.value}
                onChange={(e) => handleUpdateEnvRow(row.id, 'value', e.target.value)}
                placeholder="value"
                className="sm:col-span-6 min-h-[36px] bg-neutral-900 border border-neutral-600 rounded px-2.5 py-1.5 font-mono text-xs text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <div className="sm:col-span-2 flex justify-end">
                <button
                  type="button"
                  onClick={() => handleRemoveEnvRow(row.id)}
                  aria-label={`Remove variable ${row.key || 'row'}`}
                  className="min-h-[36px] px-2.5 py-1.5 bg-neutral-800 hover:bg-red-900/60 border border-neutral-700 hover:border-red-500/60 text-neutral-300 hover:text-red-200 rounded text-xs inline-flex items-center gap-1 whitespace-nowrap transition"
                >
                  <Trash2 className="w-3.5 h-3.5 shrink-0" />
                  Remove
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Delete Server Card */}
      <div className="bg-neutral-800/80 border border-red-900/50 rounded p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h3 className="text-sm font-bold text-red-400 uppercase">Delete Server</h3>
          <p className="text-xs text-neutral-400 mt-0.5">
            Hapus server, seluruh file project, dan konfigurasi domain yang terpasang secara permanen.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {confirmDelete ? (
            <>
              <button
                type="button"
                disabled={deleting || savingMode !== null}
                onClick={handleDeleteServer}
                className="min-h-[38px] px-4 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-xs sm:text-sm font-medium whitespace-nowrap disabled:opacity-50"
              >
                {deleting ? 'Deleting...' : 'Confirm Delete'}
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
                className="min-h-[38px] px-4 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-200 rounded text-xs sm:text-sm font-medium whitespace-nowrap"
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={savingMode !== null}
              onClick={() => setConfirmDelete(true)}
              aria-label={`Delete server ${server.name}`}
              className="w-full sm:w-auto min-h-[38px] px-4 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50"
            >
              <Trash2 className="w-4 h-4 shrink-0" />
              Delete Server
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
