import React, { useCallback, useEffect, useState } from 'react';
import {
  ApiError,
  apiRequest,
  setAuthToken,
  type AuthStatusResponse,
  type PanelUser,
  type VpsServer,
} from './api/client';
import AuthGate from './components/AuthGate';
import DomainManager from './components/DomainManager';
import FileExplorer from './components/FileExplorer';
import ServerConsole from './components/ServerConsole';
import ServerList from './components/ServerList';
import ServerStartup from './components/ServerStartup';
import WebDomainAdmin from './components/WebDomainAdmin';
import { applyDocumentSeo } from './utils/seo';

type TopView = 'servers' | 'admin';
type ServerTab = 'console' | 'files' | 'startup' | 'domains';

export default function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [initialized, setInitialized] = useState(false);
  const [envPasscodeConfigured, setEnvPasscodeConfigured] = useState(false);
  const [canRegister, setCanRegister] = useState(true);
  const [user, setUser] = useState<PanelUser | null>(null);

  const [topView, setTopView] = useState<TopView>('servers');
  const [servers, setServers] = useState<VpsServer[]>([]);
  const [loadingServers, setLoadingServers] = useState(false);
  const [serversError, setServersError] = useState<string | null>(null);
  const [selectedUuid, setSelectedUuid] = useState<string | null>(null);
  const [serverTab, setServerTab] = useState<ServerTab>('console');

  const checkAuthStatus = useCallback(() => {
    setAuthError(null);
    apiRequest<AuthStatusResponse>('/api/auth/status')
      .then((res) => {
        setInitialized(res.initialized);
        setEnvPasscodeConfigured(res.envPasscodeConfigured);
        setCanRegister(res.canRegister !== false);
        setUser(res.user);
      })
      .catch((err) => {
        setAuthError(err instanceof Error ? err.message : 'Gagal menghubungi server panel.');
      })
      .finally(() => setAuthChecked(true));
  }, []);

  useEffect(() => {
    checkAuthStatus();
  }, [checkAuthStatus]);

  const loadServers = useCallback(() => {
    setLoadingServers(true);
    setServersError(null);
    apiRequest<{ servers: VpsServer[] }>('/api/servers')
      .then((res) => {
        setServers(res.servers || []);
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) {
          setAuthToken(null);
          setUser(null);
          setServers([]);
          setSelectedUuid(null);
          return;
        }
        setServersError(err instanceof Error ? err.message : 'Gagal memuat daftar server.');
      })
      .finally(() => setLoadingServers(false));
  }, []);

  useEffect(() => {
    if (user) {
      loadServers();
    }
  }, [user, loadServers]);

  const activeServer = servers.find((s) => s.uuid === selectedUuid) || null;

  useEffect(() => {
    applyDocumentSeo({
      authenticated: Boolean(user),
      topView,
      serverName: activeServer?.name,
      serverTab,
    });
  }, [user, topView, activeServer?.name, serverTab]);

  const handleSignOut = async () => {
    await apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setAuthToken(null);
    setUser(null);
    setServers([]);
    setSelectedUuid(null);
    setTopView('servers');
    checkAuthStatus();
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-neutral-900 flex items-center justify-center px-4 text-sm text-neutral-400">
        Loading cmnty...
      </div>
    );
  }

  if (authError && !user) {
    return (
      <div className="min-h-screen bg-neutral-900 flex items-center justify-center px-4 py-10">
        <div className="w-full max-w-md bg-neutral-800 border border-neutral-700 rounded-lg p-6 space-y-4">
          <h1 className="text-lg font-bold text-neutral-100">Koneksi Panel Terbatas</h1>
          <p className="text-sm text-red-300 leading-relaxed">{authError}</p>
          <button
            type="button"
            onClick={() => {
              setAuthChecked(false);
              checkAuthStatus();
            }}
            className="w-full min-h-[42px] px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded text-sm font-medium transition"
          >
            Coba Lagi
          </button>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <AuthGate
        initialized={initialized}
        envPasscodeConfigured={envPasscodeConfigured}
        canRegister={canRegister}
        onAuthenticated={(authedUser) => {
          setInitialized(true);
          setUser(authedUser);
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-neutral-900 text-neutral-200 flex flex-col overflow-x-clip">
      <header className="bg-neutral-950 border-b border-neutral-800 px-4 sm:px-6 py-3">
        <div className="max-w-6xl mx-auto flex items-center justify-between gap-4 sm:gap-8">
          <button
            type="button"
            onClick={() => {
              setTopView('servers');
              setSelectedUuid(null);
              loadServers();
            }}
            className="text-base font-bold text-neutral-100 tracking-tight whitespace-nowrap shrink-0 py-1"
          >
            cmnty
          </button>

          <nav aria-label="Primary navigation" className="flex items-center gap-4 sm:gap-6 text-xs sm:text-sm font-medium min-w-0">
            <button
              type="button"
              onClick={() => {
                setTopView('servers');
                setSelectedUuid(null);
                loadServers();
              }}
              className={`whitespace-nowrap shrink-0 py-1 transition-colors ${
                topView === 'servers' ? 'text-white' : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              Servers
            </button>
            {user.rootAdmin && (
              <button
                type="button"
                onClick={() => setTopView('admin')}
                className={`whitespace-nowrap shrink-0 py-1 transition-colors ${
                  topView === 'admin' ? 'text-white' : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                Admin
              </button>
            )}
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <span className="hidden md:inline text-xs text-neutral-400 truncate max-w-[200px]">
              {user.email}
            </span>
            <button
              type="button"
              onClick={handleSignOut}
              className="px-3 py-1.5 min-h-[36px] bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-200 rounded text-xs font-medium whitespace-nowrap shrink-0 transition"
            >
              Sign Out
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-5 sm:py-8">
        {serversError && topView === 'servers' && !activeServer && (
          <div role="alert" className="mb-4 p-3 bg-red-900/50 border border-red-500 text-red-200 rounded text-sm flex items-center justify-between gap-3">
            <span>{serversError}</span>
            <button
              type="button"
              onClick={loadServers}
              className="px-3 py-1 bg-red-800/70 hover:bg-red-700 rounded text-xs font-medium whitespace-nowrap shrink-0"
            >
              Retry
            </button>
          </div>
        )}

        {topView === 'admin' ? (
          <WebDomainAdmin user={user} onUsersChanged={loadServers} />
        ) : activeServer ? (
          <div className="space-y-6">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-neutral-800 pb-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs text-neutral-500">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedUuid(null);
                      loadServers();
                    }}
                    className="hover:text-neutral-300 whitespace-nowrap"
                  >
                    Servers
                  </button>
                  <span aria-hidden="true">/</span>
                  <span className="font-mono text-neutral-400 truncate">{activeServer.uuid}</span>
                </div>
                <h1 className="text-lg sm:text-xl font-bold text-neutral-100 mt-1 break-words">
                  {activeServer.name}
                </h1>
              </div>

              <div
                role="tablist"
                aria-label="Server management sections"
                className="flex items-center gap-1 p-1 bg-neutral-800 rounded border border-neutral-700/60 w-full md:w-auto overflow-x-auto"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={serverTab === 'console'}
                  onClick={() => setServerTab('console')}
                  className={`flex-1 md:flex-initial min-h-[38px] px-3.5 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 transition text-center ${
                    serverTab === 'console'
                      ? 'bg-neutral-900 text-white'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  Console
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={serverTab === 'files'}
                  onClick={() => setServerTab('files')}
                  className={`flex-1 md:flex-initial min-h-[38px] px-3.5 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 transition text-center ${
                    serverTab === 'files'
                      ? 'bg-neutral-900 text-white'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  Files
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={serverTab === 'startup'}
                  onClick={() => setServerTab('startup')}
                  className={`flex-1 md:flex-initial min-h-[38px] px-3.5 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 transition text-center ${
                    serverTab === 'startup'
                      ? 'bg-neutral-900 text-white'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  Startup
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={serverTab === 'domains'}
                  onClick={() => setServerTab('domains')}
                  className={`flex-1 md:flex-initial min-h-[38px] px-3.5 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 transition text-center ${
                    serverTab === 'domains'
                      ? 'bg-neutral-900 text-white'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  Domains
                </button>
              </div>
            </div>

            {serverTab === 'console' && (
              <ServerConsole
                server={activeServer}
                onRefreshServer={loadServers}
              />
            )}
            {serverTab === 'files' && <FileExplorer uuid={activeServer.uuid} />}
            {serverTab === 'startup' && (
              <ServerStartup
                server={activeServer}
                onUpdated={loadServers}
                onOpenConsole={() => setServerTab('console')}
                onDeleted={() => {
                  setSelectedUuid(null);
                  loadServers();
                }}
              />
            )}
            {serverTab === 'domains' && (
              <DomainManager
                uuid={activeServer.uuid}
                allocations={activeServer.allocations}
                onChanged={loadServers}
              />
            )}
          </div>
        ) : (
          <ServerList
            servers={servers}
            currentUserId={user.id}
            isAdmin={Boolean(user.rootAdmin)}
            loading={loadingServers}
            onSelectServer={(uuid) => {
              setSelectedUuid(uuid);
              setServerTab('console');
            }}
            onCreated={(srv) => {
              loadServers();
              setSelectedUuid(srv.uuid);
              setServerTab('files');
            }}
            onDeleted={() => {
              loadServers();
            }}
          />
        )}
      </main>
    </div>
  );
}
