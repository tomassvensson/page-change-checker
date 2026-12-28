import { expect, it, vi } from 'vitest';

import { runTargetBatch } from '../../src/monitor/coordinator.js';

it('shares a login cooldown without spending retries of untouched siblings', async () => {
  const targets = ['a', 'b', 'c', 'd'].map((id) => ({ id, url: 'https://example.com/' + id }));
  const seen: string[] = [];
  await runTargetBatch(targets, {
    open: () => Promise.resolve({ close: () => Promise.resolve() }),
    inspect: (_, target, _signal, attempt) => {
      seen.push(target.id + attempt);
      return Promise.resolve(target.id === 'a' && attempt === 1);
    },
    retryDelay: (_, retry) => (retry ? 1 : undefined),
    failure: () => false,
    persist: vi.fn()
  });
  expect(seen).toEqual(['a1', 'a2', 'b1', 'c1', 'd1']);
});

it('skips a paused origin before opening a browser and rechecks after each inspection', async () => {
  const targets = ['a', 'b', 'c'].map((id) => ({
    id,
    url: 'https://' + (id === 'a' ? 'a' : 'b') + '.example.com/' + id
  }));
  const open = vi.fn(() => Promise.resolve({ close: () => Promise.resolve() }));
  let paused = false;
  const result = await runTargetBatch(targets, {
    open,
    deferred: (target) => target.id === 'a' || paused,
    inspect: (_, target) => {
      paused = true;
      return Promise.resolve(target.id);
    },
    failure: () => 'failed',
    persist: vi.fn()
  });
  expect(open).toHaveBeenCalledOnce();
  expect(result).toEqual(['b']);
});

it('retries one startup timeout and shares the recovered session across targets', async () => {
  const targets = [
    { id: 'a', url: 'https://example.com/a' },
    { id: 'b', url: 'https://example.com/b' }
  ];
  const timeout = Object.assign(new Error('startup'), { name: 'TimeoutError' });
  const close = vi.fn().mockResolvedValue(undefined);
  const open = vi.fn().mockRejectedValueOnce(timeout).mockResolvedValueOnce({ close });
  const persist = vi.fn();
  const recovered = vi.fn();
  const result = await runTargetBatch(targets, {
    open,
    inspect: (_context, target) => Promise.resolve(target.id),
    persist,
    failure: () => 'failed',
    now: () => 0,
    deadline: 120000,
    launch: { timeoutMs: 60000, retryable: (error) => error === timeout, recovered }
  });
  expect(result).toEqual(['a', 'b']);
  expect(open).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenNthCalledWith(2, 'https://example.com', targets, 60000);
  expect(recovered).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(persist).toHaveBeenCalledTimes(2);
});

it('does not consume finalization time on a startup retry', async () => {
  let now = 0;
  const target = { id: 'a', url: 'https://example.com/a' };
  const open = vi.fn(() => {
    now = 60000;
    return Promise.reject(new Error('startup timeout'));
  });
  const failure = vi.fn(() => 'failed');
  await expect(
    runTargetBatch([target], {
      open,
      failure,
      inspect: () => Promise.resolve('unexpected'),
      persist: vi.fn(),
      now: () => now,
      deadline: 65000,
      launch: { timeoutMs: 60000, retryable: () => true }
    })
  ).resolves.toEqual(['failed']);
  expect(open).toHaveBeenCalledOnce();
  expect(failure).toHaveBeenCalledWith(target, expect.any(Error), 'launch');
});

it('does not reopen an origin while cleanup is pending after cancellation', async () => {
  const open = vi.fn(() => Promise.resolve({ close: () => new Promise<void>(() => undefined) }));
  const aborted = vi.fn();
  const results = await runTargetBatch(
    ['a', 'b'].map((id) => ({ id, url: 'https://example.test/' + id })),
    {
      open,
      inspect: (_, target, signal) =>
        new Promise<string>(() =>
          signal.addEventListener('abort', () => {
            aborted(target.id);
          })
        ),
      targetBudgetMs: 5,
      closeBudgetMs: 5,
      persist: vi.fn(),
      failure: () => 'timed out'
    }
  );
  expect(results).toEqual(['timed out']);
  expect(aborted).toHaveBeenCalledWith('a');
  expect(open).toHaveBeenCalledOnce();
});

it('keeps the saved result when browser cleanup stalls', async () => {
  const persist = vi.fn();
  const cleanupFailure = vi.fn();
  const result = await runTargetBatch([{ id: 'checked', url: 'https://example.com' }], {
    open: () => Promise.resolve({ close: () => new Promise<void>(() => undefined) }),
    inspect: () => Promise.resolve('saved'),
    persist,
    failure: () => 'failed',
    closeBudgetMs: 5,
    cleanupFailure
  });
  expect(result).toEqual(['saved']);
  expect(persist).toHaveBeenCalledOnce();
  expect(cleanupFailure).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'Browser cleanup exceeded its time budget' })
  );
});

it('records a stalled check, closes its profile and still checks the next site', async () => {
  const targets = [
    { id: 'stalled', url: 'https://example.com/a' },
    { id: 'same-site', url: 'https://example.com/b' },
    { id: 'healthy', url: 'https://example.org/a' }
  ];
  const close = vi.fn(() => Promise.resolve());
  const inspect = vi.fn((_context, target: (typeof targets)[number]) =>
    target.id === 'stalled' ? new Promise<string>(() => undefined) : Promise.resolve(target.id)
  );
  const persist = vi.fn();
  const result = await runTargetBatch(targets, {
    open: () => Promise.resolve({ close }),
    inspect,
    failure: (_target, error) => String(error),
    persist,
    targetBudgetMs: 5,
    closeBudgetMs: 100
  });
  expect(result).toEqual(['Error: Target check exceeded its time budget', 'healthy', 'same-site']);
  expect(inspect.mock.calls.map(([, target]) => target.id)).toEqual([
    'stalled',
    'healthy',
    'same-site'
  ]);
  expect(close).toHaveBeenCalledTimes(3);
  expect(persist).toHaveBeenCalledTimes(3);
});

it('releases the profile and checks other sites before an authentication retry', async () => {
  const order: string[] = [];
  const targets = ['a', 'b'].map((id) => ({ id, url: 'https://' + id + '.example.test' }));
  const results = await runTargetBatch(targets, {
    open: () => Promise.resolve({ close: () => Promise.resolve() }),
    inspect: (_, t, _signal, attempt) => {
      order.push(t.id);
      return Promise.resolve(t.id === 'a' && attempt === 1 ? 'login' : t.id);
    },
    retryDelay: (_, r) => (r === 'login' ? 5 : undefined),
    persist: vi.fn(),
    failure: () => 'failed'
  });
  expect(order).toEqual(['a', 'b', 'a']);
  expect(results).toEqual(['b', 'a']);
});

it('reserves finalization time without turning unchecked targets into errors', async () => {
  const open = vi.fn(() => Promise.resolve({ close: () => Promise.resolve() }));
  const result = await runTargetBatch([{ id: 'a', url: 'https://example.com' }], {
    open,
    inspect: () => Promise.resolve('checked'),
    failure: () => 'failed',
    persist: vi.fn(),
    now: () => 10,
    deadline: 10,
    yieldAtDeadline: true
  });
  expect(result).toEqual([]);
  expect(open).not.toHaveBeenCalled();
});

it('shares site sessions and persists each check before proceeding, including failures', async () => {
  const close = vi.fn().mockResolvedValue(undefined),
    open = vi.fn().mockResolvedValue({ close }),
    persist = vi.fn();
  const targets = [
    { id: 'a', url: 'https://example.com/a' },
    { id: 'b', url: 'https://example.com/b' },
    { id: 'c', url: 'https://other.example' }
  ];
  const result = await runTargetBatch(targets, {
    open,
    inspect: (_c, t) =>
      t.id === 'b' ? Promise.reject(new Error('Inspection failed')) : Promise.resolve(t.id),
    failure: () => 'failed',
    persist
  });
  expect(result).toEqual(['a', 'failed', 'c']);
  expect(open).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledTimes(2);
  expect(persist).toHaveBeenCalledTimes(3);
});
it('records browser launch failures and closes the context when interruption follows a durable check', async () => {
  const target = { id: 'a', url: 'https://example.com/a' },
    persist = vi.fn(),
    close = vi.fn().mockResolvedValue(undefined);
  expect(
    await runTargetBatch([target], {
      open: () => Promise.reject(new Error('Launch')),
      inspect: () => Promise.resolve('unused'),
      failure: () => 'launch failed',
      persist
    })
  ).toEqual(['launch failed']);
  let now = 0;
  await expect(
    runTargetBatch([target, { ...target, id: 'b' }], {
      open: () => Promise.resolve({ close }),
      inspect: () => {
        now = 100;
        return Promise.resolve('committed');
      },
      failure: () => 'failed',
      persist,
      now: () => now,
      deadline: 50
    })
  ).rejects.toThrow('deadline');
  expect(persist.mock.calls.at(-1)?.[1]).toBe('committed');
  expect(close).toHaveBeenCalledTimes(1);
});
