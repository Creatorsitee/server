import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validateDomainHostname,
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
} from './core.ts';
import {
  archiveServerEntries,
  chmodServerEntry,
  copyServerEntry,
  listDirectoryEntries,
  moveServerEntries,
  unarchiveServerEntry,
} from './files.ts';
import { ensurePanelSecrets } from './store.ts';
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
