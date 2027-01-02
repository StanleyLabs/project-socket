import { describe, expect, it } from 'vitest';
import { createRuns } from '../src/actions/runs.ts';
import {
  EFFECT_BY_CAPABILITY,
  OBSERVE_DATA_LIMIT,
  createFactStore,
  skillPutsFacts,
} from '../src/facts.ts';

const APP = {
  actionId: 'act-create',
  program: 'Notepad.exe',
  packageFamily: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe',
  publisher: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
};

describe('fact store', () => {
  it('keeps effect in the brain table, not from the body', () => {
    expect(EFFECT_BY_CAPABILITY['desktop.create_note']).toBe('create');
    expect(EFFECT_BY_CAPABILITY['desktop.open_note']).toBe('open');
    expect(EFFECT_BY_CAPABILITY['desktop.type_note']).toBe('type');
    expect(skillPutsFacts({ name: 'groceries', effect: 'create' })).toBe(true);
    expect(skillPutsFacts({ name: 'groceries' })).toBe(false);
  });

  it('accepts observe only for an action given to this body on this connection in an active run', () => {
    const runs = createRuns();
    const store = createFactStore({ runs, now: () => 1_000 });
    const runId = runs.start();
    store.rememberAction({
      actionId: 'act-create',
      bodyId: 'desktop',
      runId,
      connectionId: 7,
    });

    expect(
      store.accept({
        bodyId: 'desktop',
        connectionId: 7,
        sensor: 'app',
        data: APP,
      }),
    ).toBe(true);
    expect(store.factsFor('desktop', runId, 'desktop.open_note')).toMatchObject({
      program: 'Notepad.exe',
      packageFamily: APP.packageFamily,
      publisher: APP.publisher,
      effect: 'open',
    });

    expect(
      store.accept({
        bodyId: 'other',
        connectionId: 7,
        sensor: 'app',
        data: APP,
      }),
    ).toBe(false);
    expect(
      store.accept({
        bodyId: 'desktop',
        connectionId: 8,
        sensor: 'app',
        data: APP,
      }),
    ).toBe(false);
    expect(
      store.accept({
        bodyId: 'desktop',
        connectionId: 7,
        sensor: 'app',
        data: { ...APP, actionId: 'missing' },
      }),
    ).toBe(false);
    expect(
      store.accept({
        bodyId: 'desktop',
        connectionId: 7,
        sensor: 'app',
        data: { ...APP, bodyId: 'phone' },
      }),
    ).toBe(false);

    runs.end(runId);
    expect(
      store.accept({
        bodyId: 'desktop',
        connectionId: 7,
        sensor: 'app',
        data: APP,
      }),
    ).toBe(false);
  });

  it('keeps an action after its result so a later observe still binds, then forgets it when the run ends', () => {
    const runs = createRuns();
    const store = createFactStore({ runs, now: () => 1_000 });
    const runId = runs.start();
    store.rememberAction({
      actionId: 'act-create',
      bodyId: 'desktop',
      runId,
      connectionId: 7,
    });
    runs.closeAction('act-create');
    expect(
      store.accept({
        bodyId: 'desktop',
        connectionId: 7,
        sensor: 'app',
        data: APP,
      }),
    ).toBe(true);
    expect(store.factsFor('desktop', runId, 'desktop.open_note')).toMatchObject({
      program: 'Notepad.exe',
      effect: 'open',
    });
    store.forgetRun(runId);
    runs.end(runId);
    expect(store.actionRun('act-create')).toBeUndefined();
    expect(
      store.accept({
        bodyId: 'desktop',
        connectionId: 7,
        sensor: 'app',
        data: APP,
      }),
    ).toBe(false);
  });

  it('clears facts on a new observe, reconnect or stop', () => {
    const runs = createRuns();
    const store = createFactStore({ runs, now: () => 1_000 });
    const runId = runs.start();
    store.rememberAction({ actionId: 'act-create', bodyId: 'desktop', runId, connectionId: 1 });
    store.accept({ bodyId: 'desktop', connectionId: 1, sensor: 'app', data: APP });
    store.accept({
      bodyId: 'desktop',
      connectionId: 1,
      sensor: 'app',
      data: { ...APP, program: 'Other.exe' },
    });
    expect(store.factsFor('desktop', runId, 'desktop.open_note')?.program).toBe('Other.exe');

    store.clearBody('desktop');
    expect(store.factsFor('desktop', runId, 'desktop.open_note')).toBeUndefined();

    store.rememberAction({ actionId: 'act-create', bodyId: 'desktop', runId, connectionId: 2 });
    store.accept({ bodyId: 'desktop', connectionId: 2, sensor: 'app', data: APP });
    store.clearAll();
    expect(store.factsFor('desktop', runId, 'desktop.open_note')).toBeUndefined();
  });

  it('drops observe that is too large or too frequent', () => {
    const runs = createRuns();
    let now = 1_000;
    const store = createFactStore({ runs, now: () => now });
    const runId = runs.start();
    store.rememberAction({ actionId: 'act-create', bodyId: 'desktop', runId, connectionId: 1 });
    expect(
      store.accept({
        bodyId: 'desktop',
        connectionId: 1,
        sensor: 'app',
        data: { ...APP, program: 'x'.repeat(OBSERVE_DATA_LIMIT) },
      }),
    ).toBe(false);

    for (let index = 0; index < 10; index += 1) {
      expect(store.accept({ bodyId: 'desktop', connectionId: 1, sensor: 'app', data: APP })).toBe(true);
    }
    expect(store.accept({ bodyId: 'desktop', connectionId: 1, sensor: 'app', data: APP })).toBe(false);
    now += 1_000;
    expect(store.accept({ bodyId: 'desktop', connectionId: 1, sensor: 'app', data: APP })).toBe(true);
  });
});
