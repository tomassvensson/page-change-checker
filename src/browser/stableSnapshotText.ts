// Serialized by Playwright: keep this callback self-contained and read-only.
export function stableSnapshotText(root: Element): string {
  const visible = (root as HTMLElement).innerText;
  const selector = [
    '.avia-caption',
    '.carousel-caption',
    '.swiper-slide',
    '.slick-slide',
    '.splide__slide',
    '.carousel-item',
    '[aria-roledescription="slide" i]',
    '[data-slide-caption]',
    '.slideshow-caption'
  ].join(',');
  const slides = Array.from(root.querySelectorAll(selector));
  if (!slides.length) return visible;

  const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim();
  const captions = new Set<string>();
  for (const slide of slides) {
    if (
      slide.parentElement?.closest(selector) &&
      slides.some((s) => s !== slide && s.contains(slide))
    )
      continue;
    const copy = slide.cloneNode(true) as Element;
    copy
      .querySelectorAll('script,style,noscript,template,form,input,textarea,select,button')
      .forEach((node) => node.remove());
    copy
      .querySelectorAll('br,p,div,h1,h2,h3,h4,h5,h6,li,section,article,figcaption')
      .forEach((node) => {
        node.before(' ');
        node.after(' ');
      });
    const text = normalize(copy.textContent ?? '');
    if (text) captions.add(text);
  }
  if (!captions.size) return visible;

  // Match only the slide nodes and explicitly marked responsive copies. An
  // unrelated paragraph can legitimately have the same words as a caption.
  // Keep the original UTF-16 ordering independent of the host locale.
  const blocks = [...captions].sort((a, b) => (a < b ? -1 : Number(a > b)));
  const keys = new Set(blocks.map((text) => text.toLowerCase()));
  const excluded = new Set(slides);
  const copies = '.mobile,.desktop,[data-slide-copy]';
  for (const node of root.querySelectorAll(copies)) {
    if (keys.has(normalize(node.textContent ?? '').toLowerCase())) excluded.add(node);
  }
  const parents = new Set<Element>();
  for (const node of excluded) {
    for (let p = node.parentElement; p && p !== root; p = p.parentElement) parents.add(p);
  }
  // Descend only through wrappers containing slides. Native innerText retains
  // line breaks, text transforms and visibility in all other subtrees.
  const outside = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (!(node instanceof HTMLElement) || excluded.has(node)) return '';
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return '';
    if (node.tagName === 'BR') return '\n';
    const text =
      parents.has(node) || style.display === 'contents'
        ? Array.from(node.childNodes, outside).join('')
        : node.innerText;
    return style.display.startsWith('inline') ? text : '\n' + text + '\n';
  };
  const rest = Array.from(root.childNodes, outside)
    .join('')
    .replace(/[ \t]+/gu, ' ')
    .replace(/\s*\n\s*/gu, '\n')
    .trim();
  return [...blocks, rest].filter(Boolean).join('\n');
}
