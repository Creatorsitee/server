import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import * as tar from 'tar';
import {
  buildCopyName,
  formatFileModeOctal,
  isArchiveFile,
  isTextEditableFile,
  parseChmodMode,
  resolveConfinedPath,
} from './core.ts';

export interface ServerFileEntry {
  name: string;
  path: string;
  type: 'directory' | 'file';
  size: number;
  modifiedAt: string;
  editable: boolean;
  isArchive: boolean;
  mode: string;
}

export function listDirectoryEntries(
  serverDir: string,
  relPath: string
): { currentPath: string; entries: ServerFileEntry[] } {
  fs.mkdirSync(serverDir, { recursive: true });
  const targetDir = resolveConfinedPath(serverDir, relPath);
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    throw Object.assign(new Error('Directory not found.'), { statusCode: 404 });
  }

  const entries: ServerFileEntry[] = fs.readdirSync(targetDir, { withFileTypes: true }).map((entry) => {
    const full = path.join(targetDir, entry.name);
    const st = fs.lstatSync(full);
    const rel = path.relative(serverDir, full).replace(/\\/g, '/');
    const isDir = entry.isDirectory();
    return {
      name: entry.name,
      path: rel,
      type: isDir ? 'directory' : 'file',
      size: isDir ? 0 : st.size,
      modifiedAt: st.mtime.toISOString(),
      editable: entry.isFile() && isTextEditableFile(entry.name),
      isArchive: entry.isFile() && isArchiveFile(entry.name),
      mode: formatFileModeOctal(st.mode),
    };
  });

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    currentPath: path.relative(serverDir, targetDir).replace(/\\/g, '/'),
    entries,
  };
}

export function copyServerEntry(serverDir: string, relPath: string): string {
  const sourceAbs = resolveConfinedPath(serverDir, relPath);
  if (sourceAbs === path.resolve(serverDir)) {
    throw Object.assign(new Error('Cannot duplicate server root directory.'), { statusCode: 403 });
  }
  if (!fs.existsSync(sourceAbs)) {
    throw Object.assign(new Error('Source file or folder not found.'), { statusCode: 404 });
  }

  const parentDir = path.dirname(sourceAbs);
  const existingNames = new Set(fs.readdirSync(parentDir));
  const copyName = buildCopyName(path.basename(sourceAbs), existingNames);
  const destAbs = resolveConfinedPath(parentDir, copyName);

  fs.cpSync(sourceAbs, destAbs, { recursive: true, force: false });
  return path.relative(serverDir, destAbs).replace(/\\/g, '/');
}

export function chmodServerEntry(serverDir: string, relPath: string, modeStr: string): string {
  const parsedMode = parseChmodMode(modeStr);
  if (parsedMode === null) {
    throw Object.assign(new Error('Invalid octal permissions. Use a 3 or 4 digit mode like 0644 or 0755.'), {
      statusCode: 422,
    });
  }
  const targetAbs = resolveConfinedPath(serverDir, relPath);
  if (!fs.existsSync(targetAbs)) {
    throw Object.assign(new Error('File or folder not found.'), { statusCode: 404 });
  }
  fs.chmodSync(targetAbs, parsedMode);
  return formatFileModeOctal(parsedMode);
}

export function moveServerEntries(
  serverDir: string,
  sources: string[],
  destinationDirRel: string
): number {
  const destDirAbs = resolveConfinedPath(serverDir, destinationDirRel);
  fs.mkdirSync(destDirAbs, { recursive: true });
  if (!fs.statSync(destDirAbs).isDirectory()) {
    throw Object.assign(new Error('Destination must be a directory.'), { statusCode: 422 });
  }

  let moved = 0;
  for (const srcRel of sources) {
    const cleanRel = String(srcRel || '').trim();
    if (!cleanRel) continue;
    const srcAbs = resolveConfinedPath(serverDir, cleanRel);
    if (srcAbs === path.resolve(serverDir) || !fs.existsSync(srcAbs)) continue;

    const targetAbs = resolveConfinedPath(destDirAbs, path.basename(srcAbs));
    if (srcAbs === targetAbs) continue;
    if (targetAbs.startsWith(`${srcAbs}${path.sep}`)) {
      throw Object.assign(new Error(`Cannot move "${cleanRel}" inside itself.`), { statusCode: 422 });
    }
    fs.renameSync(srcAbs, targetAbs);
    moved += 1;
  }
  return moved;
}

export function deleteServerEntries(serverDir: string, relPaths: string[]): number {
  let deleted = 0;
  for (const relPath of relPaths) {
    const clean = String(relPath || '').trim();
    if (!clean) continue;
    const targetAbs = resolveConfinedPath(serverDir, clean);
    if (targetAbs === path.resolve(serverDir)) {
      throw Object.assign(new Error('Cannot delete server root directory.'), { statusCode: 403 });
    }
    if (fs.existsSync(targetAbs)) {
      fs.rmSync(targetAbs, { recursive: true, force: true });
      deleted += 1;
    }
  }
  return deleted;
}

export async function archiveServerEntries(
  serverDir: string,
  rootRelDir: string,
  relFiles: string[],
  format: 'tar.gz' | 'zip' = 'tar.gz'
): Promise<{ name: string; path: string }> {
  if (relFiles.length === 0) {
    throw Object.assign(new Error('Select at least one file or folder to archive.'), { statusCode: 422 });
  }
  const baseDirAbs = resolveConfinedPath(serverDir, rootRelDir);
  if (!fs.existsSync(baseDirAbs) || !fs.statSync(baseDirAbs).isDirectory()) {
    throw Object.assign(new Error('Working directory not found.'), { statusCode: 404 });
  }

  const relativeToCwd: string[] = [];
  for (const item of relFiles) {
    const abs = resolveConfinedPath(serverDir, item);
    if (!fs.existsSync(abs)) {
      throw Object.assign(new Error(`File not found: ${item}`), { statusCode: 404 });
    }
    const relFromCwd = path.relative(baseDirAbs, abs).replace(/\\/g, '/');
    if (!relFromCwd || relFromCwd.startsWith('..')) {
      throw Object.assign(new Error(`Invalid archive item outside current folder: ${item}`), {
        statusCode: 403,
      });
    }
    relativeToCwd.push(relFromCwd);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const archiveName = `archive-${stamp}.${format === 'zip' ? 'zip' : 'tar.gz'}`;
  const archiveAbs = resolveConfinedPath(baseDirAbs, archiveName);

  if (format === 'zip') {
    const zip = new AdmZip();
    for (const rel of relativeToCwd) {
      const abs = path.join(baseDirAbs, rel);
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        zip.addLocalFolder(abs, rel);
      } else {
        const dirPrefix = path.dirname(rel) === '.' ? '' : path.dirname(rel);
        zip.addLocalFile(abs, dirPrefix);
      }
    }
    zip.writeZip(archiveAbs);
  } else {
    await tar.c(
      {
        gzip: true,
        cwd: baseDirAbs,
        file: archiveAbs,
      },
      relativeToCwd
    );
  }

  return {
    name: archiveName,
    path: path.relative(serverDir, archiveAbs).replace(/\\/g, '/'),
  };
}

export async function unarchiveServerEntry(
  serverDir: string,
  relArchivePath: string
): Promise<{ extractedCount: number; targetDir: string }> {
  const archiveAbs = resolveConfinedPath(serverDir, relArchivePath);
  if (!fs.existsSync(archiveAbs) || !fs.statSync(archiveAbs).isFile()) {
    throw Object.assign(new Error('Archive file not found.'), { statusCode: 404 });
  }

  const lower = path.basename(archiveAbs).toLowerCase();
  const extractDir = path.dirname(archiveAbs);
  let extractedCount = 0;

  if (lower.endsWith('.zip')) {
    const zip = new AdmZip(archiveAbs);
    const entries = zip.getEntries();

    // Pre-validate every entry against zip-slip traversal before writing anything
    for (const entry of entries) {
      const cleanName = entry.entryName.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!cleanName) continue;
      if (cleanName.split('/').includes('..') || path.isAbsolute(entry.entryName)) {
        throw Object.assign(new Error(`Unsafe archive entry: ${entry.entryName}`), { statusCode: 403 });
      }
      resolveConfinedPath(extractDir, cleanName);
    }

    for (const entry of entries) {
      const cleanName = entry.entryName.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!cleanName) continue;
      const destAbs = resolveConfinedPath(extractDir, cleanName);
      if (entry.isDirectory) {
        fs.mkdirSync(destAbs, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(destAbs), { recursive: true });
        fs.writeFileSync(destAbs, entry.getData());
      }
      extractedCount += 1;
    }
  } else if (lower.endsWith('.tar') || lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    // Validate archive entries before extracting to block traversal or symlinks escaping serverDir
    const unsafeEntries: string[] = [];
    await tar.t({
      file: archiveAbs,
      onReadEntry: (entry) => {
        try {
          const clean = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
          if (clean) resolveConfinedPath(extractDir, clean);
          if (entry.type === 'SymbolicLink' || entry.type === 'Link') {
            const linkTarget = entry.linkpath || '';
            if (path.isAbsolute(linkTarget)) {
              unsafeEntries.push(entry.path);
            } else if (linkTarget) {
              resolveConfinedPath(extractDir, path.join(path.dirname(clean), linkTarget));
            }
          }
          extractedCount += 1;
        } catch {
          unsafeEntries.push(entry.path);
        }
      },
    });
    if (unsafeEntries.length > 0) {
      throw Object.assign(new Error(`Unsafe archive path detected: ${unsafeEntries[0]}`), {
        statusCode: 403,
      });
    }

    await tar.x({
      file: archiveAbs,
      cwd: extractDir,
      preservePaths: false,
    });
  } else {
    throw Object.assign(new Error('Unsupported archive format. Supported: .zip, .tar, .tar.gz, .tgz'), {
      statusCode: 422,
    });
  }

  return {
    extractedCount,
    targetDir: path.relative(serverDir, extractDir).replace(/\\/g, '/'),
  };
}
