import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Copy, Plus, RotateCcw, RotateCw, Save, Trash2 } from 'lucide-react';
import {
  apiRequest,
  type DockerImageOption,
  type ServerStartupResponse,
  type VpsServer,
} from '../api/client';

interface ServerStartupProps {
  server: VpsServer;
  onUpdated: () => void;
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

export default function ServerStartup({ server, onUpdated }: ServerStartupProps) {
  const [loading, setLoading] = useState(true);
  const [dockerImages, setDockerImages] = useState<DockerImageOption[]>([]);
  const [dockerImage, setDockerImage] = useState('ghcr.io/parkervcp/yolks:nodejs_20');
  const [startupCommand, setStartupCommand] = useState('node {{NODE_ARGS}} {{MAIN_FILE}}');
  const [variables, setVariables] = useState<Record<string, string>>({
    MAIN_FILE: server.runtime === 'node' ? 'index.js' : 'index.html',
  });
  const [envRows, setEnvRows] = useState<EnvRow[]>([]);

  const [savingMode, setSavingMode] = useState<'save' | 'restart' | null>(null);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadStartup = useCallback(() => {
    setLoading(true);
    apiRequest<ServerStartupResponse>(`/api/servers/${server.uuid}/startup`)
      .then((res) => {
        setDockerImages(res.dockerImages || []);
        setDockerImage(res.startup.dockerImage);
        setStartupCommand(res.startup.startupCommand);
        setVariables(res.startup.variables || {});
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
      });
    }
    setNotice(null);
  };

  const handleSave = (andRestart: boolean) => {
    setSavingMode(andRestart ? 'restart' : 'save');
    setNotice(null);

    const customEnv: Record<string, string> = {};
    for (const row of envRows) {
      const k = row.key.trim();
      if (k) {
        customEnv[k] = row.value;
      }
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
    navigator.clipboard?.writeText(resolvedPreview).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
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

  if (loading) {
    return (
      <div className="py-12 text-center text-sm text-neutral-400">
        Loading startup configuration...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-neutral-100">Startup</h2>
          <p className="text-sm text-neutral-400 mt-0.5">
            Atur perintah startup, Docker image, main file, dan environment variables server.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={savingMode !== null}
            onClick={handleResetDefault}
            className="min-h-[40px] px-3.5 py-2 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-200 rounded text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition disabled:opacity-50"
          >
            <RotateCcw className="w-4 h-4 shrink-0" />
            Reset Default
          </button>
          <button
            type="button"
            disabled={savingMode !== null}
            onClick={() => handleSave(false)}
            className="min-h-[40px] px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition disabled:opacity-50"
          >
            <Save className="w-4 h-4 shrink-0" />
            {savingMode === 'save' ? 'Saving...' : 'Save Changes'}
          </button>
          <button
            type="button"
            disabled={savingMode !== null}
            onClick={() => handleSave(true)}
            className="min-h-[40px] px-4 py-2 bg-green-600 hover:bg-green-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition disabled:opacity-50"
          >
            <RotateCw className="w-4 h-4 shrink-0" />
            {savingMode === 'restart' ? 'Restarting...' : 'Save & Restart'}
          </button>
        </div>
      </div>

      {notice && (
        <div
          role="alert"
          className={`p-3 rounded text-sm border ${
            notice.type === 'success'
              ? 'bg-green-900/40 border-green-600 text-green-200'
              : 'bg-red-900/50 border-red-500 text-red-200'
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* Top Row: Startup Command + Docker Image */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        <div className="lg:col-span-7 bg-neutral-800/80 border border-neutral-700/70 rounded p-5 flex flex-col justify-between gap-4">
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-bold text-neutral-100 uppercase tracking-wide">
                Startup Command
              </h3>
              <span className="text-xs font-mono text-neutral-400">
                {activeRuntime === 'node' ? 'Node.js Runtime' : 'Static Web Runtime'}
              </span>
            </div>

            <div className="bg-neutral-950 border border-neutral-800 rounded px-3.5 py-3 flex items-center justify-between gap-3">
              <code className="font-mono text-xs sm:text-sm text-neutral-100 break-all">
                {resolvedPreview || '—'}
              </code>
              <button
                type="button"
                onClick={handleCopyCommand}
                aria-label="Copy resolved startup command"
                className="px-2.5 py-1.5 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-300 rounded text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-green-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>

            <div>
              <label
                htmlFor="startup-command-template"
                className="block text-xs font-semibold text-neutral-400 mb-1.5"
              >
                Command Template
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
                className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-neutral-700/50">
            <span className="text-xs text-neutral-500 mr-1">Presets:</span>
            {activeRuntime === 'node' ? (
              <>
                <button
                  type="button"
                  onClick={() => setStartupCommand('node {{NODE_ARGS}} {{MAIN_FILE}}')}
                  className="px-2.5 py-1 bg-neutral-900 hover:bg-neutral-700 border border-neutral-700 text-neutral-300 rounded text-xs font-mono whitespace-nowrap transition"
                >
                  node {'{{MAIN_FILE}}'}
                </button>
                <button
                  type="button"
                  onClick={() => setStartupCommand('npm run {{NPM_COMMAND}}')}
                  className="px-2.5 py-1 bg-neutral-900 hover:bg-neutral-700 border border-neutral-700 text-neutral-300 rounded text-xs font-mono whitespace-nowrap transition"
                >
                  npm run {'{{NPM_COMMAND}}'}
                </button>
                <button
                  type="button"
                  onClick={() => setStartupCommand('node --watch {{MAIN_FILE}}')}
                  className="px-2.5 py-1 bg-neutral-900 hover:bg-neutral-700 border border-neutral-700 text-neutral-300 rounded text-xs font-mono whitespace-nowrap transition"
                >
                  node --watch
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setStartupCommand('static-serve {{MAIN_FILE}}')}
                className="px-2.5 py-1 bg-neutral-900 hover:bg-neutral-700 border border-neutral-700 text-neutral-300 rounded text-xs font-mono whitespace-nowrap transition"
              >
                static-serve {'{{MAIN_FILE}}'}
              </button>
            )}
          </div>
        </div>

        <div className="lg:col-span-5 bg-neutral-800/80 border border-neutral-700/70 rounded p-5 flex flex-col justify-between gap-4">
          <div className="space-y-3">
            <h3 className="text-sm font-bold text-neutral-100 uppercase tracking-wide">
              Docker Image
            </h3>
            <select
              aria-label="Docker Image"
              value={dockerImage}
              onChange={(e) => handleDockerImageChange(e.target.value)}
              className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-xs sm:text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
            >
              {dockerImages.map((img) => (
                <option key={img.id} value={img.id}>
                  {img.label}
                </option>
              ))}
            </select>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Pilih image runtime yang digunakan untuk menjalankan instance server ini. Mengubah image antara Node.js dan Static Web akan menyesuaikan perintah startup secara otomatis.
            </p>
          </div>

          <div className="pt-3 border-t border-neutral-700/50 flex items-center justify-between text-xs text-neutral-400">
            <span>Selected Image</span>
            <span className="font-mono text-neutral-200 truncate max-w-[220px]">{dockerImage}</span>
          </div>
        </div>
      </div>

      {/* Variables Section */}
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-1">
          <div>
            <h3 className="text-base font-bold text-neutral-100">Variables</h3>
            <p className="text-xs text-neutral-400 mt-0.5">
              Variabel startup yang otomatis disisipkan ke command dan runtime environment.
            </p>
          </div>
        </div>

        {activeRuntime === 'node' ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {/* MAIN_FILE */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="var-main-file" className="text-sm font-bold text-neutral-100">
                  Main File
                </label>
                <span className="text-xs font-mono text-neutral-400">MAIN_FILE · Required</span>
              </div>
              <input
                id="var-main-file"
                type="text"
                value={variables.MAIN_FILE ?? 'index.js'}
                onChange={(e) => updateVariable('MAIN_FILE', e.target.value)}
                placeholder="index.js"
                className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <p className="text-xs text-neutral-400 leading-relaxed">
                File utama yang dijalankan saat server start (default: <span className="font-mono text-neutral-300">index.js</span>). Bisa diganti ke <span className="font-mono text-neutral-300">server.js</span>, <span className="font-mono text-neutral-300">bot.js</span>, atau <span className="font-mono text-neutral-300">dist/main.js</span>.
              </p>
            </div>

            {/* NODE_ARGS */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="var-node-args" className="text-sm font-bold text-neutral-100">
                  Node.js Arguments
                </label>
                <span className="text-xs font-mono text-neutral-400">NODE_ARGS · Optional</span>
              </div>
              <input
                id="var-node-args"
                type="text"
                value={variables.NODE_ARGS ?? ''}
                onChange={(e) => updateVariable('NODE_ARGS', e.target.value)}
                placeholder="contoh: --max-old-space-size=512"
                className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <p className="text-xs text-neutral-400 leading-relaxed">
                Argumen tambahan untuk Node.js sebelum file utama (misal <span className="font-mono text-neutral-300">--env-file=.env</span>).
              </p>
            </div>

            {/* NODE_ENV */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="var-node-env" className="text-sm font-bold text-neutral-100">
                  Node Environment
                </label>
                <span className="text-xs font-mono text-neutral-400">NODE_ENV · String</span>
              </div>
              <select
                id="var-node-env"
                value={variables.NODE_ENV || 'production'}
                onChange={(e) => updateVariable('NODE_ENV', e.target.value)}
                className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              >
                <option value="production">production</option>
                <option value="development">development</option>
              </select>
              <p className="text-xs text-neutral-400 leading-relaxed">
                Menentukan nilai variabel <span className="font-mono text-neutral-300">NODE_ENV</span> saat aplikasi berjalan.
              </p>
            </div>

            {/* NPM_COMMAND */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="var-npm-cmd" className="text-sm font-bold text-neutral-100">
                  NPM Script Name
                </label>
                <span className="text-xs font-mono text-neutral-400">NPM_COMMAND · String</span>
              </div>
              <input
                id="var-npm-cmd"
                type="text"
                value={variables.NPM_COMMAND ?? 'start'}
                onChange={(e) => updateVariable('NPM_COMMAND', e.target.value)}
                placeholder="start"
                className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <p className="text-xs text-neutral-400 leading-relaxed">
                Nama script di <span className="font-mono text-neutral-300">package.json</span> ketika Startup Command memakai <span className="font-mono text-neutral-300">npm run {'{{NPM_COMMAND}}'}</span>.
              </p>
            </div>

            {/* AUTO_INSTALL */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-bold text-neutral-100">Auto Install Packages</span>
                <span className="text-xs font-mono text-neutral-400">AUTO_INSTALL · Boolean</span>
              </div>
              <div className="grid grid-cols-2 gap-2 p-1 bg-neutral-900 border border-neutral-700 rounded">
                <button
                  type="button"
                  onClick={() => updateVariable('AUTO_INSTALL', '0')}
                  className={`min-h-[36px] rounded text-xs font-medium transition ${
                    (variables.AUTO_INSTALL || '0') !== '1'
                      ? 'bg-neutral-700 text-white'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  Disabled (0)
                </button>
                <button
                  type="button"
                  onClick={() => updateVariable('AUTO_INSTALL', '1')}
                  className={`min-h-[36px] rounded text-xs font-medium transition ${
                    variables.AUTO_INSTALL === '1'
                      ? 'bg-blue-600 text-white'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  Enabled (1)
                </button>
              </div>
              <p className="text-xs text-neutral-400 leading-relaxed">
                Otomatis menjalankan <span className="font-mono text-neutral-300">npm install --omit=dev</span> sebelum server start jika ada <span className="font-mono text-neutral-300">package.json</span>.
              </p>
            </div>

            {/* AUTO_UPDATE */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-bold text-neutral-100">Auto Update (Git Pull)</span>
                <span className="text-xs font-mono text-neutral-400">AUTO_UPDATE · Boolean</span>
              </div>
              <div className="grid grid-cols-2 gap-2 p-1 bg-neutral-900 border border-neutral-700 rounded">
                <button
                  type="button"
                  onClick={() => updateVariable('AUTO_UPDATE', '0')}
                  className={`min-h-[36px] rounded text-xs font-medium transition ${
                    (variables.AUTO_UPDATE || '0') !== '1'
                      ? 'bg-neutral-700 text-white'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  Disabled (0)
                </button>
                <button
                  type="button"
                  onClick={() => updateVariable('AUTO_UPDATE', '1')}
                  className={`min-h-[36px] rounded text-xs font-medium transition ${
                    variables.AUTO_UPDATE === '1'
                      ? 'bg-blue-600 text-white'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  Enabled (1)
                </button>
              </div>
              <p className="text-xs text-neutral-400 leading-relaxed">
                Menarik update terbaru dari Git repository secara otomatis saat startup apabila folder <span className="font-mono text-neutral-300">.git</span> tersedia.
              </p>
            </div>

            {/* GIT_ADDRESS */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="var-git-address" className="text-sm font-bold text-neutral-100">
                  Git Repo Address
                </label>
                <span className="text-xs font-mono text-neutral-400">GIT_ADDRESS · Optional</span>
              </div>
              <input
                id="var-git-address"
                type="url"
                value={variables.GIT_ADDRESS ?? ''}
                onChange={(e) => updateVariable('GIT_ADDRESS', e.target.value)}
                placeholder="https://github.com/username/repository.git"
                className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <p className="text-xs text-neutral-400 leading-relaxed">
                URL repository Git HTTPS yang akan di-clone saat folder server masih kosong dan Auto Update aktif.
              </p>
            </div>

            {/* BRANCH */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="var-git-branch" className="text-sm font-bold text-neutral-100">
                  Git Branch
                </label>
                <span className="text-xs font-mono text-neutral-400">BRANCH · Optional</span>
              </div>
              <input
                id="var-git-branch"
                type="text"
                value={variables.BRANCH ?? ''}
                onChange={(e) => updateVariable('BRANCH', e.target.value)}
                placeholder="main"
                className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <p className="text-xs text-neutral-400 leading-relaxed">
                Branch Git yang digunakan saat clone repository (kosongkan untuk branch default).
              </p>
            </div>

            {/* USER_UPLOAD */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5 md:col-span-2">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-3">
                    <span className="text-sm font-bold text-neutral-100">User Uploaded Files</span>
                    <span className="text-xs font-mono text-neutral-400">USER_UPLOAD · Boolean</span>
                  </div>
                  <p className="text-xs text-neutral-400 mt-1">
                    Aktifkan bila kamu mengunggah dan mengedit file project langsung lewat File Manager tanpa sinkronisasi Git otomatis.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-2 p-1 bg-neutral-900 border border-neutral-700 rounded w-full sm:w-56 shrink-0">
                  <button
                    type="button"
                    onClick={() => updateVariable('USER_UPLOAD', '0')}
                    className={`min-h-[36px] rounded text-xs font-medium transition ${
                      (variables.USER_UPLOAD || '0') !== '1'
                        ? 'bg-neutral-700 text-white'
                        : 'text-neutral-400 hover:text-neutral-200'
                    }`}
                  >
                    No (0)
                  </button>
                  <button
                    type="button"
                    onClick={() => updateVariable('USER_UPLOAD', '1')}
                    className={`min-h-[36px] rounded text-xs font-medium transition ${
                      variables.USER_UPLOAD === '1'
                        ? 'bg-blue-600 text-white'
                        : 'text-neutral-400 hover:text-neutral-200'
                    }`}
                  >
                    Yes (1)
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {/* MAIN_FILE (Static) */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="var-static-main" className="text-sm font-bold text-neutral-100">
                  Main Index File
                </label>
                <span className="text-xs font-mono text-neutral-400">MAIN_FILE · Required</span>
              </div>
              <input
                id="var-static-main"
                type="text"
                value={variables.MAIN_FILE ?? 'index.html'}
                onChange={(e) => updateVariable('MAIN_FILE', e.target.value)}
                placeholder="index.html"
                className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <p className="text-xs text-neutral-400 leading-relaxed">
                File HTML utama yang ditampilkan saat pengunjung membuka root domain (<span className="font-mono text-neutral-300">/</span>).
              </p>
            </div>

            {/* FALLBACK_FILE */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="var-static-fallback" className="text-sm font-bold text-neutral-100">
                  Fallback / 404 File
                </label>
                <span className="text-xs font-mono text-neutral-400">FALLBACK_FILE · String</span>
              </div>
              <input
                id="var-static-fallback"
                type="text"
                value={variables.FALLBACK_FILE ?? '404.html'}
                onChange={(e) => updateVariable('FALLBACK_FILE', e.target.value)}
                placeholder="404.html"
                className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <p className="text-xs text-neutral-400 leading-relaxed">
                File fallback ketika rute tidak ditemukan (isi <span className="font-mono text-neutral-300">index.html</span> dan pilih image SPA untuk React/Vue Router).
              </p>
            </div>

            {/* CACHE_CONTROL */}
            <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-2.5 md:col-span-2">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="var-static-cache" className="text-sm font-bold text-neutral-100">
                  Cache-Control Header
                </label>
                <span className="text-xs font-mono text-neutral-400">CACHE_CONTROL · String</span>
              </div>
              <input
                id="var-static-cache"
                type="text"
                value={variables.CACHE_CONTROL ?? 'no-cache'}
                onChange={(e) => updateVariable('CACHE_CONTROL', e.target.value)}
                placeholder="no-cache"
                className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <p className="text-xs text-neutral-400 leading-relaxed">
                Header HTTP <span className="font-mono text-neutral-300">Cache-Control</span> untuk file statis (misal <span className="font-mono text-neutral-300">no-cache</span> atau <span className="font-mono text-neutral-300">public, max-age=3600</span>).
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Custom Environment Variables */}
      <div className="bg-neutral-800/80 border border-neutral-700/70 rounded p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-bold text-neutral-100">Environment Variables</h3>
            <p className="text-xs text-neutral-400 mt-0.5">
              Variabel sistem (<span className="font-mono">PORT</span>, <span className="font-mono">HOST</span>) terisi otomatis. Tambahkan variabel tambahan jika aplikasi membutuhkannya.
            </p>
          </div>
          <button
            type="button"
            onClick={handleAddEnvRow}
            className="min-h-[38px] px-3 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-100 rounded text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 self-start sm:self-auto transition"
          >
            <Plus className="w-4 h-4 shrink-0" />
            Add Variable
          </button>
        </div>

        <div className="divide-y divide-neutral-700/50 border border-neutral-700/60 rounded bg-neutral-900/50">
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 px-3.5 py-2.5 text-xs font-mono items-center">
            <span className="sm:col-span-4 text-neutral-300 font-semibold">PORT</span>
            <span className="sm:col-span-6 text-neutral-400 tabular-nums">
              {primaryAlloc ? String(primaryAlloc.port) : 'auto'}
            </span>
            <span className="sm:col-span-2 sm:text-right text-neutral-500">System</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 px-3.5 py-2.5 text-xs font-mono items-center">
            <span className="sm:col-span-4 text-neutral-300 font-semibold">HOST</span>
            <span className="sm:col-span-6 text-neutral-400 tabular-nums">
              {primaryAlloc ? primaryAlloc.ip : '127.0.0.1'}
            </span>
            <span className="sm:col-span-2 sm:text-right text-neutral-500">System</span>
          </div>

          {envRows.map((row) => (
            <div
              key={row.id}
              className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 p-3 items-center"
            >
              <input
                type="text"
                aria-label="Environment variable key"
                value={row.key}
                onChange={(e) => handleUpdateEnvRow(row.id, 'key', e.target.value)}
                placeholder="KEY_NAME"
                className="sm:col-span-4 min-h-[38px] bg-neutral-900 border border-neutral-600 rounded px-3 py-1.5 font-mono text-xs sm:text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <input
                type="text"
                aria-label="Environment variable value"
                value={row.value}
                onChange={(e) => handleUpdateEnvRow(row.id, 'value', e.target.value)}
                placeholder="value"
                className="sm:col-span-6 min-h-[38px] bg-neutral-900 border border-neutral-600 rounded px-3 py-1.5 font-mono text-xs sm:text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
              />
              <div className="sm:col-span-2 flex justify-end">
                <button
                  type="button"
                  onClick={() => handleRemoveEnvRow(row.id)}
                  aria-label={`Remove variable ${row.key || 'row'}`}
                  className="min-h-[38px] px-3 py-1.5 bg-neutral-800 hover:bg-red-900/60 border border-neutral-700 hover:border-red-500/60 text-neutral-300 hover:text-red-200 rounded text-xs inline-flex items-center gap-1.5 whitespace-nowrap transition"
                >
                  <Trash2 className="w-3.5 h-3.5 shrink-0" />
                  Remove
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
