// SPDX-License-Identifier: AGPL-3.0-only
/**
 * openImage() and openImageAsync() against Image.open() and ImageFile.__init__() of Pillow 13.0.0, with the
 * rules of tests/fixtures/imageformats/rules_open.json. Level E: the plugin that opens the file, the order of
 * the calls, and the type, message and cause of errors. Committed before the interface was implemented.
 *
 * Not compared: plugins whose accept() returns a text, which is not part of the interface (counted below), and
 * warnings that are not errors, because the port does not record them. Both are not verified.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import * as errors from '../../src/engine/errors.ts';
import { initImageFile, type ImagePlugin } from '../../src/lib/pillow_file.ts';
import { Image } from '../../src/lib/pillow_image.ts';
import { openImage, openImageAsync, registerImagePlugin } from '../../src/lib/pillow_open.ts';
import { withBombWarningAsError } from '../../src/lib/pillow_core.ts';
import { readFileSync } from 'node:fs';

const reference = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/imageformats_open/open.json', import.meta.url), 'utf8'),
);
const DATA = new TextEncoder().encode('LUMINA-OPEN-TEST' + '\0'.repeat(16));
const isTestFile = (prefix: Uint8Array) => new TextDecoder().decode(prefix) === 'LUMINA-OPEN-TEST';

const classes: Record<string, new (message: string) => Error> = {
  SyntaxError: errors.PySyntaxError, IndexError: errors.IndexError, TypeError: errors.PyTypeError,
  'struct.error': errors.StructError, KeyError: errors.KeyError, EOFError: errors.EOFError,
  ValueError: errors.ValueError, OSError: errors.OSError, RuntimeError: errors.RuntimeError,
  OverflowError: errors.OverflowError, MemoryError: errors.MemoryError,
};

let events: string[] = [];
beforeEach(() => {
  events = [];
  // Other tests in this file leave their plugins behind.
  for (const format of ['A', 'B']) registerImagePlugin({ format, accept: () => false, open: () => new Image('L', 1, 1) });
});

function fakeImage(format: string, mode: string, [width, height]: [number, number]): Image {
  const image = new Image('L', width, height);
  image.mode = mode as Image['mode'];
  image.format = format;
  return image;
}

function plugin(
  format: string, c: { stage: string | null; error: string | null; mode: string; size: [number, number]; accept: boolean },
): ImagePlugin {
  const fail = (at: string) => {
    if (c.stage === at) throw new classes[c.error!](`${format} ${at}`);
  };
  return {
    format,
    accept: (prefix) => {
      if (!isTestFile(prefix)) return false;
      events.push(`${format}.accept`);
      fail('accept');
      return c.accept;
    },
    open: () => {
      events.push(`${format}.open`);
      fail('factory');
      return initImageFile(() => {
        fail('_open');
        return fakeImage(format, c.mode, c.size);
      });
    },
  };
}

const good = (format: string, accept = true) =>
  plugin(format, { stage: null, error: null, mode: 'L', size: [5, 7], accept });

function describeError(error: unknown): unknown {
  if (!(error instanceof errors.BuiltinError)) throw error;
  const { registered, message, cause } = errors.serializeError(error);
  return { error: [registered, message], ...(cause && { cause: [cause.registered, cause.message] }) };
}

const opened = (image: Image) => ({ format: image.format, mode: image.mode, size: image.size });

describe('Image.open()', () => {
  const cases = reference.cases.filter((c: any) => typeof c.accept === 'boolean');

  it('compares all cases except the two with a text from accept()', () => {
    expect(reference.cases.length - cases.length).toBe(2);
  });

  for (const c of cases) {
    const name = JSON.stringify([c.stage, c.error, c.mode, c.size, c.accept, c.b_accepts, c.bomb]);
    const register = () => {
      registerImagePlugin(plugin('A', c));
      registerImagePlugin(good('B', c.b_accepts));
    };

    it(`openImage ${name}`, () => {
      register();
      const run = () => opened(openImage(DATA));
      let result: unknown;
      try {
        result = c.bomb === 'error' ? withBombWarningAsError(run) : run();
      } catch (error) {
        result = describeError(error);
      }
      expect(result).toEqual(c.result);
      expect(events).toEqual(c.events);
    });

    it(`openImageAsync ${name}`, async () => {
      register();
      let result: unknown;
      try {
        result = opened(await openImageAsync(DATA, { bombWarningIsError: c.bomb === 'error' }));
      } catch (error) {
        result = describeError(error);
      }
      expect(result).toEqual(c.result);
      expect(events).toEqual(c.events);
    });
  }
});

describe('ImageFile.__init__()', () => {
  for (const c of reference.init) {
    it(c.error, () => {
      let result: unknown;
      try {
        good('A'); // the same code as above, without Image.open()
        plugin('A', { stage: c.stage, error: c.error, mode: 'L', size: [2, 3], accept: true }).open(DATA);
      } catch (error) {
        result = describeError(error);
      }
      expect(result).toEqual(c.result);
    });
  }

  it('lets JavaScript errors through', () => {
    const bug = new TypeError('a bug');
    expect(() => initImageFile(() => { throw bug; })).toThrow(bug);
  });
});

/** A plugin that needs a module: `load` is what prepare() waits for. */
function withModule(format: string, load: () => Promise<void>): ImagePlugin & { loaded: boolean } {
  const base = good(format);
  const result: ImagePlugin & { loaded: boolean } = {
    ...base,
    loaded: false,
    ready: () => result.loaded,
    prepare: async () => {
      events.push(`${format}.prepare`);
      await load();
      result.loaded = true;
    },
  };
  return result;
}

describe('plugins that need a module', () => {
  it('prepares a plugin after accept() and before open()', async () => {
    registerImagePlugin(withModule('A', async () => {}));
    registerImagePlugin(withModule('B', async () => {}));
    expect((await openImageAsync(DATA)).format).toBe('A');
    expect(events).toEqual(['A.accept', 'A.prepare', 'A.open']);
  });

  it('does not prepare a plugin that does not accept the file', async () => {
    registerImagePlugin({ ...withModule('A', async () => {}), accept: () => false });
    registerImagePlugin(good('B'));
    expect((await openImageAsync(DATA)).format).toBe('B');
    expect(events).toEqual(['B.accept', 'B.open']);
  });

  it('always tries and prepares a plugin without accept()', async () => {
    registerImagePlugin({ ...withModule('A', async () => {}), accept: null });
    registerImagePlugin(good('B'));
    expect((await openImageAsync(DATA)).format).toBe('A');
    expect(events).toEqual(['A.prepare', 'A.open']);
  });

  it('does not prepare a plugin whose module is ready', async () => {
    const a = withModule('A', async () => {});
    registerImagePlugin(a);
    await openImageAsync(DATA);
    events = [];
    await openImageAsync(DATA);
    expect(events).toEqual(['A.accept', 'A.open']);
    expect(openImage(DATA).format).toBe('A');
  });

  it('openImage() throws an internal error and tries no other plugin when a module is missing', () => {
    registerImagePlugin(withModule('A', async () => {}));
    registerImagePlugin(good('B'));
    let error: unknown;
    try {
      openImage(DATA);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(errors.BuiltinError);
    expect((error as Error).message).toContain('A');
    expect((error as Error).message).toContain('openImageAsync');
    expect(events).toEqual(['A.accept']);
  });

  it('openImage() still throws UnidentifiedImageError when no plugin accepts the file', () => {
    registerImagePlugin({ ...withModule('A', async () => {}), accept: () => false });
    expect(() => openImage(DATA)).toThrow(errors.UnidentifiedImageError);
  });

  for (const failure of [new TypeError('Failed to fetch'), new errors.PySyntaxError('not a file error'), new errors.StructError('x')]) {
    it(`gives the loading error unchanged and can try again: ${failure.message}`, async () => {
      let attempts = 0;
      registerImagePlugin(withModule('A', async () => {
        if (++attempts === 1) throw failure;
      }));
      registerImagePlugin(good('B'));
      await expect(openImageAsync(DATA)).rejects.toBe(failure);
      expect(events).toEqual(['A.accept', 'A.prepare']);
      expect((await openImageAsync(DATA)).format).toBe('A');
    });
  }

  it('keeps calls at the same time apart', async () => {
    const limit: number = reference.limit;
    let release = () => {};
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const a = { ...withModule('A', () => wait) };
    registerImagePlugin({
      ...a, ready: () => false,
      open: () => initImageFile(() => fakeImage('A', 'L', [limit + 1, 1])),
    });
    const strict = openImageAsync(DATA, { bombWarningIsError: true });
    const normal = openImageAsync(DATA);
    release();
    await expect(strict).rejects.toBeInstanceOf(errors.DecompressionBombWarning);
    expect((await normal).format).toBe('A');
    // The setting of the first call is not left behind.
    await expect(openImageAsync(DATA)).resolves.toBeInstanceOf(Image);
  });
});
