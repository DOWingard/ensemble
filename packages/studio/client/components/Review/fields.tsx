// Inline editors for the review cards. A field shows its value as text; clicking it (or Enter when
// focused) edits a local draft that is committed on Enter / blur and dropped on Esc. The draft is
// local state, so review updates arriving while the user types (the director editing the same
// file) never overwrite it. A rejected edit (422) keeps the draft and lists the server's problems
// under the field. Validation problems already on file show under the field they point at (`at`).
import {createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode} from 'react';
import type {StoryProblem} from '../../../shared/types';
import type {PatchResult} from '../../store';

export type Commit<T> = (value: T) => Promise<PatchResult>;

type Failure = {message: string; problems: StoryProblem[]} | null;

/** Problems of the card by key (file + JSON pointer); see attachProblems. */
const ProblemCtx = createContext<(key: string) => StoryProblem[]>(() => []);
export const ProblemScope = ProblemCtx.Provider;
const useAt = (key: string | undefined) => {
  const at = useContext(ProblemCtx);
  return key ? at(key) : [];
};

/** The last commit's failure when there is one, else the problems on file at `at`. */
export function FieldProblems({failure, at}: {failure: Failure; at?: string}) {
  const attached = useAt(at);
  if (!failure && !attached.length) return null;
  const list = !failure ? attached : failure.problems.length ? failure.problems : [{file: '', severity: 'error' as const, message: failure.message}];
  return (
    <ul className="rv-field-problems" role="alert">
      {list.map((p, i) => (
        <li key={i} className={`rv-prob-${p.severity}`}>
          {p.message}
        </li>
      ))}
    </ul>
  );
}

/** Runs a commit, tracking the saving state and the failure to show. */
function useCommit() {
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure>(null);
  const alive = useRef(true);
  // Set on (re)mount too: development mode mounts effects twice.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const run = async (fn: () => Promise<PatchResult>): Promise<boolean> => {
    setSaving(true);
    const r = await fn();
    if (!alive.current) return r.ok;
    setSaving(false);
    setFailure(r.ok ? null : {message: r.message, problems: r.problems});
    return r.ok;
  };
  return {saving, failure, setFailure, run};
}

type TextProps = {
  value: string;
  onCommit: Commit<string>;
  multiline?: boolean;
  placeholder?: string;
  mono?: boolean;
  /** Accessible name (the visible label usually sits next to the field). */
  label: string;
  className?: string;
  /** Empty values are refused client-side (the server would reject them anyway). */
  required?: boolean;
  /** Problem key (file + JSON pointer) whose problems show under the field. */
  at?: string;
};

export function EditText({value, onCommit, multiline, placeholder, mono, label, className, required, at}: TextProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const {saving, failure, setFailure, run} = useCommit();
  const inputRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  // Changed elsewhere (e.g. by the director) while this field is open: shown as a hint, never applied.
  const [changedUnder, setChangedUnder] = useState(false);
  const openedWith = useRef(value);
  // Set once the editor closes, so a blur fired while it unmounts does not commit again.
  const closed = useRef(true);

  useEffect(() => {
    if (editing && value !== openedWith.current) setChangedUnder(true);
  }, [value, editing]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!editing || !el || !multiline) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, 320)}px`;
  }, [draft, editing, multiline]);

  const open = () => {
    if (editing) return;
    openedWith.current = value;
    closed.current = false;
    setDraft(value);
    setChangedUnder(false);
    setFailure(null);
    setEditing(true);
  };
  useEffect(() => {
    if (!editing) return;
    const el = inputRef.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);

  const cancel = () => {
    closed.current = true;
    setEditing(false);
    setFailure(null);
  };
  const commit = async () => {
    const next = multiline ? draft.replace(/\s+$/, '') : draft.trim();
    if (next === value) {
      cancel();
      return;
    }
    if (required && !next.trim()) {
      setFailure({message: `${label} cannot be empty.`, problems: []});
      return;
    }
    if (await run(() => onCommit(next))) {
      closed.current = true;
      setEditing(false);
    } else {
      // The input was disabled while saving and lost focus; give it back for the correction.
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    } else if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void commit();
    }
  };

  if (!editing) {
    return (
      <div className={`rv-field-wrap ${className ?? ''}`}>
        <div
          className={`rv-value${mono ? ' mono' : ''}${multiline ? ' multiline' : ''}${value ? '' : ' empty'}`}
          role="button"
          tabIndex={0}
          aria-label={`${label}: ${value || 'empty'}. Press Enter to edit.`}
          title="Click to edit"
          onClick={open}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              open();
            }
          }}
        >
          {value || placeholder || 'Empty'}
        </div>
        <FieldProblems failure={failure} at={at} />
      </div>
    );
  }
  const common = {
    ref: inputRef,
    className: `rv-input${mono ? ' mono' : ''}`,
    value: draft,
    disabled: saving,
    'aria-label': label,
    placeholder,
    onChange: (e: {target: {value: string}}) => setDraft(e.target.value),
    onKeyDown,
    onBlur: () => {
      if (!saving && !closed.current) void commit();
    },
  };
  return (
    <div className={`rv-field-wrap editing ${className ?? ''}`}>
      {multiline ? <textarea rows={2} {...common} /> : <input type="text" {...common} />}
      <div className="rv-edit-hint">
        {saving ? 'Saving…' : multiline ? 'Ctrl+Enter to save · Esc to cancel' : 'Enter to save · Esc to cancel'}
        {changedUnder && !saving && <span className="rv-changed"> · changed by the director meanwhile; saving replaces it</span>}
      </div>
      <FieldProblems failure={failure} at={at} />
    </div>
  );
}

type SelectProps<T extends string> = {
  value: T;
  options: readonly {value: T; label: string}[];
  onCommit: Commit<T>;
  label: string;
  className?: string;
  disabled?: boolean;
  title?: string;
  at?: string;
};

export function EditSelect<T extends string>({value, options, onCommit, label, className, disabled, title, at}: SelectProps<T>) {
  const {saving, failure, run} = useCommit();
  const known = options.some((o) => o.value === value);
  return (
    <div className={`rv-field-wrap ${className ?? ''}`}>
      <select
        className="rv-select"
        value={value}
        aria-label={label}
        title={title}
        disabled={disabled || saving}
        onChange={(e) => void run(() => onCommit(e.target.value as T))}
      >
        {!known && <option value={value}>{value || '—'}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <FieldProblems failure={failure} at={at} />
    </div>
  );
}

type NumberProps = {
  value: number | undefined;
  onCommit: Commit<number | undefined>;
  label: string;
  /** Empty input deletes the value (optional fields). */
  optional?: boolean;
  integer?: boolean;
  min?: number;
  step?: number;
  suffix?: string;
  className?: string;
  at?: string;
};

export function EditNumber({value, onCommit, label, optional, integer, min, step, suffix, className, at}: NumberProps) {
  // NaN: a stored value that is not a number (an invalid file), shown empty.
  const shown = value === undefined || Number.isNaN(value) ? '' : String(value);
  const [draft, setDraft] = useState(shown);
  const [focused, setFocused] = useState(false);
  const {saving, failure, setFailure, run} = useCommit();
  const id = useId();
  useEffect(() => {
    if (!focused) setDraft(shown);
  }, [shown, focused]);

  const commit = async () => {
    const raw = draft.trim();
    if (raw === shown) return;
    if (!raw) {
      if (!optional) {
        setFailure({message: `${label} is required.`, problems: []});
        return;
      }
      await run(() => onCommit(undefined));
      return;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || (min !== undefined && n < min)) {
      setFailure({message: `${label} must be ${integer ? 'a whole number' : 'a number'}${min !== undefined ? ` ≥ ${min}` : ''}.`, problems: []});
      return;
    }
    if (!(await run(() => onCommit(n)))) return;
  };
  return (
    <div className={`rv-field-wrap rv-num ${className ?? ''}`}>
      <span className="rv-num-box">
        <input
          id={id}
          className="rv-input rv-input-num mono"
          type="text"
          inputMode="decimal"
          value={draft}
          placeholder={optional ? '—' : undefined}
          disabled={saving}
          aria-label={label}
          step={step}
          onFocus={() => setFocused(true)}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            setFocused(false);
            void commit();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              (e.target as HTMLInputElement).blur();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setDraft(shown);
              setFailure(null);
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
        {suffix && <span className="rv-num-suffix">{suffix}</span>}
      </span>
      <FieldProblems failure={failure} at={at} />
    </div>
  );
}

/** A labelled field row: label on the left, editor on the right (stacks when narrow). */
export function Row({label, hint, children}: {label: string; hint?: string; children: ReactNode}) {
  return (
    <div className="rv-row">
      <span className="rv-label" title={hint}>
        {label}
      </span>
      <div className="rv-row-body">{children}</div>
    </div>
  );
}

/** A card section with a title, an optional count and add button, and list-level problems. */
export function Section({
  title,
  count,
  hint,
  onAdd,
  addLabel,
  failure,
  at,
  children,
}: {
  at?: string;
  title: string;
  count?: number;
  hint?: string;
  onAdd?: () => void;
  addLabel?: string;
  failure?: Failure;
  children: ReactNode;
}) {
  return (
    <section className="rv-section" aria-label={title}>
      <h3 className="rv-section-title" title={hint}>
        {title}
        {count !== undefined && <span className="side-count">{count}</span>}
        {onAdd && (
          <button type="button" className="rv-add" onClick={onAdd} title={addLabel ?? 'Add a row'}>
            + {addLabel ?? 'Add'}
          </button>
        )}
      </h3>
      <FieldProblems failure={failure ?? null} />
      <ItemProblems at={at} />
      {children}
    </section>
  );
}

/** Problems on file at one key that has no single field (a list row, an object). */
export function ItemProblems({at}: {at?: string}) {
  return <FieldProblems failure={null} at={at} />;
}

/** Add/remove for list sections: runs the edit and keeps the failure for the section header. */
export function useListOps() {
  const {saving, failure, run} = useCommit();
  return {busy: saving, failure, apply: (fn: () => Promise<PatchResult>) => void run(fn)};
}

export function RemoveButton({onClick, label, disabled}: {onClick: () => void; label: string; disabled?: boolean}) {
  return (
    <button type="button" className="rv-remove" aria-label={label} title={label} onClick={onClick} disabled={disabled}>
      ×
    </button>
  );
}
