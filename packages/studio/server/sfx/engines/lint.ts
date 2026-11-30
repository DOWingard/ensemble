// A first look at an agent's sound code before it runs: imports outside the allowed modules and
// tokens that reach for files, code loading or interpreter internals are refused with the token
// and its line, so the agent can fix the code at once. A seat belt, not the security boundary:
// the sandbox is.

export type LintProblem = {token: string; line: number};

const PYTHON_MODULES = new Set(['numpy', 'scipy', 'pedalboard', 'math', 'random', 'itertools', 'functools', 'typing', 'dataclasses']);
const PYTHON_TOKENS: [RegExp, string][] = [
  [/\bopen\s*\(/, 'open('],
  [/__import__/, '__import__'],
  [/\beval\s*\(/, 'eval('],
  [/\bexec\s*\(/, 'exec('],
  [/\bcompile\s*\(/, 'compile('],
  [/\bglobals\s*\(/, 'globals('],
  [/\bgetattr\s*\(/, 'getattr('],
  [/__builtins__/, '__builtins__'],
  [/__subclasses__/, '__subclasses__'],
];

/** The first import or token the Python engine refuses, or null. */
export const lintPython = (code: string): LintProblem | null => {
  const lines = code.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    for (const [re, token] of PYTHON_TOKENS) if (re.test(text)) return {token, line: i + 1};
    for (const statement of text.split(';')) {
      const s = statement.trim();
      const from = /^from\s+(\S+)\s+import\b/.exec(s);
      if (from) {
        const root = from[1].split('.')[0];
        if (!root || !PYTHON_MODULES.has(root)) return {token: `from ${from[1]} import`, line: i + 1};
        continue;
      }
      const imp = /^import\s+(.+)$/.exec(s);
      if (imp) {
        for (const part of imp[1].split(',')) {
          const name = part.trim().split(/\s+as\s+/)[0].trim();
          const root = name.split('.')[0];
          if (!PYTHON_MODULES.has(root)) return {token: `import ${name}`, line: i + 1};
        }
      }
    }
  }
  return null;
};

/** Pd objects that touch files, the network, the host program or other patches. */
const PD_OBJECTS = new Set(['soundfiler', 'writesf~', 'readsf~', 'textfile', 'qlist', 'text', 'file', 'netsend', 'netreceive', 'pdcontrol', 'savestate', 'openpanel', 'savepanel', 'declare', 'oscparse', 'oscformat', 'clone']);

/** The first object or message the Pure Data engine refuses, or null. */
export const lintPd = (code: string): LintProblem | null => {
  // A Pd file is a list of records ending in ";" (escaped "\;" inside a record).
  const lines = code.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const obj = /^#X\s+obj\s+-?\d+\s+-?\d+\s+(\S+?)[\s;]/.exec(text);
    if (obj && PD_OBJECTS.has(obj[1])) return {token: obj[1], line: i + 1};
    // Messages to the "pd" receiver open patches, quit or change audio settings.
    if (/\\;\s*pd\b/.test(text) || /^#X\s+obj\s+-?\d+\s+-?\d+\s+(s|send)\s+pd\b/.test(text)) return {token: 'pd message', line: i + 1};
  }
  if (!/\boutlet~/.test(code)) return {token: 'no [outlet~]', line: 1};
  return null;
};
