import type { Locator, Page } from 'playwright';

export function isDiscordChannel(page: Page) {
  const url = URL.parse(page.url());
  return (
    url?.protocol === 'https:' &&
    url.host === 'discord.com' &&
    url.pathname.startsWith('/channels/')
  );
}

export async function dismissChannelNotices(page: Page) {
  const dialogs = page.locator(
    '[role="dialog"]:visible, [aria-modal="true"]:visible, [role="alertdialog"]:visible'
  );
  for (let attempt = 0; attempt < 6; attempt++) {
    if (!(await dialogs.count())) return;
    const dialog = dialogs.last();
    const title = await dialog.locator('h1,h2,h3,[role="heading"]').allInnerTexts();
    const label = [await dialog.getAttribute('aria-label'), ...title].join(' ');
    const promotional =
      /what[’']?s new|changelog|release notes|nitro|special offer|new feature|product update|discord news|shop update|was gibt.s neues|neuigkeiten|neue funktion|angebot|neuerungen/iu;
    const sensitive = await dialog
      .locator('input:visible,textarea:visible,[contenteditable=true]:visible')
      .count();
    if (!promotional.test(label) || sensitive) {
      // Only structural counts: a title, label or button can contain personal details.
      const buttons = await dialog.getByRole('button').count();
      const role = (await dialog.getAttribute('role')) === 'alertdialog' ? 'alert' : 'modal';
      throw new Error(
        `Unrecognized channel dialog blocking capture; ${role}, ${title.length} headings, ${buttons} buttons, ${sensitive} editors. Cursor retained.`
      );
    }
    const close = dialog.getByRole('button', {
      name: /^(close|dismiss|not now|maybe later|no thanks|schließen|jetzt nicht|später|nein danke)$/iu
    });
    if (!(await close.count())) throw new Error('Channel notice has no safe dismiss control.');
    await close.first().click({ timeout: 2500 });
    await page.waitForTimeout(400);
  }
  if (await dialogs.count()) throw new Error('Channel notices still blocking capture.');
}

export async function channelMessages(matches: Locator) {
  const messages = await matches.evaluateAll((nodes) =>
    nodes.map((node) => {
      const id = /-(\d+)$/u.exec(node.id)?.[1] ?? '';
      const content = node.querySelector<HTMLElement>('#message-content-' + id);
      const copy = content?.cloneNode(true) as HTMLElement | undefined;
      copy?.querySelectorAll('img.emoji').forEach((emoji) => {
        const alt = emoji.getAttribute('alt') ?? '';
        emoji.replaceWith(alt === ':thumbsup:' ? '👍' : alt);
      });
      copy?.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
      const body = content?.querySelector('img.emoji') ? copy?.textContent : content?.innerText;
      const embed = node.querySelector<HTMLElement>('[id^="message-accessories-"] article');
      const text = [body?.trim(), embed?.innerText.trim()].filter(Boolean).join('\n');
      const media = node.querySelector(
        '[id^="message-accessories-"] img:not(.emoji),video,audio,[class*="attachment"],[class*="embedWrapper"]'
      );
      const authorNode = node.querySelector('[id^="message-username-"]');
      const labelled = node.querySelector('[aria-labelledby*="message-username-"]') ?? node;
      const reference = labelled
        .getAttribute('aria-labelledby')
        ?.split(/\s+/u)
        .find((key) => key.startsWith('message-username-'));
      const author = (
        authorNode ?? (reference ? document.getElementById(reference) : null)
      )?.textContent?.trim();
      const posted = node.querySelector('time')?.getAttribute('datetime');
      const channel = /^\/channels\/\d+\/\d+/u.exec(location.pathname)?.[0];
      return {
        id,
        text: text || (media ? '[Attachment or embedded media]' : ''),
        author,
        posted,
        link: channel ? location.origin + channel + '/' + id : undefined
      };
    })
  );
  if (!messages.length || messages.some((m) => !m.id || !m.text))
    throw new Error('Channel messages are not fully loaded.');
  messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
  return { value: messages[messages.length - 1].id, messages };
}

/** Virtualized channels may initially render only the tail of the unread window.
 * Require overlapping windows all the way to the saved message; IDs are not sequential. */
export async function channelWindow(matches: Locator, cursor?: string) {
  const tail = await channelMessages(matches);
  if (
    !cursor ||
    !/^\d+$/u.test(cursor) ||
    BigInt(tail.value) <= BigInt(cursor) ||
    tail.messages.some((m) => m.id === cursor)
  )
    return tail;
  const collected = new Map(tail.messages.map((m) => [m.id, m]));
  const scroll = (bottom: boolean) =>
    matches.first().evaluate((el, end) => {
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (p.scrollHeight > p.clientHeight && /auto|scroll/u.test(getComputedStyle(p).overflowY)) {
          p.scrollTop = end ? p.scrollHeight : Math.max(0, p.scrollTop - p.clientHeight * 0.7);
          return true;
        }
      }
      return false;
    }, bottom);
  try {
    for (let i = 0; i < 12 && (await scroll(false)); i++) {
      await matches.page().waitForTimeout(500);
      const { messages } = await channelMessages(matches);
      if (!messages.some((m) => collected.has(m.id))) break;
      for (const row of messages) collected.set(row.id, row);
      if (collected.has(cursor))
        return {
          value: tail.value,
          messages: [...collected.values()]
            .filter((m) => BigInt(m.id) >= BigInt(cursor))
            .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
        };
    }
    throw new Error('Channel history gap: last saved message was not reached; cursor retained.');
  } finally {
    await scroll(true);
  }
}
