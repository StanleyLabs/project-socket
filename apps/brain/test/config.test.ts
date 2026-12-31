import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.ts';

const dir = path.resolve('some-data');

describe('readConfig', () => {
  it('reads DATA_DIR and PORT', () => {
    expect(readConfig({ DATA_DIR: dir, PORT: '8123', HOME: 'ignored' })).toEqual({ dataDir: dir, port: 8123 });
  });

  it.each([undefined, '', '   '])('refuses a missing DATA_DIR (%j)', (value) => {
    expect(() => readConfig({ DATA_DIR: value, PORT: '8123' })).toThrow(/DATA_DIR/);
  });

  it.each(['data', './data', '../data', '~/data'])('refuses the relative DATA_DIR %j', (value) => {
    expect(() => readConfig({ DATA_DIR: value, PORT: '8123' })).toThrow(/DATA_DIR.*absolute/);
  });

  it.each(['\\\\server\\share', '\\\\server\\share\\data', '//server/share/data', '\\\\?\\UNC\\server\\share'])(
    'refuses the network DATA_DIR %j',
    (value) => {
      expect(() => readConfig({ DATA_DIR: value, PORT: '8123' })).toThrow(/DATA_DIR.*network/);
    },
  );

  it.each(['0', '1', '8123', '65535'])('accepts PORT %s', (value) => {
    expect(readConfig({ DATA_DIR: dir, PORT: value }).port).toBe(Number(value));
  });

  it.each([undefined, ''])('refuses a missing PORT (%j)', (value) => {
    expect(() => readConfig({ DATA_DIR: dir, PORT: value })).toThrow(/PORT/);
  });

  it.each(['-1', '65536', '99999999999999999999', '80.5', '1e3', '0x50', ' 80', '80 ', '+80', 'http', 'Infinity'])(
    'refuses PORT %j',
    (value) => {
      expect(() => readConfig({ DATA_DIR: dir, PORT: value })).toThrow(/PORT.*0.*65535/);
    },
  );
});
