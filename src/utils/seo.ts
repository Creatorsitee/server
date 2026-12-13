export interface SeoContext {
  authenticated: boolean;
  topView: 'servers' | 'admin';
  serverName?: string;
  serverTab?: 'console' | 'files' | 'startup' | 'domains';
}

export interface PageSeoMeta {
  title: string;
  description: string;
}

const DEFAULT_DESCRIPTION =
  'Deploy static and Node.js apps on automated VPS servers with CodeMirror file management and real-time Cloudflare Tunnel HTTPS domains.';

export function resolvePageSeo(ctx: SeoContext): PageSeoMeta {
  if (!ctx.authenticated) {
    return {
      title: 'cmnty – Web Hosting & Cloudflare Tunnel',
      description: DEFAULT_DESCRIPTION,
    };
  }
  if (ctx.topView === 'admin') {
    return {
      title: 'Admin Configuration – cmnty',
      description: 'Configure Cloudflare API credentials and tunnel CNAME routing for cmnty.',
    };
  }
  if (ctx.serverName) {
    const tabLabel =
      ctx.serverTab === 'files'
        ? 'Files'
        : ctx.serverTab === 'startup'
        ? 'Startup'
        : ctx.serverTab === 'domains'
        ? 'Subdomains'
        : 'Console';
    return {
      title: `${ctx.serverName} · ${tabLabel} – cmnty`,
      description: DEFAULT_DESCRIPTION,
    };
  }
  return {
    title: 'Servers – cmnty',
    description: DEFAULT_DESCRIPTION,
  };
}

export function resolveCanonicalUrl(origin: string, pathname: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const cleanPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `${cleanOrigin}${cleanPath}`;
}

export function applyDocumentSeo(ctx: SeoContext): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const { title, description } = resolvePageSeo(ctx);
  document.title = title;

  const canonicalUrl = resolveCanonicalUrl(window.location.origin, window.location.pathname);

  const setMeta = (selector: string, attr: 'name' | 'property', key: string, content: string) => {
    let el = document.head.querySelector<HTMLMetaElement>(selector);
    if (!el) {
      el = document.createElement('meta');
      el.setAttribute(attr, key);
      document.head.appendChild(el);
    }
    el.setAttribute('content', content);
  };

  setMeta('meta[name="description"]', 'name', 'description', description);
  setMeta('meta[property="og:title"]', 'property', 'og:title', title);
  setMeta('meta[property="og:description"]', 'property', 'og:description', description);
  setMeta('meta[property="og:url"]', 'property', 'og:url', canonicalUrl);
  setMeta('meta[name="twitter:title"]', 'name', 'twitter:title', title);
  setMeta('meta[name="twitter:description"]', 'name', 'twitter:description', description);

  let canonicalLink = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!canonicalLink) {
    canonicalLink = document.createElement('link');
    canonicalLink.setAttribute('rel', 'canonical');
    document.head.appendChild(canonicalLink);
  }
  canonicalLink.setAttribute('href', canonicalUrl);
}
