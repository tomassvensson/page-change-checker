import type { BrowserContext, Page } from 'playwright';

interface LoginOptions {
  forbiddenSelectors?: string[];
  url: string;
  usernameSelector: string;
  passwordSelector: string;
  submitSelector: string;
  timeoutMs: number;
  maxAttempts: number;
  retryDelayMs: number;
  credentials: () => { user: string; password: string };
  failure: (url: string, text: string) => string | null;
}
const sessions = new WeakMap<BrowserContext, { failure: string | null }>();
function assertLoginOrigin(page: Page, expected: string) {
  if (new URL(page.url()).origin !== expected)
    throw new Error('Login origin changed; credentials not entered');
}
async function waitAuthenticated(page: Page, options: LoginOptions, expected: string) {
  const end = Date.now() + options.timeoutMs;
  while (Date.now() < end) {
    assertLoginOrigin(page, expected);
    const text = await page.locator('body').innerText({ timeout: options.timeoutMs });
    if (!options.failure(page.url(), text)) return true;
    await page.waitForTimeout(Math.min(500, Math.max(1, end - Date.now())));
  }
  return false;
}
/** Bind each operation to a particular document, not a locator that can
 * transparently resolve again after a navigation. Check the effective form
 * target and the actual field, including aliases for forbidden selectors. */
async function loginControl(page: Page, options: LoginOptions, expected: string, selector: string) {
  assertLoginOrigin(page, expected);
  const handle = await page.locator(selector).elementHandle({ timeout: options.timeoutMs });
  const safe = await handle.evaluate(
    (node, { origin, forbidden }) => {
      if (location.origin !== origin || forbidden.some((css) => node.matches(css))) return false;
      const form = node.closest('form');
      const action = node.getAttribute('formaction') ?? form?.getAttribute('action');
      return !action || new URL(action, document.baseURI).origin === origin;
    },
    { origin: expected, forbidden: options.forbiddenSelectors ?? [] }
  );
  assertLoginOrigin(page, expected);
  if (!safe) throw new Error('Unsafe login control');
  return handle;
}

async function submitLogin(page: Page, options: LoginOptions, expected: string, attempt: number) {
  assertLoginOrigin(page, expected);
  if (attempt > 0) {
    const text = await page.locator('body').innerText({ timeout: options.timeoutMs });
    if (!options.failure(page.url(), text)) return true;
  }
  const username = await loginControl(page, options, expected, options.usernameSelector);
  const credential = options.credentials();
  await username.fill(credential.user, { timeout: options.timeoutMs });
  const password = await loginControl(page, options, expected, options.passwordSelector);
  await password.fill(credential.password, { timeout: options.timeoutMs });
  const submit = await loginControl(page, options, expected, options.submitSelector);
  await submit.click({ timeout: options.timeoutMs });
  return waitAuthenticated(page, options, expected);
}
export async function waitForContextClose(
  context: { once(event: 'close', listener: () => void): unknown; close(): Promise<void> },
  timeoutMs: number
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve) => context.once('close', resolve)),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          void context
            .close()
            .catch(() => undefined)
            .finally(resolve);
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
/** A shared site login is attempted once per browser context. Only the two
 * configured credential fields are touched; credential entry is origin-bound. */
export async function ensureCredentialsLogin(page: Page, options: LoginOptions) {
  const body = () => page.locator('body').innerText({ timeout: options.timeoutMs });
  if (!options.failure(page.url(), await body())) return false;
  const cached = sessions.get(page.context());
  if (cached?.failure) throw new Error(cached.failure);
  if (
    [options.usernameSelector, options.passwordSelector].some((s) =>
      options.forbiddenSelectors?.includes(s)
    )
  )
    throw new Error('Forbidden field cannot be used for password login');
  const expected = new URL(options.url).origin;
  let last = 'Login did not complete after retrying; credential values omitted';
  for (let i = 0; i < options.maxAttempts; i++) {
    try {
      if (await submitLogin(page, options, expected, i)) {
        sessions.set(page.context(), { failure: null });
        return true;
      }
    } catch {
      last = 'Login failed or timed out; credential values omitted';
    }
    if (i + 1 < options.maxAttempts) {
      await page.waitForTimeout(options.retryDelayMs);
      const response = await page.goto(options.url, {
        waitUntil: 'domcontentloaded',
        timeout: options.timeoutMs
      });
      if (response && response.status() >= 400) last = `Login retry HTTP ${response.status()}`;
    }
  }
  sessions.set(page.context(), { failure: last });
  throw new Error(last);
}
