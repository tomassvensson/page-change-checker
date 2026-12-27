import { afterEach, expect, it, vi } from 'vitest';

import { stableSnapshotText } from '../../src/browser/stableSnapshotText.js';

afterEach(() => vi.unstubAllGlobals());

class Fixture {
  nodeType = 1;
  tagName = 'DIV';
  parentElement: Fixture | null = null;
  childNodes: Fixture[] = [];
  slides: Fixture[] = [];
  copies: Fixture[] = [];
  constructor(public innerText: string) {}
  get textContent() {
    return this.innerText;
  }
  cloneNode() {
    return new Fixture(this.innerText);
  }
  closest() {
    return this;
  }
  contains(child: Fixture) {
    return this.childNodes.includes(child);
  }
  querySelectorAll(selector: string) {
    if (selector.startsWith('.avia-caption')) return this.slides;
    if (selector.startsWith('.mobile')) return this.copies;
    return [];
  }
}

it('preserves caption order across rotations and excludes only responsive duplicates', () => {
  vi.stubGlobal('Node', Object.assign(class {}, { TEXT_NODE: 3 }));
  vi.stubGlobal('HTMLElement', Fixture);
  vi.stubGlobal('getComputedStyle', () => ({ display: 'block', visibility: 'visible' }));
  const root = new Fixture('rotating');
  const read = () => stableSnapshotText(root as unknown as Element);
  expect(read()).toBe('rotating');
  const wrapper = new Fixture('wrapper');
  const caption = new Fixture(' Zebra  offer ');
  const nested = new Fixture('nested');
  caption.childNodes = [nested];
  nested.parentElement = caption;
  caption.parentElement = wrapper;
  wrapper.childNodes = [caption, new Fixture('Outside')];
  root.slides = [caption, nested, new Fixture('Apple'), new Fixture('Apple'), new Fixture(' ')];
  root.copies = [new Fixture('ZEBRA OFFER'), new Fixture('Not a copy')];
  root.childNodes = [wrapper, ...root.slides, ...root.copies, new Fixture('Apple')];
  expect(read()).toBe('Apple\nZebra offer\nOutside\nNot a copy\nApple');
  root.slides.reverse();
  expect(read()).toBe('Apple\nZebra offer\nOutside\nNot a copy\nApple');
  caption.innerText = 'Updated';
  expect(read()).toContain('Updated');
  expect(read()).toContain('ZEBRA OFFER');
});
