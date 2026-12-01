// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Bomb checks and warnings of openImage() and openImageAsync() against Pillow 13.0.0, and two built-in
 * classes against Python 3.12.16, with the rules of tests/fixtures/imageformats/rules_open_review.json.
 * Level E: results, the order of the calls, errors, and the text, number and order of the warnings. Committed
 * after the review of 1dfd8c82 and before its changes. Not verified: how often Python's default filters show
 * a repeated warning (`default_filter` in the reference is only information).
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as errors from '../../src/engine/errors.ts';
import { decompressionBombCheck, withBombWarningAsError } from '../../src/lib/pillow_core.ts';
import { initImageFile, type ImagePlugin } from '../../src/lib/pillow_file.ts';
import { Image } from '../../src/lib/pillow_image.ts';
import { openImage, openImageAsync, registerImagePlugin } from '../../src/lib/pillow_open.ts';

const reference = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/imageformats_open/review.json', import.meta.url), 'utf8'),
);
const limit: number = reference.limit;
const DATA = new TextEncoder().encode('LUMINA-OPEN-TEST' + '\0'.repeat(16));
const isTestFile = (prefix: Uint8Array) => new TextDecoder().decode(prefix) === 'LUMINA-OPEN-TEST';

let events: string[] = [];
let warned: unknown[][] = [];
beforeEach(() => {
  events = [];
  warned = [];
  vi.spyOn(console, 'warn').mockImplementation((...args) => void warned.push(args));
});
afterEach(() => vi.restoreAllMocks());

function plugin(format: string, inner: number | null, outer: number): ImagePlugin {
  return {
    format,
    accept: (prefix) => {
      if (!isTestFile(prefix)) return false;
      events.push(`${format}.accept`);
      return true;
    },
    open: () => {
      events.push(`${format}.open`);
      return initImageFile(() => {
        if (inner !== null) decompressionBombCheck(inner, 1);
        const image = new Image('L', outer, 1);
        image.format = format;
        return image;
      });
    },
  };
}

function describeError(error: unknown): unknown {
  if (!(error instanceof errors.BuiltinError)) throw error;
  return { error: [errors.serializeError(error).registered, error.message] };
}

/** True if the setting is still on: the check then throws. */
function warningIsError(): boolean {
  try {
    decompressionBombCheck(limit + 1, 1);
    return false;
  } catch {
    return true;
  }
}

describe('bomb checks inside and after open()', () => {
  for (const c of reference.cases) {
    const name = JSON.stringify([c.inner, c.outer, c.bomb]);
    const expectCase = (result: unknown) => {
      expect(result).toEqual(c.result);
      expect(events).toEqual(c.events);
      expect(warned).toEqual(c.warnings.map(([category, text]: string[]) => [`${category}: ${text}`]));
      expect(warningIsError()).toBe(false);
    };
    const register = () => {
      registerImagePlugin(plugin('A', c.inner, c.outer));
      registerImagePlugin(plugin('B', null, 5));
    };
    const opened = (image: Image) => ({ format: image.format, size: image.size });

    it(`openImage ${name}`, () => {
      register();
      const run = () => opened(openImage(DATA));
      let result: unknown;
      try {
        result = c.bomb === 'error' ? withBombWarningAsError(run) : run();
      } catch (error) {
        result = describeError(error);
      }
      expectCase(result);
    });

    it(`openImageAsync ${name}`, async () => {
      register();
      let result: unknown;
      try {
        result = opened(await openImageAsync(DATA, { bombWarningIsError: c.bomb === 'error' }));
      } catch (error) {
        result = describeError(error);
      }
      expectCase(result);
    });
  }
});

describe('the setting of openImageAsync()', () => {
  it('only covers open() and the size check, also for calls at the same time', async () => {
    const releases: (() => void)[] = [];
    const seen: string[] = [];
    registerImagePlugin({
      ...plugin('A', limit + 1, 2),
      accept: (prefix) => {
        if (!isTestFile(prefix)) return false;
        seen.push(`accept ${warningIsError()}`);
        return true;
      },
      ready: () => false,
      prepare: async () => {
        seen.push(`prepare ${warningIsError()}`);
        await new Promise<void>((resolve) => void releases.push(resolve));
        seen.push(`prepared ${warningIsError()}`);
      },
    });
    const strict = openImageAsync(DATA, { bombWarningIsError: true }).catch((error: unknown) => error);
    const normal = openImageAsync(DATA);
    expect(warningIsError()).toBe(false);
    releases[1]();
    expect((await normal).format).toBe('A');
    expect(warningIsError()).toBe(false);
    releases[0]();
    expect(await strict).toBeInstanceOf(errors.DecompressionBombWarning);
    expect(warningIsError()).toBe(false);
    expect(seen.sort()).toEqual([
      'accept false', 'accept false', 'prepare false', 'prepare false', 'prepared false', 'prepared false',
    ]);
  });

  it('is restored after an error of open()', async () => {
    registerImagePlugin({ ...plugin('A', null, 2), open: () => { throw new errors.ValueError('x'); } });
    await expect(openImageAsync(DATA, { bombWarningIsError: true })).rejects.toBeInstanceOf(errors.ValueError);
    expect(warningIsError()).toBe(false);
  });
});

describe('Python classes', () => {
  // The port has no classes for BaseException, Exception, Warning and object; BuiltinError stands for them.
  const without = ['BaseException', 'Exception', 'Warning', 'RuntimeWarning', 'object'];
  for (const c of reference.classes) {
    const name: string = c.mro[0];
    it(name, () => {
      const PythonClass = (errors as unknown as Record<string, new (message?: string) => Error>)[name];
      expect(PythonClass).toBeTypeOf('function');
      expect(new PythonClass()).toBeInstanceOf(errors.BuiltinError);
      expect([new PythonClass().message, new PythonClass('a text').message]).toEqual(c.str);
      const data = errors.serializeError(new PythonClass('a text'));
      expect(data.registered).toBe(name);
      expect(errors.deserializeError(data)).toBeInstanceOf(PythonClass);
      expect(c.mro.filter((base: string) => !without.includes(base))).toEqual([name]);
    });
  }
});
