import type { Extension } from '@codemirror/state';
import { StreamLanguage } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { oneDark } from '@codemirror/theme-one-dark';
import { javascript } from '@codemirror/lang-javascript';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { php } from '@codemirror/lang-php';
import { xml } from '@codemirror/lang-xml';
import { yaml } from '@codemirror/lang-yaml';
import { sql } from '@codemirror/lang-sql';
import { java } from '@codemirror/lang-java';
import { cpp } from '@codemirror/lang-cpp';
import { rust } from '@codemirror/lang-rust';
import { go } from '@codemirror/lang-go';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { perl } from '@codemirror/legacy-modes/mode/perl';
import { powerShell } from '@codemirror/legacy-modes/mode/powershell';
import type { LanguageId } from './languageDetect';

export const cmntyEditorTheme: Extension = [
  oneDark,
  EditorView.theme(
    {
      '&': {
        backgroundColor: '#0a0a0a',
        color: '#e5e5e5',
        fontSize: '13px',
        fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      },
      '.cm-scroller': {
        backgroundColor: '#0a0a0a',
      },
      '.cm-content': {
        caretColor: '#60a5fa',
        padding: '12px 0',
      },
      '.cm-gutters': {
        backgroundColor: '#121212',
        color: '#737373',
        borderRight: '1px solid #262626',
      },
      '.cm-activeLineGutter': {
        backgroundColor: '#1c1c1c',
        color: '#e5e5e5',
      },
      '.cm-activeLine': {
        backgroundColor: 'rgba(255, 255, 255, 0.04)',
      },
      '&.cm-focused .cm-selectionBackground, ::selection': {
        backgroundColor: 'rgba(59, 130, 246, 0.25)',
      },
      '.cm-cursor': {
        borderLeftColor: '#60a5fa',
      },
    },
    { dark: true }
  ),
];

export function getCodeMirrorExtensions(languageId: LanguageId): Extension[] {
  const base: Extension[] = [EditorView.lineWrapping];

  switch (languageId) {
    case 'javascript':
      return [...base, javascript()];
    case 'jsx':
      return [...base, javascript({ jsx: true })];
    case 'typescript':
      return [...base, javascript({ typescript: true })];
    case 'tsx':
      return [...base, javascript({ jsx: true, typescript: true })];
    case 'html':
      return [...base, html()];
    case 'css':
      return [...base, css()];
    case 'json':
      return [...base, json()];
    case 'markdown':
      return [...base, markdown()];
    case 'python':
      return [...base, python()];
    case 'php':
      return [...base, php()];
    case 'xml':
      return [...base, xml()];
    case 'yaml':
      return [...base, yaml()];
    case 'sql':
      return [...base, sql()];
    case 'java':
      return [...base, java()];
    case 'cpp':
      return [...base, cpp()];
    case 'rust':
      return [...base, rust()];
    case 'go':
      return [...base, go()];
    case 'shell':
      return [...base, StreamLanguage.define(shell)];
    case 'dockerfile':
      return [...base, StreamLanguage.define(dockerFile)];
    case 'toml':
      return [...base, StreamLanguage.define(toml)];
    case 'ini':
      return [...base, StreamLanguage.define(properties)];
    case 'nginx':
      return [...base, StreamLanguage.define(nginx)];
    case 'ruby':
      return [...base, StreamLanguage.define(ruby)];
    case 'lua':
      return [...base, StreamLanguage.define(lua)];
    case 'perl':
      return [...base, StreamLanguage.define(perl)];
    case 'powershell':
      return [...base, StreamLanguage.define(powerShell)];
    case 'plaintext':
    default:
      return base;
  }
}
