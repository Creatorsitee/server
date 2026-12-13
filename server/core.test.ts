import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validateDomainHostname,
  findReservedSubdomainLabel,
  parseAllocation,
  resolveConfinedPath,
  getZoneCandidates,
  appendIngressRuleToYaml,
  removeIngressRuleFromYaml,
  encryptSecret,
  decryptSecret,
  hashPassword,
  verifyPassword,
  isArchiveFile,
  parseChmodMode,
  buildCopyName,
  planUserCascadeDeletion,
  applyUserCascadeDeletion,
  reorderRootDomainsList,
} from './core.ts';
import { moveListItem } from '../src/utils/reorder.ts';
import {
  archiveServerEntries,
  chmodServerEntry,
  copyServerEntry,
  listDirectoryEntries,
  moveServerEntries,
  unarchiveServerEntry,
} from './files.ts';
import { ensurePanelSecrets, readDb, resetDbCacheForTest, writeDb, type PanelDatabase } from './store.ts';
import {
  clearGeoCacheForTest,
  extractClientContext,
  getGeoCacheSize,
  hasIpRegisteredAccount,
  isGeoAccessAllowed,
  isPrivateOrLoopbackIp,
  normalizeIp,
  recordIpRegistration,
  resolveIpCountry,
} from './security.ts';
import { DdosGuard, PerServerDdosGuard, classifyRequestTier, hasMalformedHttpHeaders } from './ddos.ts';
import {
  getDefaultStartupConfig,
  isValidEnvKey,
  isValidGitBranch,
  parseSafeBuildInvocation,
  parseSafeStartupInvocation,
  resolveStartupCommand,
  validateGitAddress,
} from './startup.ts';
import {
  classifyExistingDnsConflict,
  createCloudflareCname,
  deleteCloudflareRecord,
  diagnoseCloudflareSetup,
  disableZoneHttp3BestEffort,
  isCloudflareTunnelCnameTarget,
  normalizeTunnelCnameTarget,
  verifyCloudflareTunnelTarget,
} from './tunnel.ts';
import { detectLanguageId } from '../src/utils/languageDetect.ts';
import { resolveCanonicalUrl, resolvePageSeo } from '../src/utils/seo.ts';
import AdmZip from 'adm-zip';

test('validateDomainHostname accepts valid domains and rejects unsafe inputs', () => {
  assert.equal(validateDomainHostname('App.DomainKamu.COM.'), 'app.domainkamu.com');
  assert.equal(validateDomainHostname('sub.my-site.co.id'), 'sub.my-site.co.id');
  assert.equal(validateDomainHostname('localhost'), null);
  assert.equal(validateDomainHostname('127.0.0.1'), null);
  assert.equal(validateDomainHostname('bad domain; rm -rf /'), null);
  assert.equal(validateDomainHostname('onlytld'), null);
});

test('parseAllocation validates ip:port ranges', () => {
  assert.deepEqual(parseAllocation('127.0.0.1:10001'), { ip: '127.0.0.1', port: 10001 });
  assert.equal(parseAllocation('127.0.0.1:80'), null);
  assert.equal(parseAllocation('127.0.0.1:99999'), null);
  assert.equal(parseAllocation('invalid'), null);
});

test('resolveConfinedPath blocks directory traversal attempts', () => {
  const base = '/tmp/vps-server-1';
  assert.equal(resolveConfinedPath(base, 'public/index.html'), path.resolve(base, 'public/index.html'));
  assert.equal(resolveConfinedPath(base, '/index.html'), path.resolve(base, 'index.html'));
  assert.throws(() => resolveConfinedPath(base, '../../etc/passwd'));
  assert.throws(() => resolveConfinedPath(base, '../other-server/secret.txt'));
});

test('getZoneCandidates generates domain hierarchy from specific to root', () => {
  assert.deepEqual(getZoneCandidates('api.v1.example.com'), [
    'api.v1.example.com',
    'v1.example.com',
    'example.com',
  ]);
});

test('appendIngressRuleToYaml and removeIngressRuleFromYaml preserve 404 catch-all', () => {
  const initial = `tunnel: abc-123\ningress:\n  - service: http_status:404\n`;
  const added = appendIngressRuleToYaml(initial, 'app.example.com', 'http://localhost:10001');
  assert.ok(added.includes('hostname: app.example.com'));
  assert.ok(added.indexOf('hostname: app.example.com') < added.indexOf('http_status:404'));

  const removed = removeIngressRuleFromYaml(added, 'app.example.com');
  assert.ok(!removed.includes('hostname: app.example.com'));
  assert.ok(removed.includes('service: http_status:404'));
});

test('encryptSecret and decryptSecret round-trip reliably', () => {
  const secret = 'my-super-secret-key';
  const encrypted = encryptSecret('cf_api_key_12345', secret);
  assert.notEqual(encrypted, 'cf_api_key_12345');
  assert.equal(decryptSecret(encrypted, secret), 'cf_api_key_12345');
  assert.throws(() => decryptSecret(encrypted, 'wrong-key'));
});

test('hashPassword and verifyPassword validate scrypt hashes', () => {
  const hash = hashPassword('StrongPass!23');
  assert.equal(verifyPassword('StrongPass!23', hash), true);
  assert.equal(verifyPassword('WrongPass', hash), false);
});

test('ensurePanelSecrets auto-generates and persists stable secrets without env vars', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-secrets-'));
  const secretsFile = path.join(tmpDir, '.panel_secrets.json');
  try {
    const first = ensurePanelSecrets(secretsFile);
    assert.equal(first.sessionSecret.length, 64);
    assert.equal(first.encryptionKey.length, 64);
    assert.notEqual(first.sessionSecret, first.encryptionKey);

    const second = ensurePanelSecrets(secretsFile);
    assert.deepEqual(second, first);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('file manager helpers validate archive extensions, chmod modes, and copy names', () => {
  assert.equal(isArchiveFile('site.zip'), true);
  assert.equal(isArchiveFile('backup.TAR.GZ'), true);
  assert.equal(isArchiveFile('release.tgz'), true);
  assert.equal(isArchiveFile('index.html'), false);

  assert.equal(parseChmodMode('755'), 0o755);
  assert.equal(parseChmodMode('0644'), 0o644);
  assert.equal(parseChmodMode('999'), null);
  assert.equal(parseChmodMode('abc'), null);

  const names = new Set(['index.html', 'index copy.html']);
  assert.equal(buildCopyName('index.html', names), 'index copy 2.html');
  assert.equal(buildCopyName('assets', new Set(['assets'])), 'assets copy');
});

test('language detection resolves programming and config files accurately', () => {
  assert.equal(detectLanguageId('src/App.tsx'), 'tsx');
  assert.equal(detectLanguageId('server.py'), 'python');
  assert.equal(detectLanguageId('main.go'), 'go');
  assert.equal(detectLanguageId('lib.rs'), 'rust');
  assert.equal(detectLanguageId('Main.java'), 'java');
  assert.equal(detectLanguageId('schema.sql'), 'sql');
  assert.equal(detectLanguageId('Dockerfile'), 'dockerfile');
  assert.equal(detectLanguageId('.env.production'), 'shell');
  assert.equal(detectLanguageId('nginx.conf'), 'nginx');
  assert.equal(detectLanguageId('notes.unknown'), 'plaintext');
});

test('SEO metadata and canonical URL helpers produce compliant titles and descriptions', () => {
  const unauth = resolvePageSeo({ authenticated: false, topView: 'servers' });
  assert.ok(unauth.title.length >= 30 && unauth.title.length <= 60);
  assert.ok(unauth.description.length >= 120 && unauth.description.length <= 160);

  const filesView = resolvePageSeo({
    authenticated: true,
    topView: 'servers',
    serverName: 'api-prod',
    serverTab: 'files',
  });
  assert.equal(filesView.title, 'api-prod · Files – cmnty');

  assert.equal(resolveCanonicalUrl('https://panel.example.com/', '/'), 'https://panel.example.com/');
});

test('archive, unarchive (zip & tar.gz), copy, move, chmod, and zip-slip protection work safely', async () => {
  const srvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmnty-files-'));
  try {
    fs.writeFileSync(path.join(srvDir, 'index.html'), '<h1>Hello</h1>', 'utf8');
    fs.mkdirSync(path.join(srvDir, 'assets'));
    fs.writeFileSync(path.join(srvDir, 'assets', 'app.js'), 'console.log(1);', 'utf8');

    const copied = copyServerEntry(srvDir, 'index.html');
    assert.equal(copied, 'index copy.html');

    const newMode = chmodServerEntry(srvDir, 'index.html', '0755');
    assert.equal(newMode, '0755');

    const zipRes = await archiveServerEntries(srvDir, '', ['index.html', 'assets'], 'zip');
    assert.ok(zipRes.name.endsWith('.zip'));

    // Remove originals then extract zip back
    fs.rmSync(path.join(srvDir, 'index.html'));
    fs.rmSync(path.join(srvDir, 'assets'), { recursive: true, force: true });

    const extractedZip = await unarchiveServerEntry(srvDir, zipRes.path);
    assert.ok(extractedZip.extractedCount >= 2);
    assert.equal(fs.readFileSync(path.join(srvDir, 'index.html'), 'utf8'), '<h1>Hello</h1>');
    assert.equal(fs.readFileSync(path.join(srvDir, 'assets', 'app.js'), 'utf8'), 'console.log(1);');

    // Test tar.gz round-trip + move
    const tarRes = await archiveServerEntries(srvDir, '', ['index.html'], 'tar.gz');
    assert.ok(tarRes.name.endsWith('.tar.gz'));
    moveServerEntries(srvDir, [tarRes.path], 'assets');
    assert.ok(fs.existsSync(path.join(srvDir, 'assets', tarRes.name)));

    const list = listDirectoryEntries(srvDir, '');
    const zipEntry = list.entries.find((e) => e.name === zipRes.name);
    assert.equal(zipEntry?.isArchive, true);

    // Zip-slip attack check
    const evilZip = new AdmZip();
    evilZip.addFile('evil.txt', Buffer.from('pwned'));
    evilZip.getEntries()[0].entryName = '../../evil.txt';
    const evilZipPath = path.join(srvDir, 'evil.zip');
    evilZip.writeZip(evilZipPath);
    await assert.rejects(() => unarchiveServerEntry(srvDir, 'evil.zip'));
  } finally {
    fs.rmSync(srvDir, { recursive: true, force: true });
  }
});

test('free subdomain construction validates labels and root domain matching', () => {
  const allowedRoots = ['cmntydev.cv', 'cmnty.web.id'];
  const buildSubdomain = (sub: string, root: string) => {
    const cleanSub = sub.trim().toLowerCase().replace(/\.+$/, '');
    const cleanRoot = root.trim().toLowerCase().replace(/\.+$/, '');
    if (!allowedRoots.includes(cleanRoot)) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(cleanSub)) return null;
    return validateDomainHostname(`${cleanSub}.${cleanRoot}`);
  };

  assert.equal(buildSubdomain('MyApp', 'cmntydev.cv'), 'myapp.cmntydev.cv');
  assert.equal(buildSubdomain('blog-1', 'cmnty.web.id'), 'blog-1.cmnty.web.id');
  assert.equal(buildSubdomain('bad.nested', 'cmntydev.cv'), null);
  assert.equal(buildSubdomain('-invalid', 'cmntydev.cv'), null);
  assert.equal(buildSubdomain('app', 'not-allowed.com'), null);
});

test('GeoIP access control allows only Indonesia (ID), Malaysia (MY), and local internal calls', async () => {
  assert.equal(normalizeIp('::ffff:114.10.20.30'), '114.10.20.30');
  assert.equal(normalizeIp('127.0.0.1:4567'), '127.0.0.1');
  assert.equal(isPrivateOrLoopbackIp('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('114.10.20.30'), false);

  assert.equal(isGeoAccessAllowed('ID', false), true);
  assert.equal(isGeoAccessAllowed('MY', false), true);
  assert.equal(isGeoAccessAllowed('SG', false), false);
  assert.equal(isGeoAccessAllowed('US', false), false);
  assert.equal(isGeoAccessAllowed('XX', false), false);
  assert.equal(isGeoAccessAllowed(null, false), false);
  assert.equal(isGeoAccessAllowed('LOCAL', true), true);

  assert.equal(await resolveIpCountry('114.10.20.30', 'ID'), 'ID');
  assert.equal(await resolveIpCountry('175.136.0.1', 'MY'), 'MY');
  assert.equal(await resolveIpCountry('8.8.8.8', 'US'), 'US');
});

test('extractClientContext trusts Cloudflare headers from local proxy and blocks direct spoofing', () => {
  const viaCloudflare = extractClientContext({
    socket: { remoteAddress: '::ffff:127.0.0.1' },
    headers: {
      'cf-connecting-ip': '114.122.10.5',
      'cf-ipcountry': 'ID',
      'cf-ray': 'abc123-CGK',
    },
  } as unknown as Parameters<typeof extractClientContext>[0]);
  assert.deepEqual(viaCloudflare, { ip: '114.122.10.5', cfCountry: 'ID', isLocalInternal: false });

  const spoofedDirect = extractClientContext({
    socket: { remoteAddress: '8.8.8.8' },
    headers: {
      'cf-connecting-ip': '114.122.10.5',
      'cf-ipcountry': 'ID',
      'cf-ray': 'fake-ray',
      'x-forwarded-for': '114.122.10.5',
    },
  } as unknown as Parameters<typeof extractClientContext>[0]);
  assert.deepEqual(spoofedDirect, { ip: '8.8.8.8', cfCountry: null, isLocalInternal: false });
});

test('1-account-per-IP registration check blocks duplicate registrations from the same IP', () => {
  const db: PanelDatabase = {
    users: [
      {
        id: 'admin-1',
        email: 'admin@cmnty.web.id',
        passwordHash: 'hash',
        rootAdmin: true,
        registeredIp: '114.122.10.5',
        createdAt: new Date().toISOString(),
      },
    ],
    servers: [],
    domains: [],
    cf_config: {},
    registration_ips: [],
  };

  // Admin setup does not consume the client registration slot
  assert.equal(hasIpRegisteredAccount(db, '114.122.10.5'), false);

  recordIpRegistration(db, '114.122.10.5');
  assert.equal(hasIpRegisteredAccount(db, '114.122.10.5'), true);
  assert.equal(hasIpRegisteredAccount(db, '::ffff:114.122.10.5'), true);
  assert.equal(hasIpRegisteredAccount(db, '175.136.10.2'), false);
});

test('startup configuration defaults Node.js to index.js, interpolates variables, and blocks unsafe commands', () => {
  const nodeDefaults = getDefaultStartupConfig('node');
  assert.equal(nodeDefaults.variables.MAIN_FILE, 'index.js');
  assert.equal(
    resolveStartupCommand(nodeDefaults.startupCommand, nodeDefaults.variables),
    'node index.js'
  );

  const customResolved = resolveStartupCommand(nodeDefaults.startupCommand, {
    ...nodeDefaults.variables,
    MAIN_FILE: 'dist/bot.js',
    NODE_ARGS: '--max-old-space-size=512',
  });
  assert.equal(customResolved, 'node --max-old-space-size=512 dist/bot.js');

  const serverDir = '/tmp/cmnty-test-srv';
  const parsedNode = parseSafeStartupInvocation('node index.js', 'node', serverDir);
  assert.equal(parsedNode.executable, 'node');
  assert.equal(parsedNode.resolvedEntryFile, 'index.js');

  const parsedNpm = parseSafeStartupInvocation('npm run dev', 'node', serverDir);
  assert.equal(parsedNpm.executable, 'npm');
  assert.deepEqual(parsedNpm.args, ['run', 'dev']);

  assert.throws(() => parseSafeStartupInvocation('node index.js; rm -rf /', 'node', serverDir));
  assert.throws(() => parseSafeStartupInvocation('bash -c "whoami"', 'node', serverDir));
  assert.throws(() => parseSafeStartupInvocation('node -e "console.log(1)"', 'node', serverDir));
  assert.throws(() => parseSafeStartupInvocation('node ../../etc/passwd', 'node', serverDir));

  assert.equal(isValidEnvKey('DISCORD_TOKEN'), true);
  assert.equal(isValidEnvKey('PORT'), false);
  assert.equal(isValidEnvKey('HOSTNAME'), false);
  assert.equal(isValidEnvKey('LD_PRELOAD'), false);
  assert.equal(isValidEnvKey('BAD-KEY'), false);

  assert.equal(validateGitAddress('https://github.com/user/repo.git'), 'https://github.com/user/repo.git');
  assert.equal(validateGitAddress('https://127.0.0.1/repo.git'), null);
  assert.equal(validateGitAddress('http://github.com/user/repo.git'), null);
  assert.equal(isValidGitBranch('main'), true);
  assert.equal(isValidGitBranch('feature/v2-release'), true);
  assert.equal(isValidGitBranch('--upload-pack=evil'), false);
  assert.equal(isValidGitBranch('main;rm -rf'), false);

  const parsedNpx = parseSafeStartupInvocation('npx next start', 'node', serverDir);
  assert.equal(parsedNpx.executable, 'npx');
  assert.deepEqual(parsedNpx.args, ['--no-install', 'next', 'start']);

  const parsedBuild = parseSafeBuildInvocation('npm run build', serverDir);
  assert.deepEqual(parsedBuild, { executable: 'npm', args: ['run', 'build'] });
  assert.throws(() => parseSafeBuildInvocation('npm run build && rm -rf /', serverDir));
});

test('reserved subdomain exclusions block system names and allow normal user subdomains', () => {
  assert.equal(findReservedSubdomainLabel('api'), 'api');
  assert.equal(findReservedSubdomainLabel('admin'), 'admin');
  assert.equal(findReservedSubdomainLabel('panel'), 'panel');
  assert.equal(findReservedSubdomainLabel('hosting'), 'hosting');
  assert.equal(findReservedSubdomainLabel('bypass'), 'bypass');
  assert.equal(findReservedSubdomainLabel('node'), 'node');
  assert.equal(findReservedSubdomainLabel('nodejs'), 'nodejs');
  assert.equal(findReservedSubdomainLabel('node1'), 'node1');
  assert.equal(findReservedSubdomainLabel('node-2'), 'node-2');
  assert.equal(findReservedSubdomainLabel('vps2'), 'vps2');
  assert.equal(findReservedSubdomainLabel('server1'), 'server1');
  assert.equal(findReservedSubdomainLabel('docker'), 'docker');
  assert.equal(findReservedSubdomainLabel('nginx'), 'nginx');
  assert.equal(findReservedSubdomainLabel('postgres'), 'postgres');
  assert.equal(findReservedSubdomainLabel('cloudflare'), 'cloudflare');
  assert.equal(findReservedSubdomainLabel('cmnty'), 'cmnty');
  assert.equal(findReservedSubdomainLabel('vercel'), 'vercel');
  assert.equal(findReservedSubdomainLabel('v1.api'), 'api');
  assert.equal(findReservedSubdomainLabel('ADMIN'), 'admin');
  assert.equal(findReservedSubdomainLabel('myapp'), null);
  assert.equal(findReservedSubdomainLabel('toko-baju-1'), null);
});

test('classifyExistingDnsConflict protects external DNS records such as Vercel CNAME and A records', () => {
  const tunnelTarget = '11111111-2222-3333-4444-555555555555.cfargotunnel.com';

  // External Vercel CNAME must be blocked and never overwritten
  const vercelConflict = classifyExistingDnsConflict(
    [
      {
        id: 'rec-vercel',
        type: 'CNAME',
        name: 'landing.cmntydev.cv',
        content: 'cname.vercel-dns.com',
        proxied: false,
      },
    ],
    'landing.cmntydev.cv',
    tunnelTarget
  );
  assert.ok(vercelConflict && vercelConflict.includes('cname.vercel-dns.com'));

  // External A record must be blocked
  const aConflict = classifyExistingDnsConflict(
    [
      {
        id: 'rec-ip',
        type: 'A',
        name: 'blog.cmntydev.cv',
        content: '76.76.21.21',
      },
    ],
    'blog.cmntydev.cv',
    tunnelTarget
  );
  assert.ok(aConflict && aConflict.includes('76.76.21.21'));

  // Even existing tunnel CNAME not owned by current creation is blocked from takeover
  const existingTunnelConflict = classifyExistingDnsConflict(
    [
      {
        id: 'rec-cf',
        type: 'CNAME',
        name: 'used.cmntydev.cv',
        content: tunnelTarget,
      },
    ],
    'used.cmntydev.cv',
    tunnelTarget
  );
  assert.ok(existingTunnelConflict);

  // Empty DNS result allows creation
  assert.equal(classifyExistingDnsConflict([], 'fresh.cmntydev.cv', tunnelTarget), null);
});

test('Cloudflare DNS CNAME create & delete handle proxied and unproxied (proxied: false) records cleanly', async () => {
  const tunnelTarget = '11111111-2222-3333-4444-555555555555.cfargotunnel.com';
  const auth = { headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, email: '' };

  assert.equal(isCloudflareTunnelCnameTarget(tunnelTarget), true);
  assert.equal(isCloudflareTunnelCnameTarget('origin.example.com'), false);

  const createdPayloads: Array<Record<string, unknown>> = [];
  const createFetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    if (urlStr.includes('/dns_records?name=')) {
      return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
    }
    if (init?.method === 'POST') {
      createdPayloads.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ success: true, result: { id: 'cf-rec-123' } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const recId1 = await createCloudflareCname('zone-1', 'app.cmntydev.cv', tunnelTarget, auth, createFetcher);
  assert.equal(recId1, 'cf-rec-123');
  assert.equal(createdPayloads[0]?.proxied, true);

  const recId2 = await createCloudflareCname('zone-1', 'app.cmntydev.cv', 'origin.example.com', auth, createFetcher);
  assert.equal(recId2, 'cf-rec-123');
  assert.equal(createdPayloads[1]?.proxied, false);

  // Deleting an unproxied (proxied: false) record works cleanly without error
  const deletedIds: string[] = [];
  const deleteUnproxiedFetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    if (!init?.method && urlStr.endsWith('/dns_records/rec-unproxied')) {
      return new Response(
        JSON.stringify({
          success: true,
          result: {
            id: 'rec-unproxied',
            type: 'CNAME',
            name: 'app.cmntydev.cv',
            content: tunnelTarget,
            proxied: false,
          },
        }),
        { status: 200 }
      );
    }
    if (init?.method === 'DELETE' && urlStr.endsWith('/dns_records/rec-unproxied')) {
      deletedIds.push('rec-unproxied');
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  await deleteCloudflareRecord('zone-1', 'rec-unproxied', auth, 'app.cmntydev.cv', tunnelTarget, deleteUnproxiedFetcher);
  assert.deepEqual(deletedIds, ['rec-unproxied']);

  // Deleting with missing/stale recordId falls back to sweep and deletes matching unproxied CNAME while keeping external records untouched
  const fallbackDeleted: string[] = [];
  const fallbackFetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    if (!init?.method && urlStr.includes('/dns_records?type=CNAME&name=app.cmntydev.cv')) {
      return new Response(
        JSON.stringify({
          success: true,
          result: [
            { id: 'rec-vercel', type: 'CNAME', name: 'app.cmntydev.cv', content: 'cname.vercel-dns.com', proxied: false },
            { id: 'rec-orphan', type: 'CNAME', name: 'app.cmntydev.cv', content: tunnelTarget, proxied: false },
          ],
        }),
        { status: 200 }
      );
    }
    if (init?.method === 'DELETE' && !urlStr.endsWith('/stale-id')) {
      fallbackDeleted.push(urlStr.split('/').pop() || '');
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  await deleteCloudflareRecord('zone-1', 'stale-id', auth, 'app.cmntydev.cv', tunnelTarget, fallbackFetcher);
  assert.deepEqual(fallbackDeleted, ['rec-orphan']);

  // Best-effort HTTP/3 disable sends PATCH value:off and gracefully handles 403
  let http3Body: Record<string, unknown> | null = null;
  const okResult = await disableZoneHttp3BestEffort('zone-1', auth, (async (url: string | URL | Request, init?: RequestInit) => {
    assert.ok(String(url).endsWith('/zones/zone-1/settings/http3'));
    assert.equal(init?.method, 'PATCH');
    http3Body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ success: true, result: { id: 'http3', value: 'off' } }), { status: 200 });
  }) as typeof fetch);
  assert.equal(okResult, true);
  assert.deepEqual(http3Body, { value: 'off' });

  const forbiddenResult = await disableZoneHttp3BestEffort('zone-1', auth, (async () => {
    return new Response(JSON.stringify({ success: false }), { status: 403 });
  }) as typeof fetch);
  assert.equal(forbiddenResult, false);

  // Tunnel target normalization & Error 1016 pre-flight validation
  assert.equal(
    normalizeTunnelCnameTarget('https://11111111-2222-3333-4444-555555555555/'),
    '11111111-2222-3333-4444-555555555555.cfargotunnel.com'
  );
  assert.equal(
    normalizeTunnelCnameTarget('11111111-2222-3333-4444-555555555555.cfargotunnel.com.'),
    '11111111-2222-3333-4444-555555555555.cfargotunnel.com'
  );

  await assert.rejects(
    () => verifyCloudflareTunnelTarget(tunnelTarget, 'acct-zone', 'acct-other', auth),
    /Error 1016/
  );

  await assert.rejects(
    () =>
      verifyCloudflareTunnelTarget(
        tunnelTarget,
        'acct-zone',
        'acct-zone',
        auth,
        (async () => new Response(JSON.stringify({ success: false }), { status: 404 })) as typeof fetch
      ),
    /Error 1016/
  );

  // Diagnostic check surfaces missing Universal SSL (ERR_CONNECTION_CLOSED) & unproxied tunnel CNAME (Error 1016)
  const diagResults = await diagnoseCloudflareSetup(
    {
      email: 'admin@example.com',
      tunnel_cname: tunnelTarget,
      root_domains: ['cmnty.qzz.io'],
      account_id: 'acct-1',
      tunnel_id: '11111111-2222-3333-4444-555555555555',
    },
    [
      {
        id: 1,
        server_uuid: 'srv-1',
        domain: 'god.cmnty.qzz.io',
        root_domain: 'cmnty.qzz.io',
        allocation: '127.0.0.1:10001',
        cf_record_id: 'rec-1',
        zone_id: 'zone-qzz',
        status: 'active',
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
    auth,
    (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/cfd_tunnel/11111111-2222-3333-4444-555555555555')) {
        return new Response(JSON.stringify({ success: true, result: { name: 'vps', status: 'healthy' } }), { status: 200 });
      }
      if (u.endsWith('/configurations')) {
        return new Response(
          JSON.stringify({
            success: true,
            result: { config: { ingress: [{ hostname: 'god.cmnty.qzz.io', service: 'http://127.0.0.1:10001' }] } },
          }),
          { status: 200 }
        );
      }
      if (u.includes('/zones?name=cmnty.qzz.io')) {
        return new Response(
          JSON.stringify({ success: true, result: [{ id: 'zone-qzz', account: { id: 'acct-1' } }] }),
          { status: 200 }
        );
      }
      if (u.endsWith('/settings/ssl')) {
        return new Response(JSON.stringify({ success: true, result: { value: 'full' } }), { status: 200 });
      }
      if (u.endsWith('/ssl/universal/settings')) {
        return new Response(JSON.stringify({ success: true, result: { enabled: true } }), { status: 200 });
      }
      if (u.includes('/ssl/certificate_packs')) {
        return new Response(
          JSON.stringify({ success: true, result: [{ type: 'universal', status: 'pending_validation' }] }),
          { status: 200 }
        );
      }
      if (u.endsWith('/settings/http3')) {
        return new Response(JSON.stringify({ success: true, result: { value: 'off' } }), { status: 200 });
      }
      if (u.includes('/dns_records?name=god.cmnty.qzz.io')) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ id: 'rec-1', type: 'CNAME', name: 'god.cmnty.qzz.io', content: tunnelTarget, proxied: false }],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch
  );
  assert.ok(diagResults.some((d) => d.status === 'error' && d.detail.includes('ERR_CONNECTION_CLOSED')));
  assert.ok(diagResults.some((d) => d.status === 'error' && d.detail.includes('Error 1016')));
});

test('DdosGuard enforces tiered rate limits, auto-bans repeat offenders, bounds memory, and caps in-flight concurrency', () => {
  assert.equal(classifyRequestTier('POST', '/api/auth/login', false), 'auth');
  assert.equal(classifyRequestTier('POST', '/api/servers/abc/files/upload', false), 'heavy');
  assert.equal(classifyRequestTier('GET', '/api/servers', false), 'api');
  assert.equal(classifyRequestTier('GET', '/', true), 'hosted');
  assert.equal(classifyRequestTier('GET', '/assets/app.js', false), 'general');

  const guard = new DdosGuard({
    rules: {
      auth: {
        windowMs: 10_000,
        maxRequests: 3,
        banThresholdStrikes: 2,
        banDurationMs: 30_000,
        maxBanDurationMs: 120_000,
      },
      heavy: {
        windowMs: 10_000,
        maxRequests: 5,
        banThresholdStrikes: 3,
        banDurationMs: 30_000,
        maxBanDurationMs: 120_000,
      },
      api: {
        windowMs: 10_000,
        maxRequests: 10,
        banThresholdStrikes: 3,
        banDurationMs: 30_000,
        maxBanDurationMs: 120_000,
      },
      hosted: {
        windowMs: 10_000,
        maxRequests: 4,
        banThresholdStrikes: 2,
        banDurationMs: 30_000,
        maxBanDurationMs: 120_000,
      },
      general: {
        windowMs: 10_000,
        maxRequests: 10,
        banThresholdStrikes: 3,
        banDurationMs: 30_000,
        maxBanDurationMs: 120_000,
      },
    },
    maxTrackedBuckets: 5,
    maxBannedIps: 5,
    maxInFlightPerIp: 2,
    maxGlobalInFlight: 3,
  });

  const t0 = 1_000_000;
  // 3 allowed auth requests
  assert.equal(guard.checkRateLimit('114.1.2.3', 'auth', t0).allowed, true);
  assert.equal(guard.checkRateLimit('114.1.2.3', 'auth', t0 + 100).allowed, true);
  assert.equal(guard.checkRateLimit('114.1.2.3', 'auth', t0 + 200).allowed, true);

  // 4th hits rate limit (strike 1), 5th triggers auto-ban (strike 2)
  const limited = guard.checkRateLimit('114.1.2.3', 'auth', t0 + 300);
  assert.equal(limited.allowed, false);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.reason, 'rate_limited');

  const banned = guard.checkRateLimit('114.1.2.3', 'auth', t0 + 400);
  assert.equal(banned.allowed, false);
  assert.equal(banned.statusCode, 429);
  assert.equal(banned.reason, 'banned');

  // Even another tier (hosted) is immediately dropped while banned
  assert.equal(guard.checkRateLimit('114.1.2.3', 'hosted', t0 + 5000).reason, 'banned');

  // Ban expires after 30_000ms
  assert.equal(guard.checkRateLimit('114.1.2.3', 'auth', t0 + 35_000).allowed, true);

  // Concurrency caps per IP (max 2) and globally (max 3)
  const c1 = guard.tryAcquireInFlight('114.9.9.1');
  const c2 = guard.tryAcquireInFlight('114.9.9.1');
  const c3 = guard.tryAcquireInFlight('114.9.9.1');
  assert.equal(c1.allowed, true);
  assert.equal(c2.allowed, true);
  assert.equal(c3.allowed, false);
  assert.equal(c3.reason, 'concurrency_ip');

  const other1 = guard.tryAcquireInFlight('114.9.9.2');
  const other2 = guard.tryAcquireInFlight('114.9.9.3');
  assert.equal(other1.allowed, true);
  assert.equal(other2.allowed, false);
  assert.equal(other2.reason, 'concurrency_global');

  c1.release();
  c2.release();
  other1.release();

  // Bounded bucket tracking under randomized IP flood
  for (let i = 0; i < 20; i += 1) {
    guard.checkRateLimit(`203.0.113.${i}`, 'api', t0 + i);
  }
  assert.ok(guard.getStats().trackedBuckets <= 5);
});

test('resolveIpCountry bounds geoCache and deduplicates concurrent lookups for the same IP', async () => {
  clearGeoCacheForTest();
  let fetchCalls = 0;
  const dedupFetcher = (async () => {
    fetchCalls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return new Response(JSON.stringify({ country: 'ID' }), { status: 200 });
  }) as typeof fetch;

  const results = await Promise.all([
    resolveIpCountry('114.55.10.1', null, dedupFetcher, 3),
    resolveIpCountry('114.55.10.1', null, dedupFetcher, 3),
    resolveIpCountry('114.55.10.1', null, dedupFetcher, 3),
  ]);
  assert.deepEqual(results, ['ID', 'ID', 'ID']);
  assert.equal(fetchCalls, 1);

  for (let i = 2; i <= 6; i += 1) {
    await resolveIpCountry(`114.55.10.${i}`, null, dedupFetcher, 3);
  }
  assert.ok(getGeoCacheSize() <= 3);
  clearGeoCacheForTest();
});

test('store readDb/writeDb isolates in-memory cache mutations cleanly', () => {
  resetDbCacheForTest();
  const initial = readDb();
  const mutated = readDb();
  mutated.users.push({
    id: 'temp-unsaved',
    email: 'unsaved@example.com',
    passwordHash: 'x',
    rootAdmin: false,
    createdAt: new Date().toISOString(),
  });
  const afterUnsavedMutation = readDb();
  assert.equal(afterUnsavedMutation.users.length, initial.users.length);
  // Also confirm writeDb signature stays sound without mutating real disk state unnecessarily
  assert.equal(typeof writeDb, 'function');
});

test('PerServerDdosGuard isolates floods per server, triggers Surge Mode, and blocks attack signatures', () => {
  assert.equal(hasMalformedHttpHeaders({ 'content-length': ['10', '20'] }), 'duplicate_content_length');
  assert.equal(hasMalformedHttpHeaders({ 'content-length': '-5' }), 'invalid_content_length');
  assert.equal(hasMalformedHttpHeaders({ 'content-length': '123' }), null);

  const perServer = new PerServerDdosGuard({
    perIpWindowMs: 10_000,
    perIpMaxNormal: 5,
    perIpMaxSurge: 2,
    serverWindowMs: 10_000,
    serverMaxRequests: 8,
    surgeTriggerRequests: 6,
    surgeStrikeThreshold: 3,
    surgeDurationMs: 30_000,
    banThresholdStrikes: 2,
    banDurationMs: 20_000,
    maxInFlightPerServer: 2,
    maxInFlightPerIpNormal: 2,
    maxInFlightPerIpSurge: 1,
  });

  const t0 = 2_000_000;
  const browserMeta = { userAgent: 'Mozilla/5.0 Chrome/130.0', accept: 'text/html' };

  // Known attack tool blocked immediately regardless of server traffic
  const attackRes = perServer.evaluateServerRequest('srv-a', '114.1.1.1', {
    userAgent: 'SlowHTTPTest/1.8',
    accept: '*/*',
  }, t0);
  assert.equal(attackRes.allowed, false);
  assert.equal(attackRes.reason, 'attack_tool');

  // Distributed flood across multiple IPs targeting srv-a triggers Surge Mode at 6th req and quota shed at 9th req
  for (let i = 1; i <= 6; i += 1) {
    const r = perServer.evaluateServerRequest('srv-a', `114.2.0.${i}`, browserMeta, t0 + i * 10);
    assert.equal(r.allowed, true);
  }
  assert.equal(perServer.isServerInSurge('srv-a', t0 + 100), true);

  // During Surge Mode on srv-a, headless empty-UA bot flood is rejected immediately
  const botRes = perServer.evaluateServerRequest('srv-a', '114.3.0.1', { userAgent: '', accept: '' }, t0 + 110);
  assert.equal(botRes.allowed, false);
  assert.equal(botRes.reason, 'surge_bot_filtered');

  // Push srv-a past serverMaxRequests (8)
  assert.equal(perServer.evaluateServerRequest('srv-a', '114.2.0.7', browserMeta, t0 + 120).allowed, true);
  assert.equal(perServer.evaluateServerRequest('srv-a', '114.2.0.8', browserMeta, t0 + 130).allowed, true);
  const quotaExceeded = perServer.evaluateServerRequest('srv-a', '114.2.0.9', browserMeta, t0 + 140);
  assert.equal(quotaExceeded.allowed, false);
  assert.equal(quotaExceeded.statusCode, 503);
  assert.equal(quotaExceeded.reason, 'server_quota_exceeded');

  // Isolation: srv-b is completely unaffected by srv-a's DDoS & Surge Mode!
  assert.equal(perServer.isServerInSurge('srv-b', t0 + 150), false);
  const srvBRes = perServer.evaluateServerRequest('srv-b', '114.2.0.9', browserMeta, t0 + 150);
  assert.equal(srvBRes.allowed, true);
  assert.equal(srvBRes.inSurgeMode, false);

  // Per-server concurrency isolation: saturating srv-a does NOT block srv-b
  const a1 = perServer.tryAcquireServerInFlight('srv-a', '114.4.0.1', t0 + 160);
  const a2 = perServer.tryAcquireServerInFlight('srv-a', '114.4.0.2', t0 + 160);
  const a3 = perServer.tryAcquireServerInFlight('srv-a', '114.4.0.3', t0 + 160);
  assert.equal(a1.allowed, true);
  assert.equal(a2.allowed, true);
  assert.equal(a3.allowed, false);
  assert.equal(a3.reason, 'server_concurrency');

  const b1 = perServer.tryAcquireServerInFlight('srv-b', '114.4.0.3', t0 + 160);
  assert.equal(b1.allowed, true);

  a1.release();
  a2.release();
  b1.release();
});

test('planUserCascadeDeletion and applyUserCascadeDeletion remove user, owned servers, attached domains, and unused registration IP', () => {
  const db: PanelDatabase = {
    users: [
      {
        id: 'admin-1',
        email: 'admin@cmnty.dev',
        passwordHash: 'h',
        rootAdmin: true,
        registeredIp: '114.1.1.1',
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'user-del',
        email: 'victim@cmnty.dev',
        passwordHash: 'h',
        rootAdmin: false,
        registeredIp: '114.2.2.2',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 'user-keep',
        email: 'keeper@cmnty.dev',
        passwordHash: 'h',
        rootAdmin: false,
        registeredIp: '114.3.3.3',
        createdAt: '2026-01-03T00:00:00Z',
      },
    ],
    servers: [
      {
        uuid: 'srv-u1-a',
        name: 'User1 App A',
        ownerId: 'user-del',
        runtime: 'node',
        entryFile: 'index.js',
        allocations: [{ id: 1, ip: '127.0.0.1', port: 10001, isDefault: true }],
        status: 'running',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        uuid: 'srv-u1-b',
        name: 'User1 App B',
        ownerId: 'user-del',
        runtime: 'static',
        entryFile: 'index.html',
        allocations: [{ id: 2, ip: '127.0.0.1', port: 10002, isDefault: true }],
        status: 'stopped',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        uuid: 'srv-u2-a',
        name: 'Keeper App',
        ownerId: 'user-keep',
        runtime: 'node',
        entryFile: 'index.js',
        allocations: [{ id: 3, ip: '127.0.0.1', port: 10003, isDefault: true }],
        status: 'running',
        createdAt: '2026-01-03T00:00:00Z',
      },
    ],
    domains: [
      {
        id: 101,
        server_uuid: 'srv-u1-a',
        domain: 'app1.cmnty.qzz.io',
        root_domain: 'cmnty.qzz.io',
        allocation: '127.0.0.1:10001',
        cf_record_id: 'cf-1',
        zone_id: 'z-1',
        status: 'active',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 102,
        server_uuid: 'srv-u1-b',
        domain: 'app2.cmnty.qzz.io',
        root_domain: 'cmnty.qzz.io',
        allocation: '127.0.0.1:10002',
        cf_record_id: 'cf-2',
        zone_id: 'z-1',
        status: 'active',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 103,
        server_uuid: 'srv-u2-a',
        domain: 'keep.cmnty.qzz.io',
        root_domain: 'cmnty.qzz.io',
        allocation: '127.0.0.1:10003',
        cf_record_id: 'cf-3',
        zone_id: 'z-1',
        status: 'active',
        createdAt: '2026-01-03T00:00:00Z',
      },
    ],
    cf_config: {},
    registration_ips: ['114.2.2.2', '114.3.3.3'],
  };

  assert.equal(planUserCascadeDeletion(db, 'missing-id'), null);

  const plan = planUserCascadeDeletion(db, 'user-del');
  assert.ok(plan);
  assert.equal(plan.ownedServers.length, 2);
  assert.equal(plan.attachedDomains.length, 2);
  assert.deepEqual(
    plan.remainingDomains.map((d) => d.domain),
    ['keep.cmnty.qzz.io']
  );

  const applied = applyUserCascadeDeletion(db, 'user-del');
  assert.equal(applied.deletedUser?.id, 'user-del');
  assert.equal(applied.deletedServers.length, 2);
  assert.equal(applied.deletedDomains.length, 2);
  assert.deepEqual(
    applied.nextDb.users.map((u) => u.id),
    ['admin-1', 'user-keep']
  );
  assert.deepEqual(
    applied.nextDb.servers.map((s) => s.uuid),
    ['srv-u2-a']
  );
  assert.deepEqual(
    applied.nextDb.domains.map((d) => d.domain),
    ['keep.cmnty.qzz.io']
  );
  assert.deepEqual(applied.nextDb.registration_ips, ['114.3.3.3']);
});

test('moveListItem reorders items cleanly without mutating original array', () => {
  const source = ['cmntydev.cv', 'cyou.web.id', 'cmnty.qzz.io', 'cmnty.my.id'];
  const movedUp = moveListItem(source, 2, 0);
  assert.deepEqual(movedUp, ['cmnty.qzz.io', 'cmntydev.cv', 'cyou.web.id', 'cmnty.my.id']);
  assert.deepEqual(source, ['cmntydev.cv', 'cyou.web.id', 'cmnty.qzz.io', 'cmnty.my.id']);

  const movedDown = moveListItem(source, 0, 3);
  assert.deepEqual(movedDown, ['cyou.web.id', 'cmnty.qzz.io', 'cmnty.my.id', 'cmntydev.cv']);

  assert.deepEqual(moveListItem(source, -1, 2), source);
  assert.deepEqual(moveListItem(source, 1, 99), source);
  assert.deepEqual(moveListItem(source, 1, 1), source);
});

test('reorderRootDomainsList validates known domains, deduplicates, and preserves omitted items', () => {
  const current = ['cmntydev.cv', 'cyou.web.id', 'cmnty.qzz.io'];

  assert.deepEqual(
    reorderRootDomainsList(current, ['cmnty.qzz.io', 'cmntydev.cv', 'cyou.web.id']),
    ['cmnty.qzz.io', 'cmntydev.cv', 'cyou.web.id']
  );

  // Deduplicates and preserves omitted existing domain at the end
  assert.deepEqual(
    reorderRootDomainsList(current, [' CMNTY.QZZ.IO ', 'cmnty.qzz.io']),
    ['cmnty.qzz.io', 'cmntydev.cv', 'cyou.web.id']
  );

  // Rejects unknown domain or malformed payloads
  assert.equal(reorderRootDomainsList(current, ['evil.com', 'cmntydev.cv']), null);
  assert.equal(reorderRootDomainsList(current, 'cmntydev.cv'), null);
  assert.equal(reorderRootDomainsList(current, [123]), null);
});
