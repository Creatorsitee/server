import path from 'node:path';
import { resolveConfinedPath } from './core.ts';
import type { ServerStartupConfig, VpsServerRecord } from './store.ts';

export interface DockerImageOption {
  id: string;
  label: string;
  runtime: 'node' | 'static';
  spaMode?: boolean;
  defaultCommand: string;
}

export const DOCKER_IMAGES: DockerImageOption[] = [
  {
    id: 'ghcr.io/parkervcp/yolks:nodejs_22',
    label: 'Node.js 22 (ghcr.io/parkervcp/yolks:nodejs_22)',
    runtime: 'node',
    defaultCommand: 'node {{NODE_ARGS}} {{MAIN_FILE}}',
  },
  {
    id: 'ghcr.io/parkervcp/yolks:nodejs_20',
    label: 'Node.js 20 LTS (ghcr.io/parkervcp/yolks:nodejs_20)',
    runtime: 'node',
    defaultCommand: 'node {{NODE_ARGS}} {{MAIN_FILE}}',
  },
  {
    id: 'ghcr.io/parkervcp/yolks:nodejs_18',
    label: 'Node.js 18 (ghcr.io/parkervcp/yolks:nodejs_18)',
    runtime: 'node',
    defaultCommand: 'node {{NODE_ARGS}} {{MAIN_FILE}}',
  },
  {
    id: 'ghcr.io/cmnty/static-web:nginx',
    label: 'Static Web Engine (ghcr.io/cmnty/static-web:nginx)',
    runtime: 'static',
    spaMode: false,
    defaultCommand: 'static-serve {{MAIN_FILE}}',
  },
  {
    id: 'ghcr.io/cmnty/static-web:spa',
    label: 'Static Web SPA (ghcr.io/cmnty/static-web:spa)',
    runtime: 'static',
    spaMode: true,
    defaultCommand: 'static-serve {{MAIN_FILE}}',
  },
];

export const DEFAULT_NODE_IMAGE = 'ghcr.io/parkervcp/yolks:nodejs_20';
export const DEFAULT_STATIC_IMAGE = 'ghcr.io/cmnty/static-web:nginx';

const RESERVED_ENV_KEYS = new Set([
  'PORT',
  'HOST',
  'HOSTNAME',
  'SERVER_PORT',
  'SERVER_IP',
  'PATH',
  'HOME',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'SESSION_SECRET',
  'APP_ENCRYPTION_KEY',
  'ADMIN_PASSCODE',
]);

export function getDefaultStartupConfig(
  runtime: 'static' | 'node',
  existingEntryFile?: string
): ServerStartupConfig {
  if (runtime === 'node') {
    return {
      startupCommand: 'node {{NODE_ARGS}} {{MAIN_FILE}}',
      dockerImage: DEFAULT_NODE_IMAGE,
      variables: {
        MAIN_FILE: (existingEntryFile || 'index.js').trim() || 'index.js',
        NODE_ARGS: '',
        NODE_ENV: 'production',
        BUILD_COMMAND: '',
        NPM_COMMAND: 'start',
        AUTO_INSTALL: '0',
        AUTO_UPDATE: '0',
        GIT_ADDRESS: '',
        BRANCH: '',
        USER_UPLOAD: '0',
      },
      customEnv: {},
    };
  }

  return {
    startupCommand: 'static-serve {{MAIN_FILE}}',
    dockerImage: DEFAULT_STATIC_IMAGE,
    variables: {
      MAIN_FILE: (existingEntryFile || 'index.html').trim() || 'index.html',
      FALLBACK_FILE: '404.html',
      CACHE_CONTROL: 'no-cache',
      AUTO_UPDATE: '0',
      GIT_ADDRESS: '',
      BRANCH: '',
      USER_UPLOAD: '0',
    },
    customEnv: {},
  };
}

export function normalizeServerStartup(server: VpsServerRecord): ServerStartupConfig {
  const defaults = getDefaultStartupConfig(server.runtime, server.entryFile);
  const raw = server.startup;
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const dockerImage =
    typeof raw.dockerImage === 'string' && DOCKER_IMAGES.some((img) => img.id === raw.dockerImage)
      ? raw.dockerImage
      : defaults.dockerImage;

  const startupCommand =
    typeof raw.startupCommand === 'string' && raw.startupCommand.trim()
      ? raw.startupCommand.trim()
      : defaults.startupCommand;

  const mergedVars: Record<string, string> = { ...defaults.variables };
  if (raw.variables && typeof raw.variables === 'object') {
    for (const [k, v] of Object.entries(raw.variables)) {
      if (typeof v === 'string') {
        mergedVars[k] = v;
      }
    }
  }
  if (!mergedVars.MAIN_FILE || !mergedVars.MAIN_FILE.trim()) {
    mergedVars.MAIN_FILE = defaults.variables.MAIN_FILE;
  }

  const customEnv: Record<string, string> = {};
  if (raw.customEnv && typeof raw.customEnv === 'object') {
    for (const [k, v] of Object.entries(raw.customEnv)) {
      if (isValidEnvKey(k) && typeof v === 'string') {
        customEnv[k] = v;
      }
    }
  }

  return {
    startupCommand,
    dockerImage,
    variables: mergedVars,
    customEnv,
  };
}

export function isValidEnvKey(key: string): boolean {
  const clean = key.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(clean)) return false;
  if (RESERVED_ENV_KEYS.has(clean.toUpperCase())) return false;
  return true;
}

export function resolveStartupCommand(
  template: string,
  variables: Record<string, string>,
  fallbackPort?: number
): string {
  const withBuiltins: Record<string, string> = {
    ...variables,
    ...(fallbackPort ? { SERVER_PORT: String(fallbackPort) } : {}),
  };

  const replaced = template.replace(/\{\{\s*([A-Z0-9_]+)\s*\}\}/gi, (_match, key: string) => {
    const upper = key.toUpperCase();
    return withBuiltins[upper] ?? '';
  });

  return replaced.replace(/\s+/g, ' ').trim();
}

export interface ParsedStartupInvocation {
  executable: 'node' | 'npm' | 'npx' | 'static-serve';
  args: string[];
  resolvedEntryFile?: string;
}

export interface ParsedBuildInvocation {
  executable: 'npm' | 'npx' | 'node';
  args: string[];
}

const SHELL_METACHARS_PATTERN = /[;&|`$<>()\n\r]/;

function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }

  if (quote) {
    throw new Error('Unclosed quote in startup command.');
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

export function parseSafeBuildInvocation(
  buildCommand: string,
  serverDir: string
): ParsedBuildInvocation | null {
  const trimmed = buildCommand.trim();
  if (!trimmed) return null;
  if (SHELL_METACHARS_PATTERN.test(trimmed)) {
    throw new Error('Build command contains disallowed shell operators (; & | ` $ < >).');
  }
  const tokens = tokenizeCommand(trimmed);
  if (tokens.length === 0) return null;

  const cmd = tokens[0].toLowerCase();
  const rest = tokens.slice(1);

  if (cmd === 'npm') {
    const sub = (rest[0] || '').toLowerCase();
    if (sub === 'run') {
      const scriptName = rest[1] || '';
      if (!/^[a-zA-Z0-9:_-]+$/.test(scriptName)) {
        throw new Error('Invalid npm build script name.');
      }
      return { executable: 'npm', args: ['run', scriptName, ...rest.slice(2)] };
    }
    if (sub === 'install' || sub === 'ci' || sub === 'build') {
      return { executable: 'npm', args: [sub, ...rest.slice(1)] };
    }
    throw new Error('Allowed npm build commands are "npm run <script>", "npm install", "npm ci", or "npm build".');
  }

  if (cmd === 'npx') {
    const binName = rest[0] || '';
    if (!/^[a-zA-Z0-9@._/-]+$/.test(binName)) {
      throw new Error('Invalid npx binary name in build command.');
    }
    return { executable: 'npx', args: ['--no-install', binName, ...rest.slice(1)] };
  }

  if (cmd === 'node') {
    if (rest.length === 0) {
      throw new Error('Node build command must specify a script file.');
    }
    const cleanEntry = rest[0].replace(/^\/home\/container\//, '');
    const entryAbs = resolveConfinedPath(serverDir, cleanEntry);
    return { executable: 'node', args: [entryAbs, ...rest.slice(1)] };
  }

  throw new Error('Unsupported build command. Use "npm run <script>", "npx <tool>", or "node <script>".');
}

export function parseSafeStartupInvocation(
  resolvedCommand: string,
  runtime: 'static' | 'node',
  serverDir: string
): ParsedStartupInvocation {
  const trimmed = resolvedCommand.trim();
  if (!trimmed) {
    throw new Error('Startup command cannot be empty.');
  }
  if (SHELL_METACHARS_PATTERN.test(trimmed)) {
    throw new Error('Startup command contains disallowed shell operators (; & | ` $ < >).');
  }

  const tokens = tokenizeCommand(trimmed);
  if (tokens.length === 0) {
    throw new Error('Startup command cannot be empty.');
  }

  const cmd = tokens[0].toLowerCase();
  const rest = tokens.slice(1);

  if (runtime === 'static') {
    if (cmd !== 'static-serve') {
      throw new Error('Static Web runtime must start with "static-serve {{MAIN_FILE}}".');
    }
    const targetFile = (rest[0] || 'index.html').trim();
    resolveConfinedPath(serverDir, targetFile);
    return {
      executable: 'static-serve',
      args: [targetFile],
      resolvedEntryFile: targetFile,
    };
  }

  if (cmd === 'node') {
    if (rest.length === 0) {
      throw new Error('Node.js startup command must specify a script file (e.g. node index.js).');
    }

    const args: string[] = [];
    let foundEntry: string | undefined;

    for (const tok of rest) {
      if (!foundEntry && tok.startsWith('-')) {
        if (tok === '-e' || tok === '--eval' || tok === '-p' || tok === '--print') {
          throw new Error('Inline eval flags (-e / --eval / -p) are not permitted in startup command.');
        }
        if (tok.startsWith('--env-file=')) {
          const envRel = tok.slice('--env-file='.length);
          const resolvedEnv = resolveConfinedPath(serverDir, envRel);
          args.push(`--env-file=${resolvedEnv}`);
        } else {
          args.push(tok);
        }
      } else if (!foundEntry) {
        const cleanEntry = tok.replace(/^\/home\/container\//, '');
        const entryAbs = resolveConfinedPath(serverDir, cleanEntry);
        foundEntry = cleanEntry;
        args.push(entryAbs);
      } else {
        args.push(tok);
      }
    }

    if (!foundEntry) {
      throw new Error('Node.js startup command must include an entry script file.');
    }

    return {
      executable: 'node',
      args,
      resolvedEntryFile: foundEntry,
    };
  }

  if (cmd === 'npm') {
    const sub = (rest[0] || '').toLowerCase();
    if (sub === 'start') {
      return {
        executable: 'npm',
        args: ['start', ...rest.slice(1)],
      };
    }
    if (sub === 'run') {
      const scriptName = rest[1] || '';
      if (!/^[a-zA-Z0-9:_-]+$/.test(scriptName)) {
        throw new Error('Invalid npm script name in startup command.');
      }
      return {
        executable: 'npm',
        args: ['run', scriptName, ...rest.slice(2)],
      };
    }
    throw new Error('Allowed npm startup commands are "npm start" or "npm run <script>".');
  }

  if (cmd === 'npx') {
    const binName = rest[0] || '';
    if (!/^[a-zA-Z0-9@._/-]+$/.test(binName)) {
      throw new Error('Invalid binary name in npx startup command.');
    }
    return {
      executable: 'npx',
      args: ['--no-install', binName, ...rest.slice(1)],
    };
  }

  throw new Error(`Unsupported startup executable "${tokens[0]}". Use "node", "npm", or "npx" for Node.js, or "static-serve" for Static Web.`);
}

export function validateGitAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith('169.254.')
  ) {
    return null;
  }
  return parsed.toString();
}

export function isValidGitBranch(branch: string): boolean {
  const trimmed = branch.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('-')) return false;
  return /^[a-zA-Z0-9._/-]{1,120}$/.test(trimmed);
}
