import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const fake = new EventEmitter();
vi.mock('chokidar', () => ({ default: { watch: () => fake } }));

const { watchFolder } = await import('../../src/watch/watcher.js');
const { openDb } = await import('../../src/db/open.js');

describe('watcher errors', () => {
  it('are logged, not thrown, so the daemon and dashboard stay up', () => {
    // These two crashed the agent thousands of times: a Drive export still
    // downloading, and a file in Downloads the process may not watch.
    void watchFolder(openDb(':memory:'), '/nowhere', () => {});
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const deadlock = Object.assign(new Error('Unknown system error -11, scandir'), { errno: -11 });
    const eperm = Object.assign(new Error('EPERM: operation not permitted, watch'), { code: 'EPERM' });
    expect(() => fake.emit('error', deadlock)).not.toThrow();
    expect(() => fake.emit('error', eperm)).not.toThrow();
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });
});
