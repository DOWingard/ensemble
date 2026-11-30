// Assistant markdown (GFM). Memoised on the text so a streaming message re-parses only its own
// changing part; code blocks get a language label and a copy button; links open in a new tab;
// inline `scenes/<id>.tsx` paths jump to that scene.
import {memo, useEffect, useRef, useState} from 'react';
import ReactMarkdown, {type Components} from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type {Element, ElementContent} from 'hast';
import {SCENE_ID_RE} from '../../../shared/types';
import {clog} from '../../log';
import {IconCheck, IconCopy} from './icons';
import {jumpToRef} from './refNav';

const hastText = (n: ElementContent | Element): string => {
  if (n.type === 'text') return n.value;
  if (n.type === 'element') return n.children.map(hastText).join('');
  return '';
};

const languageOf = (pre: Element | undefined): string | null => {
  const code = pre?.children.find((c): c is Element => c.type === 'element' && c.tagName === 'code');
  const cls: unknown = code?.properties?.className;
  const list: string[] = Array.isArray(cls) ? cls.map(String) : typeof cls === 'string' ? cls.split(/\s+/) : [];
  const lang = list.find((c) => c.startsWith('language-'));
  return lang ? lang.slice('language-'.length) : null;
};

const CopyButton = ({text}: {text: string}) => {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1200);
    } catch (err) {
      clog('warn', 'chat.markdown', 'clipboard write failed', {length: text.length}, err);
    }
  };
  return (
    <button type="button" className="md-copy" onClick={copy} title="Copy code" aria-label="Copy code">
      {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
};

const SCENE_PATH_RE = /^scenes\/([a-z0-9][a-z0-9-]{0,39})\.tsx$/;

const components: Components = {
  a: ({node: _node, href, children, ...rest}) => (
    <a {...rest} href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
  // Block code is rendered here from the hast node, so `code` below only ever sees inline code.
  pre: ({node}) => {
    const text = node ? hastText(node).replace(/\n$/, '') : '';
    const lang = languageOf(node);
    return (
      <div className="md-pre">
        <div className="md-pre-head">
          <span className="md-pre-lang">{lang ?? 'text'}</span>
          <CopyButton text={text} />
        </div>
        <pre>
          <code>{text}</code>
        </pre>
      </div>
    );
  },
  code: ({node: _node, children, className, ...rest}) => {
    const text = typeof children === 'string' ? children : Array.isArray(children) && children.every((c) => typeof c === 'string') ? children.join('') : null;
    const m = text ? SCENE_PATH_RE.exec(text.trim()) : null;
    if (m && SCENE_ID_RE.test(m[1])) {
      const sceneId = m[1];
      return (
        <code
          {...rest}
          className="md-scene-link"
          role="button"
          tabIndex={0}
          title={`Show ${sceneId} in the player`}
          onClick={() => jumpToRef({kind: 'scene', sceneId, source: 'sidebar'})}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              jumpToRef({kind: 'scene', sceneId, source: 'sidebar'});
            }
          }}
        >
          {children}
        </code>
      );
    }
    return (
      <code {...rest} className={className}>
        {children}
      </code>
    );
  },
  table: ({node: _node, children, ...rest}) => (
    <div className="md-table-wrap">
      <table {...rest}>{children}</table>
    </div>
  ),
  img: ({node: _node, alt, src, ...rest}) => <img {...rest} src={typeof src === 'string' ? src : undefined} alt={alt ?? ''} loading="lazy" />,
};

const remarkPlugins = [remarkGfm];

export const Markdown = memo(function Markdown({text}: {text: string}) {
  return (
    <ReactMarkdown remarkPlugins={remarkPlugins} components={components}>
      {text}
    </ReactMarkdown>
  );
});
