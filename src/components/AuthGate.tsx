import React, { useEffect, useState } from 'react';
import { ApiError, apiRequest, setAuthToken, type PanelUser } from '../api/client';

interface AuthGateProps {
  initialized: boolean;
  envPasscodeConfigured: boolean;
  canRegister: boolean;
  onAuthenticated: (user: PanelUser) => void;
}

export default function AuthGate({
  initialized,
  envPasscodeConfigured,
  canRegister,
  onAuthenticated,
}: AuthGateProps) {
  const [mode, setMode] = useState<'setup' | 'login' | 'register'>(
    initialized || envPasscodeConfigured ? 'login' : 'setup'
  );
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ipLimited, setIpLimited] = useState(!canRegister);

  useEffect(() => {
    setIpLimited(!canRegister);
  }, [canRegister]);

  useEffect(() => {
    if ((initialized || envPasscodeConfigured) && mode === 'setup') {
      setMode('login');
    }
  }, [initialized, envPasscodeConfigured, mode]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'register' && ipLimited) {
      setError('Batas registrasi tercapai: Setiap alamat IP hanya diperbolehkan membuat 1 akun.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const endpoint =
        mode === 'setup'
          ? '/api/auth/setup'
          : mode === 'register'
          ? '/api/auth/register'
          : '/api/auth/login';

      const res = await apiRequest<{ token: string; user: PanelUser }>(endpoint, {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      setAuthToken(res.token);
      onAuthenticated(res.user);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'IP_REGISTRATION_LIMIT') {
        setIpLimited(true);
      }
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-neutral-900 flex items-center justify-center px-4 py-8 sm:py-12">
      <div className="w-full max-w-md bg-neutral-800 border border-neutral-700 rounded-lg overflow-hidden">
        <div className="px-5 sm:px-6 py-5 border-b border-neutral-700">
          <p className="text-xs font-mono text-neutral-400 mb-1.5">cmnty</p>
          <h1 className="text-lg sm:text-xl font-bold text-neutral-100">
            {mode === 'setup'
              ? 'Setup Panel Administrator'
              : mode === 'register'
              ? 'Create Hosting Account'
              : 'Sign In to cmnty'}
          </h1>
          <p className="text-sm text-neutral-400 mt-1 leading-relaxed">
            {mode === 'setup'
              ? 'Create the root administrator account to manage servers, files, and Cloudflare tunnels.'
              : mode === 'register'
              ? 'Register a standard hosting account to provision web servers and attach subdomains.'
              : 'Enter your panel credentials to manage your web hosting servers.'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="p-5 sm:p-6 space-y-4">
          {error && (
            <div role="alert" className="p-3 bg-red-900/50 border border-red-500 text-red-200 rounded text-sm">
              {error}
            </div>
          )}

          {mode === 'register' && ipLimited && !error && (
            <div role="alert" className="p-3 bg-yellow-900/30 border border-yellow-700/70 text-yellow-200 rounded text-sm">
              Alamat IP kamu sudah pernah mendaftarkan 1 akun. Silakan masuk menggunakan akun yang sudah ada.
            </div>
          )}

          <div>
            <label htmlFor="auth-email" className="block text-xs font-semibold text-neutral-300 mb-1.5">
              Email Address
            </label>
            <input
              id="auth-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={mode === 'setup' ? 'admin@email.com' : 'nama@email.com'}
              className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
              required
            />
          </div>

          <div>
            <label htmlFor="auth-password" className="block text-xs font-semibold text-neutral-300 mb-1.5">
              Password
            </label>
            <input
              id="auth-password"
              type="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Minimum 8 characters"
              minLength={mode === 'login' ? 1 : 8}
              className="w-full min-h-[42px] bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
              required
            />
          </div>

          <button
            type="submit"
            disabled={submitting || (mode === 'register' && ipLimited)}
            className="w-full min-h-[44px] py-2.5 px-4 bg-blue-600 hover:bg-blue-500 text-white rounded font-medium text-sm transition disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {submitting
              ? 'Processing...'
              : mode === 'setup'
              ? 'Claim Administrator & Enter'
              : mode === 'register'
              ? 'Create Account'
              : 'Sign In'}
          </button>

          {(initialized || envPasscodeConfigured) && (
            <div className="pt-2 text-center">
              {mode === 'login' ? (
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setMode('register');
                  }}
                  className="text-xs text-neutral-400 hover:text-neutral-200 underline py-1.5 px-2"
                >
                  Need a client account? Register
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setMode('login');
                  }}
                  className="text-xs text-neutral-400 hover:text-neutral-200 underline py-1.5 px-2"
                >
                  Already have an account? Sign in
                </button>
              )}
            </div>
          )}

        </form>
      </div>
    </div>
  );
}
