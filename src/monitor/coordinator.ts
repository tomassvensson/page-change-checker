/** Deployed batch orchestration: shared origin sessions, immediate durable
 * persistence at each check boundary, bounded runs, guaranteed context close. */
export async function runTargetBatch<
  T extends { id: string; url: string },
  R,
  C extends { close: () => Promise<void> }
>(targets: T[], runtime: BatchRuntime<T, R, C>) {
  const grouped = new Map<string, T[]>();
  for (const target of targets) {
    const origin = new URL(target.url).origin;
    const items = grouped.get(origin) ?? [];
    items.push(target);
    grouped.set(origin, items);
  }
  const results: R[] = [];
  const queue = [...grouped].map(([origin, items]) => ({ origin, items, readyAt: 0, attempt: 1 }));
  while (queue.length) {
    queue.sort((a, b) => a.readyAt - b.readyAt);
    const { origin, items: pending, readyAt, attempt: firstAttempt } = queue.shift()!;
    const wait = readyAt - (runtime.now ?? Date.now)();
    if (wait > 0 && wait < remaining(runtime))
      await new Promise((resolve) => setTimeout(resolve, wait));
    else if (wait > 0) break;
    if (runtime.yieldAtDeadline && remaining(runtime) <= 0) break;
    const items = pending.filter((target) => !runtime.deferred?.(target));
    if (!items.length) continue;
    const context = await openBatchContext(origin, items, runtime, results);
    if (!context) continue;
    const retry = await inspectGroup(items, pending[0], firstAttempt, context, runtime, results);
    if (retry) queue.push({ origin, ...retry });
  }
  return results;
}

type Closable = { close: () => Promise<void> };
async function inspectOne<T, R, C>(
  context: C,
  target: T,
  attempt: number,
  runtime: BatchRuntime<T, R, C>
) {
  const controller = new AbortController();
  try {
    const inspection = runtime.inspect(context, target, controller.signal, attempt);
    const result = runtime.targetBudgetMs
      ? await bounded(
          inspection,
          Math.min(runtime.targetBudgetMs, remaining(runtime)),
          'Target check'
        )
      : await inspection;
    return { result, timedOut: false };
  } catch (error) {
    const timedOut = error instanceof BudgetExceeded;
    if (timedOut) controller.abort();
    return { result: runtime.failure(target, error, 'inspection'), timedOut };
  }
}

async function closeGroup<T, R, C extends Closable>(context: C, runtime: BatchRuntime<T, R, C>) {
  if (!runtime.closeBudgetMs) {
    await context.close();
    return true;
  }
  try {
    await bounded(context.close(), runtime.closeBudgetMs, 'Browser cleanup');
    return true;
  } catch (error) {
    runtime.cleanupFailure?.(error);
    return false;
  }
}

function mayContinue(runtime: {
  deadline?: number;
  now?: () => number;
  yieldAtDeadline?: boolean;
}) {
  if (remaining(runtime) > 0) return true;
  if (runtime.yieldAtDeadline) return false;
  throw new Error('Run deadline reached; completed checks/events remain durable');
}

async function inspectGroup<T, R, C extends Closable>(
  items: T[],
  head: T,
  firstAttempt: number,
  context: C,
  runtime: BatchRuntime<T, R, C>,
  results: R[]
) {
  let retry: { items: T[]; attempt: number; readyAt: number } | undefined;
  let closed: boolean;
  try {
    for (const [index, target] of items.entries()) {
      if (!mayContinue(runtime)) break;
      if (runtime.deferred?.(target)) continue;
      const attempt = target === head ? firstAttempt : 1;
      const { result, timedOut } = await inspectOne(context, target, attempt, runtime);
      const delay = runtime.retryDelay?.(target, result, attempt);
      if (delay && remaining(runtime) > delay + (runtime.targetBudgetMs ?? 0)) {
        retry = {
          items: items.slice(index),
          attempt: attempt + 1,
          readyAt: (runtime.now ?? Date.now)() + delay
        };
        break;
      }
      await runtime.persist(target, result);
      results.push(result);
      if (timedOut) {
        retry = { items: items.slice(index + 1), readyAt: 0, attempt: 1 };
        break;
      }
    }
  } finally {
    closed = await closeGroup(context, runtime);
  }
  // Never reuse a profile whose previous context may still own it.
  return closed && retry?.items.length ? retry : undefined;
}

type BatchRuntime<T, R, C> = {
  deferred?: (target: T) => boolean;
  open: (origin: string, targets: T[], timeoutMs?: number) => Promise<C>;
  inspect: (context: C, target: T, signal: AbortSignal, attempt: number) => Promise<R>;
  retryDelay?: (target: T, result: R, attempt: number) => number | undefined;
  failure: (target: T, error: unknown, stage: 'launch' | 'inspection') => R;
  persist: (target: T, result: R) => Promise<void> | void;
  deadline?: number;
  now?: () => number;
  targetBudgetMs?: number;
  closeBudgetMs?: number;
  yieldAtDeadline?: boolean;
  cleanupFailure?: (error: unknown) => void;
  launch?: {
    timeoutMs: number;
    retryable: (error: unknown) => boolean;
    recovered?: () => void;
    minimumRetryMs?: number;
  };
};
function remaining(runtime: { deadline?: number; now?: () => number }) {
  return runtime.deadline === undefined ? Infinity : runtime.deadline - (runtime.now ?? Date.now)();
}

class BudgetExceeded extends Error {}

async function bounded<T>(work: Promise<T>, delay: number, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new BudgetExceeded(phase + ' exceeded its time budget')),
          Math.max(1, delay)
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function openBatchContext<T, R, C>(
  origin: string,
  items: T[],
  runtime: BatchRuntime<T, R, C>,
  results: R[]
) {
  try {
    return await launchContext(origin, items, runtime);
  } catch (error) {
    for (const target of items) {
      const result = runtime.failure(target, error, 'launch');
      await runtime.persist(target, result);
      results.push(result);
    }
    return null;
  }
}

async function launchContext<T, R, C>(
  origin: string,
  items: T[],
  runtime: BatchRuntime<T, R, C>
): Promise<C> {
  const { launch } = runtime;
  if (!launch) return runtime.open(origin, items);
  const allowance = () => Math.min(launch.timeoutMs, remaining(runtime));
  try {
    return await runtime.open(origin, items, Math.max(1, allowance()));
  } catch (error) {
    if (!launch.retryable(error) || allowance() < (launch.minimumRetryMs ?? 15000)) throw error;
    // The launcher owns the timeout and must finish cleaning up before it
    // rejects. Never race a pending launch against a second use of its profile.
    const context = await runtime.open(origin, items, allowance());
    launch.recovered?.();
    return context;
  }
}
