// The lab's page: a coverage bar over every token of the style, and the cards. A card plays its
// contexts with either the value the style has now or the candidate; which is which can be hidden.
import {Player} from '@remotion/player';
import style from 'channel-style';
import React, {useEffect, useMemo, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {S} from '@stack/style';
import {CARDS, type Card} from './cards';

type Decision = {at: string; card: string; token: string; state: 'locked' | 'inherited' | 'undecided'; value: unknown; previous: unknown; note?: string};
type LabState = {styleFile: string; decisionsFile: string; style: Record<string, unknown>; decisions: Decision[]; coverage: {total: number; locked: number; inherited: number; undecided: number}};

const logError = (message: string, error: unknown) => console.error(JSON.stringify({timestamp: new Date().toISOString(), level: 'error', context: 'lab-ui', message, error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined}));
const at = (root: unknown, dotted: string): unknown => dotted.split('.').reduce<any>((v, k) => (v && typeof v === 'object' ? v[k] : undefined), root);
/** Sets a value in the page's own copy of the style, which the stack reads as it draws. */
const setLive = (dotted: string, value: unknown) => {
  const keys = dotted.split('.');
  (keys.slice(0, -1).reduce<any>((v, k) => v[k], style) as Record<string, unknown>)[keys.at(-1) as string] = value;
};
const request = async <T,>(method: string, url: string, body?: unknown): Promise<T> => {
  const res = await fetch(url, {method, headers: body ? {'content-type': 'application/json'} : undefined, body: body ? JSON.stringify(body) : undefined});
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `the lab server answered ${res.status}`);
  return data as T;
};

function Coverage({c}: {c: LabState['coverage']}) {
  const pct = (n: number) => `${(100 * n) / c.total}%`;
  return (
    <div className="coverage" id="coverage">
      <div className="coverage-bar" role="img" aria-label={`${c.locked} locked, ${c.inherited} inherited, ${c.undecided} undecided of ${c.total} tokens`}>
        <span className="locked" style={{width: pct(c.locked)}} />
        <span className="inherited" style={{width: pct(c.inherited)}} />
      </div>
      <p>
        {c.locked} locked · {c.inherited} kept without review · {c.undecided} undecided · {c.total} tokens
      </p>
    </div>
  );
}

function CardView({card, lab, onChange}: {card: Card; lab: LabState; onChange: (s: LabState) => void}) {
  const current = at(lab.style, card.token) as number;
  const [candidate, setCandidate] = useState(current);
  const [showing, setShowing] = useState<'current' | 'candidate'>('candidate');
  const [blind, setBlind] = useState(false);
  // Which of A and B is the current value, fixed while the card is up so a blind comparison stays honest.
  const currentIsA = useMemo(() => Math.random() < 0.5, [card.id]);
  const [context, setContext] = useState(0);
  const [note, setNote] = useState('');
  const [status, setStatus] = useState<{kind: 'ok' | 'error'; text: string} | null>(null);
  const [busy, setBusy] = useState(false);
  const last = [...lab.decisions].reverse().find((d) => d.token === card.token);
  const blocked = card.dependsOn.filter((id) => !lab.decisions.some((d) => d.card === id && d.state !== 'undecided'));
  const value = showing === 'current' ? current : candidate;
  setLive(card.token, value);
  const ctx = card.contexts[context];
  const label = (which: 'current' | 'candidate') => (blind ? ((which === 'current') === currentIsA ? 'A' : 'B') : which === 'current' ? `Current (${current} ${card.unit})` : `Candidate (${candidate} ${card.unit})`);
  const order: ('current' | 'candidate')[] = currentIsA ? ['current', 'candidate'] : ['candidate', 'current'];

  const decide = async (state: Decision['state'], v?: number) => {
    setBusy(true);
    setStatus(null);
    try {
      const next = await request<LabState>('POST', '/api/decide', {card: card.id, token: card.token, state, value: v, note});
      setStatus({kind: 'ok', text: state === 'locked' ? `Locked at ${v} ${card.unit}.` : state === 'inherited' ? 'Kept without review.' : 'Marked undecided.'});
      setNote('');
      onChange(next);
    } catch (e) {
      logError('the decision could not be recorded', e);
      setStatus({kind: 'error', text: e instanceof Error ? e.message : String(e)});
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" id={`card-${card.id}`} data-state={last?.state ?? 'undecided'}>
      <header>
        <h2>{card.title}</h2>
        <span className="token">{card.token}</span>
        <span className="state">{last ? `${last.state}${last.state === 'locked' ? ` at ${String(last.value)} ${card.unit}` : ''}` : 'undecided'}</span>
      </header>
      <p className="question">{card.question}</p>
      {blocked.length ? (
        <p className="blocked">Blocked: decide {blocked.join(', ')} first.</p>
      ) : (
        <>
          <div className="tabs" role="tablist">
            {card.contexts.map((c, i) => (
              <button key={c.name} role="tab" aria-selected={i === context} onClick={() => setContext(i)}>
                {c.name}
              </button>
            ))}
          </div>
          {/* One player at a time, at 540p; remounted when the value changes so every animation restarts with it. */}
          <Player
            key={`${ctx.name}-${value}`}
            component={ctx.component}
            durationInFrames={ctx.durationInFrames}
            inFrame={ctx.from}
            outFrame={ctx.to}
            fps={S.canvas.formats.landscape.fps}
            compositionWidth={S.canvas.formats.landscape.width}
            compositionHeight={S.canvas.formats.landscape.height}
            style={{width: 960, height: 540}}
            autoPlay
            muted
            loop
            controls
          />
          <div className="controls">
            <div className="ab" role="radiogroup" aria-label="Which value is playing">
              {order.map((which) => (
                <button key={which} role="radio" aria-checked={showing === which} onClick={() => setShowing(which)}>
                  {label(which)}
                </button>
              ))}
              <label className="blind">
                <input type="checkbox" checked={blind} onChange={(e) => setBlind(e.target.checked)} /> Hide which is which
              </label>
            </div>
            <label className="slider">
              Candidate
              <input type="range" min={card.min} max={card.max} step={card.step} value={candidate} onChange={(e) => { setCandidate(Number(e.target.value)); setShowing('candidate'); }} disabled={blind} />
              <input type="number" min={card.min} max={card.max} step={card.step} value={blind ? '' : candidate} onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n) && n >= card.min && n <= card.max) { setCandidate(n); setShowing('candidate'); } }} disabled={blind} />
              {card.unit}
            </label>
            <input className="note" type="text" placeholder="Why (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
            <div className="actions">
              <button className="primary" disabled={busy} onClick={() => void decide('locked', value)}>
                Lock what is playing
              </button>
              <button disabled={busy} onClick={() => void decide('inherited')}>
                Keep without review
              </button>
              <button disabled={busy || !last} onClick={() => void decide('undecided')}>
                Undecided again
              </button>
            </div>
            {status ? <p className={`status ${status.kind}`} role="status">{status.text}</p> : null}
          </div>
        </>
      )}
    </section>
  );
}

function Lab() {
  const [lab, setLab] = useState<LabState | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    request<LabState>('GET', '/api/state').then(setLab, (e) => {
      logError('the lab state could not be read', e);
      setError(e instanceof Error ? e.message : String(e));
    });
  }, []);
  if (error) return <p className="status error" role="alert">The lab could not start: {error}</p>;
  if (!lab) return <p>Loading…</p>;
  return (
    <main>
      <h1>Taste Lab</h1>
      <p className="where">Deciding <code>{lab.styleFile}</code>. Answers are appended to <code>{lab.decisionsFile}</code>.</p>
      <Coverage c={lab.coverage} />
      {CARDS.map((card) => (
        <CardView key={card.id} card={card} lab={lab} onChange={setLab} />
      ))}
    </main>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(<Lab />);
