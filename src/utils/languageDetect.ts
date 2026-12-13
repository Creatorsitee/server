export type LanguageId =
  | 'plaintext'
  | 'javascript'
  | 'typescript'
  | 'jsx'
  | 'tsx'
  | 'html'
  | 'css'
  | 'json'
  | 'markdown'
  | 'python'
  | 'php'
  | 'xml'
  | 'yaml'
  | 'sql'
  | 'java'
  | 'cpp'
  | 'rust'
  | 'go'
  | 'shell'
  | 'dockerfile'
  | 'toml'
  | 'ini'
  | 'nginx'
  | 'ruby'
  | 'lua'
  | 'perl'
  | 'powershell';

export const LANGUAGE_OPTIONS: Array<{ id: LanguageId; label: string }> = [
  { id: 'plaintext', label: 'Plain Text' },
  { id: 'html', label: 'HTML' },
  { id: 'css', label: 'CSS / SCSS' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'jsx', label: 'JSX' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'tsx', label: 'TSX' },
  { id: 'json', label: 'JSON' },
  { id: 'php', label: 'PHP' },
  { id: 'python', label: 'Python' },
  { id: 'go', label: 'Go' },
  { id: 'rust', label: 'Rust' },
  { id: 'java', label: 'Java' },
  { id: 'cpp', label: 'C / C++' },
  { id: 'sql', label: 'SQL' },
  { id: 'ruby', label: 'Ruby' },
  { id: 'lua', label: 'Lua' },
  { id: 'perl', label: 'Perl' },
  { id: 'shell', label: 'Shell / Bash / Env' },
  { id: 'powershell', label: 'PowerShell' },
  { id: 'yaml', label: 'YAML' },
  { id: 'toml', label: 'TOML' },
  { id: 'ini', label: 'INI / Properties' },
  { id: 'xml', label: 'XML / SVG' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'dockerfile', label: 'Dockerfile' },
  { id: 'nginx', label: 'Nginx Config' },
];

export function detectLanguageId(fileName: string): LanguageId {
  const clean = fileName.trim().toLowerCase();
  const base = clean.split('/').pop() || clean;

  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'nginx.conf' || base.endsWith('.nginx')) return 'nginx';
  if (base === '.env' || base.startsWith('.env.') || base === 'makefile') return 'shell';
  if (base === '.htaccess') return 'nginx';

  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot) : '';

  switch (ext) {
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.jsx':
      return 'jsx';
    case '.ts':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.tsx':
      return 'tsx';
    case '.html':
    case '.htm':
    case '.vue':
    case '.svelte':
    case '.astro':
      return 'html';
    case '.css':
    case '.scss':
    case '.less':
      return 'css';
    case '.json':
    case '.jsonc':
      return 'json';
    case '.md':
    case '.mdx':
      return 'markdown';
    case '.py':
    case '.pyw':
      return 'python';
    case '.php':
    case '.phtml':
      return 'php';
    case '.xml':
    case '.svg':
      return 'xml';
    case '.yml':
    case '.yaml':
      return 'yaml';
    case '.sql':
      return 'sql';
    case '.java':
    case '.kt':
      return 'java';
    case '.c':
    case '.cc':
    case '.cpp':
    case '.cxx':
    case '.h':
    case '.hpp':
      return 'cpp';
    case '.rs':
      return 'rust';
    case '.go':
      return 'go';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'shell';
    case '.toml':
      return 'toml';
    case '.ini':
    case '.conf':
    case '.properties':
    case '.cfg':
      return 'ini';
    case '.rb':
      return 'ruby';
    case '.lua':
      return 'lua';
    case '.pl':
    case '.pm':
      return 'perl';
    case '.ps1':
      return 'powershell';
    default:
      return 'plaintext';
  }
}
