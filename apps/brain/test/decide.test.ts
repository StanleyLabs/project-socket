import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadPolicy, type Authorize, type LoadedPolicy } from '../src/policy/cedar.ts';
import { decide, type DecideInput, type Decision } from '../src/policy/decide.ts';

const defaultPolicyPath = fileURLToPath(new URL('../policies/default.cedar', import.meta.url));

const sim = {
  bodyId: 'sim-1',
  bodyKind: 'sim',
} as const;

const POLICY_CAPABILITY = {
  safe: 'sim.echo',
  ask: 'sim.send',
  blocked: 'sim.unlisted',
} as const;

const DECLARED = ['safe', 'ask', 'blocked', 'unknown'] as const;

const STRICTER: Record<'safe' | 'ask' | 'blocked', Record<(typeof DECLARED)[number], Decision['risk']>> = {
  safe: { safe: 'safe', ask: 'ask', blocked: 'blocked', unknown: 'blocked' },
  ask: { safe: 'ask', ask: 'ask', blocked: 'blocked', unknown: 'blocked' },
  blocked: { safe: 'blocked', ask: 'blocked', blocked: 'blocked', unknown: 'blocked' },
};

const PERMIT_ALL_WITH_BROKEN_FORBID = `
permit(principal, action, resource);
forbid(principal, action, resource) when { context.missing };
`;

const ALLOW_ONLY_WITHOUT_APPROVAL = `
permit(principal, action, resource) when { !context.approved };
`;

let folders: string[] = [];

afterEach(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  folders = [];
});

function tempPolicy(contents: string): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'decide-policy-'));
  folders.push(folder);
  const file = path.join(folder, 'policy.cedar');
  writeFileSync(file, contents);
  return file;
}

function request(capability: string, declaredRisk: string, extra: Partial<DecideInput> = {}): DecideInput {
  return { ...sim, capability, declaredRisk, ...extra };
}

function expectDecision(result: Decision, risk: Decision['risk']): void {
  expect(result.risk).toBe(risk);
  expect(result.reason.length).toBeGreaterThan(0);
  expect(result.reason.length).toBeLessThanOrEqual(500);
}

function loadDefault(): LoadedPolicy {
  return loadPolicy(defaultPolicyPath);
}

describe('default.cedar', () => {
  it('allows sim.echo and sim.wait without approval', () => {
    const policy = loadDefault();
    expectDecision(decide(policy, request('sim.echo', 'safe')), 'safe');
    expectDecision(decide(policy, request('sim.wait', 'safe')), 'safe');
  });

  it('asks before sim.send', () => {
    expectDecision(decide(loadDefault(), request('sim.send', 'safe')), 'ask');
  });

  it('blocks sim.unlisted, which has no rule', () => {
    expectDecision(decide(loadDefault(), request('sim.unlisted', 'safe')), 'blocked');
  });

  it('blocks a capability on a body that is not sim', () => {
    expectDecision(decide(loadDefault(), request('sim.echo', 'safe', { bodyKind: 'desktop' })), 'blocked');
  });
});

const NOTEPAD = {
  packageFamily: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe',
  publisher: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
  program: 'Notepad.exe',
  window: 'win-1',
  windowClass: 'Notepad',
  windowTitle: 'groceries.txt - Notepad',
  controlType: 'ControlType.Document',
  controlName: 'Text editor',
  controlClass: 'RichEditD2DPT',
} as const;

function desktopFacts(effect: string, extra: Record<string, string> = {}) {
  return { ...NOTEPAD, effect, ...extra };
}

describe('reviewed Notepad permit', () => {
  const desktop = {
    bodyId: 'desktop',
    bodyKind: 'desktop',
    declaredRisk: 'safe',
  } as const;

  it('keeps sim actions safe when desktop permits read fact fields', () => {
    expectDecision(decide(loadDefault(), request('sim.echo', 'safe')), 'safe');
  });

  it.each([
    ['desktop.create_note', { effect: 'create' }],
    ['desktop.open_note', { ...NOTEPAD, effect: 'open' }],
    ['desktop.type_note', desktopFacts('type')],
    ['desktop.save_note', desktopFacts('save')],
    ['desktop.check_note', desktopFacts('check')],
  ] as const)('allows %s for the approved tuple', (capability, facts) => {
    expectDecision(decide(loadDefault(), { ...desktop, capability, facts }), 'safe');
  });

  it.each([
    ['packageFamily', 'Other.Package_8wekyb3d8bbwe'],
    ['publisher', 'CN=Other'],
    ['program', 'Other.exe'],
    ['window', ''],
    ['windowClass', 'OtherWindow'],
    ['controlType', 'ControlType.Button'],
    ['controlName', 'File'],
    ['controlClass', 'OtherClass'],
  ] as const)('blocks type_note when %s is changed', (key, value) => {
    expectDecision(
      decide(loadDefault(), {
        ...desktop,
        capability: 'desktop.type_note',
        facts: desktopFacts('type', { [key]: value }),
      }),
      'blocked',
    );
  });

  it('allows a different non-empty window ID, which the body rechecks', () => {
    expectDecision(
      decide(loadDefault(), {
        ...desktop,
        capability: 'desktop.type_note',
        facts: desktopFacts('type', { window: 'win-other' }),
      }),
      'safe',
    );
  });

  it('blocks an unnamed control', () => {
    expectDecision(
      decide(loadDefault(), {
        ...desktop,
        capability: 'desktop.type_note',
        facts: desktopFacts('type', { controlName: '   ' }),
      }),
      'blocked',
    );
  });

  it('blocks desktop.unlisted, which has no rule', () => {
    expectDecision(
      decide(loadDefault(), {
        ...desktop,
        capability: 'desktop.unlisted',
        facts: desktopFacts('type'),
      }),
      'blocked',
    );
  });
});

describe('desktop facts', () => {
  const desktop = {
    bodyId: 'desktop',
    bodyKind: 'desktop',
    capability: 'desktop.create_note',
    declaredRisk: 'safe',
  } as const;

  it('allows a desktop action when the needed facts and a matching rule are present', () => {
    const policy = loadPolicy(
      tempPolicy(`
permit(principal, action == Action::"desktop.create_note", resource)
when { context.bodyKind == "desktop" && context.effect == "create" };
`),
    );
    expectDecision(
      decide(policy, {
        ...desktop,
        facts: { effect: 'create' },
      }),
      'safe',
    );
  });

  it('blocks a desktop action when a needed fact is missing', () => {
    expectDecision(decide(loadDefault(), desktop), 'blocked');
    expectDecision(
      decide(loadDefault(), {
        ...desktop,
        capability: 'desktop.open_note',
        facts: { effect: 'open' },
      }),
      'blocked',
    );
  });

  it('never lets a body label lower risk', () => {
    const policy = loadPolicy(
      tempPolicy(`
permit(principal, action == Action::"desktop.type_note", resource)
when { context.bodyKind == "desktop" && context.approved };
`),
    );
    expectDecision(
      decide(policy, {
        bodyId: 'desktop',
        bodyKind: 'desktop',
        capability: 'desktop.type_note',
        declaredRisk: 'safe',
        facts: {
          effect: 'type',
          packageFamily: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe',
          publisher: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
          program: 'Notepad.exe',
          window: 'win-1',
          windowClass: 'Notepad',
          windowTitle: 'groceries.txt - Notepad',
          controlType: 'ControlType.Document',
          controlName: 'Text editor',
          controlClass: 'RichEditD2DPT',
        },
      }),
      'ask',
    );
  });

  it('raises risk when a body label looks dangerous', () => {
    const policy = loadPolicy(
      tempPolicy(`
permit(principal, action == Action::"desktop.type_note", resource)
when { context.bodyKind == "desktop" };
`),
    );
    expectDecision(
      decide(policy, {
        bodyId: 'desktop',
        bodyKind: 'desktop',
        capability: 'desktop.type_note',
        declaredRisk: 'safe',
        facts: {
          effect: 'type',
          packageFamily: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe',
          publisher: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
          program: 'Notepad.exe',
          window: 'win-1',
          windowClass: 'Notepad',
          windowTitle: 'groceries.txt - Notepad',
          controlType: 'ControlType.Document',
          controlName: 'Delete',
          controlClass: 'RichEditD2DPT',
        },
      }),
      'ask',
    );
  });
});

describe('policy answer and declared risk', () => {
  const answers = ['safe', 'ask', 'blocked'] as const;

  it.each(answers.flatMap((answer) => DECLARED.map((declared) => [answer, declared] as const)))(
    'policy %s with declared %s',
    (answer, declared) => {
      expectDecision(decide(loadDefault(), request(POLICY_CAPABILITY[answer], declared)), STRICTER[answer][declared]);
    },
  );

  it("never lowers a body's ask to safe", () => {
    expectDecision(decide(loadDefault(), request('sim.echo', 'ask')), 'ask');
  });

  it('blocks when Cedar allows without approval and denies with it', () => {
    const policy = loadPolicy(tempPolicy(ALLOW_ONLY_WITHOUT_APPROVAL));
    expectDecision(decide(policy, request('sim.echo', 'safe')), 'blocked');
  });
});

describe('approved', () => {
  it('cannot be supplied by the caller', () => {
    const sneaky = { ...request('sim.send', 'safe'), approved: true };
    expectDecision(decide(loadDefault(), sneaky), 'ask');
  });
});

describe('errors mean blocked', () => {
  it('blocks when a forbid errors and Cedar still returns allow', () => {
    const policy = loadPolicy(tempPolicy(PERMIT_ALL_WITH_BROKEN_FORBID));
    const result = decide(policy, request('sim.echo', 'safe'));
    expectDecision(result, 'blocked');
    expect(result.reason.toLowerCase()).toMatch(/error|missing|attribute/);
  });

  it.each([
    ['missing', () => path.join(tmpdir(), 'decide-policy-missing', 'no-such.cedar')],
    ['empty', () => tempPolicy('')],
    ['broken', () => tempPolicy('permit(principal, action, resource')],
  ] as const)('loads a %s policy file without throwing and then blocks', (_name, file) => {
    let policy: LoadedPolicy | undefined;
    expect(() => {
      policy = loadPolicy(file());
    }).not.toThrow();
    expect(policy).toBeDefined();
    expectDecision(decide(policy!, request('sim.echo', 'safe')), 'blocked');
  });

  it.each([
    [
      'a failure answer',
      (() => ({ type: 'failure', errors: [{ message: 'cedar failed' }], warnings: [] })) satisfies Authorize,
    ],
    [
      'an unexpected decision',
      (() => ({
        type: 'success',
        response: { decision: 'maybe', diagnostics: { reason: [], errors: [] } },
        warnings: [],
      })) satisfies Authorize,
    ],
    [
      'a thrown error',
      (() => {
        throw new Error('cedar exploded');
      }) satisfies Authorize,
    ],
  ] as const)('blocks on %s', (_name, authorize) => {
    const policy = loadPolicy(tempPolicy('permit(principal, action, resource);'), { authorize });
    expectDecision(decide(policy, request('sim.echo', 'safe')), 'blocked');
  });
});

describe.skipIf(process.env['DECIDE_TIMING'] !== '1')('timing', () => {
  it('reports the median and slowest of 1000 decisions', () => {
    const policy = loadDefault();
    const input = request('sim.echo', 'safe');
    for (let i = 0; i < 50; i++) decide(policy, input);

    const samples: number[] = [];
    for (let i = 0; i < 1000; i++) {
      const start = performance.now();
      const result = decide(policy, input);
      samples.push(performance.now() - start);
      expect(result.risk).toBe('safe');
    }

    samples.sort((a, b) => a - b);
    const median = samples[500]!;
    const slowest = samples[999]!;
    console.log(`decide() 1000 times: median ${median.toFixed(3)} ms, slowest ${slowest.toFixed(3)} ms`);
  });
});
