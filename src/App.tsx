import React, { useEffect, useState } from 'react';
import { apiRequest, setAuthToken, type PanelUser, type VpsServer } from './api/client';
import AuthGate from './components/AuthGate';
import DomainManager from './components/DomainManager';
import FileExplorer from './components/FileExplorer';
import ServerConsole from './components/ServerConsole';
import ServerList from './components/ServerList';
import WebDomainAdmin from './components/WebDomainAdmin';
import { applyDocumentSeo } from './utils/seo';

type TopView = 'servers' | 'admin';
type ServerTab = 'console' | 'files' | 'domains';

export default function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [envPasscodeConfigured, setEnvPasscodeConfigured] = useState(false);
  const [user, setUser] = useState<PanelUser | null>(null);

  const [topView, setTopView] = useState<TopView>('servers');
  const [servers, setServers] = useState<VpsServer[]>([]);
  const [loadingServers, setLoadingServers] = useState(false);
  const [selectedUuid, setSelectedUuid] = useState<string | null>(null);
  const [serverTab, setServerTab] = useState<ServerTab>('console');

  useEffect(() => {
    apiRequest<{ initialized: boolean; envPasscodeConfigured: boolean; user: PanelUser | null }>('/api/auth/status')
      .then((res) => {
        setInitialized(res.initialized);
        setEnvPasscodeConfigured(res.envPasscodeConfigured);
        setUser(res.user);
      })
      .finally(() => setAuthChecked(true));
  }, []);

  const loadServers = () => {
    setLoadingServers(true);
    apiRequest<{ servers: VpsServer[] }>('/api/servers')
      .then((res) => {
        setServers(res.servers || []);
      })
      .finally(() => setLoadingServers(false));
  };

  useEffect(() => {
    if (user) {
      loadServers();
    }
  }, [user]);

  const activeServer = servers.find((s) => s.uuid === selectedUuid) || null;

  useEffect(() => {
    applyDocumentSeo({
      authenticated: Boolean(user),
      topView,
      serverName: activeServer?.name,
      serverTab,
    });
  }, [user, topView, activeServer?.name, serverTab]);

  const handleSignOut = () => {
    setAuthToken(null);
    setUser(null);
    setServers([]);
    setSelectedUuid(null);
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-neutral-900 flex items-center justify-center text-sm text-neutral-400">
        Loading cmnty...
      </div>
    );
  }

  if (!user) {
    return (
      <AuthGate
        initialized={initialized}
        envPasscodeConfigured={envPasscodeConfigured}
        onAuthenticated={(authedUser) => {
          setInitialized(true);
          setUser(authedUser);
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-neutral-900 text-neutral-200 flex flex-col">
      <header className="bg-neutral-950 border-b border-neutral-800 px-4 sm:px-6 py-3.5">
        <div className="max-w-6xl mx-auto flex items-center justify-between gap-3 sm:gap-8">
          <button
            type="button"
            onClick={() => {
              setTopView('servers');
              setSelectedUuid(null);
            }}
            className="text-sm sm:text-base font-bold text-neutral-100 tracking-tight whitespace-nowrap shrink-0"
          >
            cmnty
          </button>

          <nav aria-label="Primary navigation" className="flex items-center gap-3 sm:gap-6 text-xs sm:text-sm font-medium">
            <button
              type="button"
              onClick={() => {
                setTopView('servers');
                setSelectedUuid(null);
              }}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                topView === 'servers' ? 'text-white' : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              Servers
            </button>
            {user.rootAdmin && (
              <button
                type="button"
                onClick={() => setTopView('admin')}
                className={`whitespace-nowrap shrink-0 transition-colors ${
                  topView === 'admin' ? 'text-white' : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                Admin
              </button>
            )}
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <span className="hidden md:inline text-xs text-neutral-400 truncate max-w-[180px]">
              {user.email}
            </span>
            <button
              type="button"
              onClick={handleSignOut}
              className="px-2.5 sm:px-3 py-1.5 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-200 rounded text-xs font-medium whitespace-nowrap shrink-0"
            >
              Sign Out
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-5 sm:py-8">
        {topView === 'admin' ? (
          <WebDomainAdmin user={user} />
        ) : activeServer ? (
          <div className="space-y-6">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-neutral-800 pb-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs text-neutral-500">
                  <button
                    type="button"
                    onClick={() => setSelectedUuid(null)}
                    className="hover:text-neutral-300"
                  >
                    Servers
                  </button>
                  <span aria-hidden="true">/</span>
                  <span className="font-mono text-neutral-400">{activeServer.uuid}</span>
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
                  className={`flex-1 md:flex-initial px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 transition text-center ${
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
                  className={`flex-1 md:flex-initial px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 transition text-center ${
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
                  aria-selected={serverTab === 'domains'}
                  onClick={() => setServerTab('domains')}
                  className={`flex-1 md:flex-initial px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 transition text-center ${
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
                onDeleted={() => {
                  setSelectedUuid(null);
                  loadServers();
                }}
              />
            )}
            {serverTab === 'files' && <FileExplorer uuid={activeServer.uuid} />}
            {serverTab === 'domains' && (
              <DomainManager uuid={activeServer.uuid} allocations={activeServer.allocations} />
            )}
          </div>
        ) : (
          <ServerList
            servers={servers}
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
          />
        )}
      </main>
    </div>
  );
}
