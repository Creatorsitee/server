import React, { useEffect, useState } from 'react';
import { apiRequest, type AdminConfigResponse, type PanelUser } from '../api/client';

interface WebDomainAdminProps {
  user: PanelUser;
}

export default function WebDomainAdmin({ user }: WebDomainAdminProps) {
  const [cfKey, setCfKey] = useState('');
  const [cfEmail, setCfEmail] = useState('');
  const [tunnelCname, setTunnelCname] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!user.rootAdmin) {
      setLoading(false);
      return;
    }
    apiRequest<AdminConfigResponse>('/api/application/extensions/webdomains/config')
      .then((res) => {
        setCfEmail(res.cf_email || '');
        setTunnelCname(res.tunnel_cname || '');
      })
      .catch((err) => {
        setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Failed to load config.' });
      })
      .finally(() => setLoading(false));
  }, [user.rootAdmin]);

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setNotice(null);
    apiRequest<{ message: string }>('/api/application/extensions/webdomains/config', {
      method: 'POST',
      body: JSON.stringify({
        cf_key: cfKey,
        cf_email: cfEmail,
        tunnel_cname: tunnelCname,
      }),
    })
      .then(() => {
        setCfKey('');
        setNotice({ type: 'success', text: 'Saved.' });
      })
      .catch(() => {
        setNotice({ type: 'error', text: 'Failed to save.' });
      })
      .finally(() => setSaving(false));
  };

  if (!user.rootAdmin) return <p className="p-6 text-red-500">Unauthorized.</p>;
  if (loading) return <p className="p-6 text-neutral-400">Loading...</p>;

  return (
    <div className="bg-neutral-800 rounded shadow p-5 sm:p-6 max-w-5xl mx-auto mt-2 sm:mt-8 border border-neutral-700">
      <h2 className="text-xl font-bold text-white mb-2">Custom Domains (Web)</h2>
      <p className="text-sm text-neutral-400 mb-6">
        Konfigurasi Cloudflare API + Tunnel CNAME target.
      </p>

      {notice && (
        <div
          role="alert"
          className={`mb-4 p-3 rounded text-sm border max-w-lg ${
            notice.type === 'success'
              ? 'bg-green-900/40 border-green-600 text-green-200'
              : 'bg-red-900/50 border-red-500 text-red-200'
          }`}
        >
          {notice.text}
        </div>
      )}

      <form onSubmit={handleSave} className="space-y-4 max-w-lg">
        <div>
          <label htmlFor="cf-api-key" className="block text-xs font-semibold text-neutral-300 mb-1">
            Cloudflare Global API Key
          </label>
          <input
            id="cf-api-key"
            type="password"
            value={cfKey}
            onChange={(e) => setCfKey(e.target.value)}
            className="w-full bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200"
            placeholder="API Key"
          />
        </div>
        <div>
          <label htmlFor="cf-email" className="block text-xs font-semibold text-neutral-300 mb-1">
            Cloudflare Email
          </label>
          <input
            id="cf-email"
            type="email"
            value={cfEmail}
            onChange={(e) => setCfEmail(e.target.value)}
            className="w-full bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200"
            placeholder="Email"
            required
          />
        </div>
        <div>
          <label htmlFor="cf-tunnel-cname" className="block text-xs font-semibold text-neutral-300 mb-1">
            Tunnel CNAME Target
          </label>
          <input
            id="cf-tunnel-cname"
            type="text"
            value={tunnelCname}
            onChange={(e) => setTunnelCname(e.target.value)}
            className="w-full bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200"
            placeholder="panel-tunnel.cmntydev.cv"
            required
          />
          <p className="text-xs text-neutral-500 mt-1">Domain user di-CNAME ke sini.</p>
        </div>
        <button
          type="submit"
          disabled={saving}
          className="bg-green-600 hover:bg-green-500 text-white px-6 py-2 rounded text-sm font-semibold disabled:opacity-50"
        >
          {saving ? 'Saving...' : 'Save'}
        </button>
      </form>
    </div>
  );
}
