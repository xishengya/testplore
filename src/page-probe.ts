import type { Assertion, Control, LayoutFinding, LayoutRule, LayoutRuleResult, Rect, ScrollPosition, Snapshot, Stability, ProjectConfig } from './contracts.js';

export type ProbeInput =
  | { op: 'stable'; options: ProjectConfig['stability']; ignoreSelectors: string[] }
  | { op: 'revealed'; selectors: string[] }
  | { op: 'scroll-plan'; limit: number; ignoreSelectors: string[] }
  | { op: 'scroll-to'; position: ScrollPosition }
  | { op: 'action'; selector: string; focus?: boolean; editable?: boolean }
  | { op: 'link'; selector: string }
  | { op: 'check'; assertion: Assertion }
  | { op: 'snapshot'; sampleOnly?: boolean; ignoreSelectors: string[]; overflowTolerance: number; rules: LayoutRule[]; stability: Stability }
  | { op: 'mask'; selectors: string[]; id: string }
  | { op: 'unmask'; id: string }
  | { op: 'feedback-start'; id: string; selector: string; contains: string; timeoutMs: number }
  | { op: 'feedback-read'; id: string }
  | { op: 'feedback-stop'; id: string };
export interface FeedbackObservation { fresh: boolean; initial: boolean; limited: boolean; sampled: boolean }
export type ProbeResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Serialized into the renderer. Keep all runtime dependencies inside this function. */
export async function pageProbe(input: ProbeInput): Promise<ProbeResult<unknown>> {
  const rect = (element: Element): Rect => {
    const r = element.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const rendered = (element: Element): boolean => {
    if (!element.isConnected || !element.getClientRects().length) return false;
    const r = element.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    for (let node: Element | null = element; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse' || Number(s.opacity) === 0 || s.contentVisibility === 'hidden') return false;
    }
    return true;
  };
  const disabled = (element: Element): boolean => element.matches(':disabled') || !!element.closest('[inert], [aria-disabled="true"]');
  const query = (selector: string): Element[] => Array.from(document.querySelectorAll(selector));
  const clientBox = (element: Element): Rect => {
    if (element === document.scrollingElement) return { x: 0, y: 0, width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
    const r = rect(element);
    const scaleX = element instanceof HTMLElement && element.offsetWidth ? r.width / element.offsetWidth : 1;
    const scaleY = element instanceof HTMLElement && element.offsetHeight ? r.height / element.offsetHeight : 1;
    return { x: r.x + element.clientLeft * scaleX, y: r.y + element.clientTop * scaleY, width: element.clientWidth * scaleX, height: element.clientHeight * scaleY };
  };
  const clipped = (element: Element, r: Rect, includeSelf = false): Rect => {
    let left = Math.max(0, r.x), top = Math.max(0, r.y);
    let right = Math.min(innerWidth, r.x + r.width), bottom = Math.min(innerHeight, r.y + r.height);
    for (let parent: Element | null = includeSelf ? element : element.parentElement; parent; parent = parent.parentElement) {
      const s = getComputedStyle(parent);
      if (!/(hidden|clip|scroll|auto)/.test(`${s.overflowX} ${s.overflowY}`)) continue;
      const p = clientBox(parent);
      if (/(hidden|clip|scroll|auto)/.test(s.overflowX)) { left = Math.max(left, p.x); right = Math.min(right, p.x + p.width); }
      if (/(hidden|clip|scroll|auto)/.test(s.overflowY)) { top = Math.max(top, p.y); bottom = Math.min(bottom, p.y + p.height); }
    }
    return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  };
  const inViewport = (element: Element, fragments: DOMRectList, t: number): boolean => {
    if (!rendered(element)) return false;
    const boxes = Array.from(fragments).filter(box => box.width > 0 && box.height > 0);
    return boxes.length > 0 && boxes.every(box => {
      const visible = clipped(element, box);
      if (visible.width <= 0 || visible.height <= 0 || visible.x - box.x > t || visible.y - box.y > t ||
          box.right - visible.x - visible.width > t || box.bottom - visible.y - visible.height > t) return false;
      const style = getComputedStyle(element);
      const scaleX = element instanceof HTMLElement && element.offsetWidth ? box.width / element.offsetWidth : 1;
      const scaleY = element instanceof HTMLElement && element.offsetHeight ? box.height / element.offsetHeight : 1;
      const radius = (value: string, size: number, scale: number): number => (Number.parseFloat(value) || 0) * (value.endsWith('%') ? size / 100 : scale);
      const points: [number, number][] = [[visible.x + visible.width / 2, visible.y + visible.height / 2]];
      const corners = [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomLeftRadius, style.borderBottomRightRadius];
      // Rounded-corner cutouts are not painted or hit-testable parts of the element.
      for (let corner = 0; corner < corners.length; corner++) {
        const [rx = '0', ry = rx] = corners[corner]!.split(/\s+/);
        const dx = Math.min(visible.width / 4, Math.max(1, radius(rx, box.width, scaleX) / 2));
        const dy = Math.min(visible.height / 4, Math.max(1, radius(ry, box.height, scaleY) / 2));
        points.push([corner % 2 ? visible.x + visible.width - dx : visible.x + dx, corner >= 2 ? visible.y + visible.height - dy : visible.y + dy]);
      }
      return points.every(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return !!hit && (hit === element || element.contains(hit) || (style.pointerEvents === 'none' && hit.contains(element)));
      });
    });
  };
  const hitPoint = (element: Element): { x: number; y: number; hit: Element | null } | undefined => {
    let first: { x: number; y: number; hit: Element | null } | undefined;
    // Wrapped inline bounds include whitespace between line fragments, which is not clickable.
    for (const fragment of element.getClientRects()) {
      const r = clipped(element, fragment);
      if (r.width < 1 || r.height < 1) continue;
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const point = { x, y, hit: document.elementFromPoint(x, y) };
      first ??= point;
      if (point.hit && (point.hit === element || element.contains(point.hit))) return point;
    }
    return first;
  };
  const frame = (): Promise<void> => new Promise(resolve => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve(); } }, 100);
    requestAnimationFrame(() => { if (!done) { done = true; clearTimeout(timer); resolve(); } });
  });
  const stable = (a: Rect, b: Rect): boolean => Math.abs(a.x - b.x) <= 0.5 && Math.abs(a.y - b.y) <= 0.5 && Math.abs(a.width - b.width) <= 0.5 && Math.abs(a.height - b.height) <= 0.5;
  // Do not read input values, textarea text, or editable content when collecting evidence.
  const safeText = (element: Element, limit: number): string => {
    if (element.closest('input,textarea,[contenteditable]:not([contenteditable="false"]),script,style,noscript,template')) return '';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let text = '', node: Node | null;
    while ((node = walker.nextNode()) && text.length <= limit) {
      const parent = node.parentElement;
      if (!parent || parent.closest('input,textarea,[contenteditable]:not([contenteditable="false"]),script,style,noscript,template') || !rendered(parent)) continue;
      const segment = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (segment) text += ` ${segment}`;
    }
    return text.replace(/\s+/g, ' ').trim().slice(0, limit);
  };
  const uniqueSelector = (element: Element): string => {
    const unique = (selector: string): boolean => { try { return document.querySelectorAll(selector).length === 1; } catch { return false; } };
    if (element.id) { const id = `#${CSS.escape(element.id)}`; if (unique(id)) return id; }
    for (const attr of ['data-testid', 'data-test-id', 'data-test', 'data-qa']) {
      const value = element.getAttribute(attr);
      if (value) { const selector = `[${attr}=${CSS.escape(value)}]`; if (unique(selector)) return selector; }
    }
    const parts: string[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      let part = CSS.escape(node.localName);
      const parent: Element | null = node.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(sibling => sibling.localName === node!.localName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      const selector = parts.join(' > ');
      if (unique(selector)) return selector;
    }
    return parts.join(' > ');
  };
  const safeUrl = (value: string): string => {
    try { const url = new URL(value, location.href); return ['http:', 'https:'].includes(url.protocol) ? `${url.origin}${url.pathname}` : `${url.protocol}[omitted]`; }
    catch { return '[invalid URL]'; }
  };
  try {
    if (input.op === 'feedback-start' || input.op === 'feedback-read' || input.op === 'feedback-stop') {
      type Watch = { read(): FeedbackObservation; stop(): void };
      const watches = globalThis as unknown as Record<string, Watch>;
      if (!/^testplore_feedback_[a-f0-9]{32}$/.test(input.id)) return { ok: false, reason: 'Invalid feedback observer identifier' };
      if (input.op === 'feedback-stop') {
        watches[input.id]?.stop();
        delete watches[input.id];
        return { ok: true, value: null };
      }
      if (input.op === 'feedback-read') {
        const watch = watches[input.id];
        return watch ? { ok: true, value: watch.read() } : { ok: false, reason: 'Feedback observation lost after navigation or expiry' };
      }
      if (watches[input.id]) return { ok: false, reason: 'Feedback observer identifier collision' };
      query(input.selector);
      const observation: FeedbackObservation = { fresh: false, initial: false, limited: false, sampled: false };
      let previous = 0;
      const scan = (mode: 'baseline' | 'frame' | 'verify' = 'frame'): void => {
        if (observation.limited) return;
        const began = performance.now(), matches = new Set<Element>();
        let nodes = 0;
        try {
          const elements = query(input.selector);
          if (elements.length > 50) { observation.limited = true; return; }
          for (const element of elements) {
            if (!rendered(element)) continue;
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            let text = '', node: Node | null;
            while ((node = walker.nextNode())) {
              if (++nodes > 2000 || performance.now() - began > 50 || text.length > 2000) { observation.limited = true; return; }
              const parent = node.parentElement;
              if (!parent || parent.closest('input,textarea,[contenteditable]:not([contenteditable="false"]),script,style,noscript,template') || !rendered(parent)) continue;
              const segment = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
              if (!segment) continue;
              if (segment.length > 2000) { observation.limited = true; return; }
              const range = document.createRange();
              range.selectNodeContents(node);
              let partiallyVisible = false;
              const fragments = Array.from(range.getClientRects()).filter(fragment => fragment.width > 0 && fragment.height > 0);
              const visibility = fragments.map(fragment => {
                const r = clipped(parent, fragment, true);
                if (r.width < 1 || r.height < 1) return false;
                const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
                const exposed = !!hit && (hit === parent || parent.contains(hit) || (getComputedStyle(parent).pointerEvents === 'none' && hit.contains(parent)));
                partiallyVisible ||= exposed;
                return exposed && r.width >= fragment.width - 0.5 && r.height >= fragment.height - 0.5;
              });
              const visible = visibility.length > 0 && visibility.every(Boolean);
              if (visible) text += ` ${segment}`;
              else if (partiallyVisible && segment.includes(input.contains)) { observation.limited = true; return; }
            }
            if (text.length > 2000) { observation.limited = true; return; }
            if (text.replace(/\s+/g, ' ').trim().includes(input.contains)) matches.add(element);
          }
          if (mode === 'baseline') observation.initial = matches.size > 0;
          if (mode === 'frame') {
            if (matches.size > previous) observation.fresh = true;
            observation.sampled = true;
          }
          if (mode !== 'verify') previous = matches.size;
        } catch { observation.limited = true; }
      };
      scan('baseline');
      let frameId = 0;
      const schedule = (): void => { if (!frameId) frameId = requestAnimationFrame(() => { frameId = 0; scan(); }); };
      const observer = new MutationObserver(schedule);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      const interval = setInterval(schedule, 50);
      const expiry = setTimeout(() => { watches[input.id]?.stop(); delete watches[input.id]; }, input.timeoutMs);
      watches[input.id] = {
        read: () => { scan('verify'); return { ...observation }; },
        stop: () => { observer.disconnect(); clearInterval(interval); clearTimeout(expiry); cancelAnimationFrame(frameId); }
      };
      return { ok: true, value: { ...observation } };
    }
    if (input.op === 'stable') {
      const { timeoutMs, quietMs, busySelectors } = input.options;
      const started = performance.now();
      let since = started, previous = '', truncated = false;
      const ignored = (element: Element) => input.ignoreSelectors.some(selector => element.closest(selector));
      const onScreen = (element: Element) => {
        if (ignored(element) || !rendered(element)) return false;
        const visible = clipped(element, rect(element));
        return visible.width > 0 && visible.height > 0;
      };
      const observer = new MutationObserver(records => {
        if (records.some(record => {
          const target = record.target instanceof Element ? record.target : record.target.parentElement;
          return target && !ignored(target);
        })) since = performance.now();
      });
      observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['src', 'srcset', 'class', 'style', 'hidden', 'aria-busy'] });
      try {
        const reasons: string[] = [];
        do {
          await frame();
          reasons.length = 0;
          const targets = query('body,th,td,h1,h2,h3,h4,button,input,select,[role],aside,img,video,canvas');
          const images = document.images;
          truncated ||= targets.length > 1000 || images.length > 300;
          const sample = JSON.stringify([innerWidth, innerHeight, scrollX, scrollY, document.documentElement.scrollWidth, document.documentElement.scrollHeight,
            ...targets.slice(0, 1000).filter(element => !ignored(element)).map(rect)]);
          if (previous !== sample) { previous = sample; since = performance.now(); }
          if (document.readyState === 'loading') reasons.push('document');
          if (document.fonts.status !== 'loaded') reasons.push('fonts');
          for (let i = 0; i < Math.min(images.length, 300); i++) {
            const img = images[i]!;
            if (!img.complete && onScreen(img)) { reasons.push('images'); break; }
          }
          if (['[aria-busy="true"]', ...busySelectors].some(selector => query(selector).some(onScreen))) reasons.push('busy');
          if (reasons.length) since = performance.now();
          if (performance.now() - since < quietMs) reasons.push('quiet-window');
        } while (reasons.length && performance.now() - started < timeoutMs);
        return { ok: true, value: { settled: !reasons.length, reasons, elapsedMs: Math.round(performance.now() - started), truncated } };
      } finally { observer.disconnect(); }
    }
    if (input.op === 'revealed') {
      return { ok: true, value: input.selectors.filter(selector => {
        const matches = query(selector);
        if (matches.length !== 1) return false;
        const fragments = matches[0]!.getClientRects();
        return fragments.length <= 20 && inViewport(matches[0]!, fragments, 1);
      }) };
    }
    if (input.op === 'scroll-to') {
      const { selector, x, y } = input.position;
      const matches = selector ? query(selector) : [document.scrollingElement];
      const target = matches.length === 1 ? matches[0] : null;
      if (!target) return { ok: false, reason: 'Scroll target disappeared during screenshot sampling' };
      target.scrollTo({ left: x, top: y, behavior: 'instant' });
      await frame(); await frame();
      return { ok: true, value: { selector, x: target.scrollLeft, y: target.scrollTop } };
    }
    if (input.op === 'scroll-plan') {
      // Sample each visible scroll axis once before spending spare shots on intermediate positions.
      type Move = { from: ScrollPosition; to: ScrollPosition };
      const ends: Move[] = [], extra: Move[] = [];
      const spans: { from: ScrollPosition; key: 'x' | 'y'; end: number; size: number }[] = [];
      const root = document.scrollingElement;
      const collect = (node: Element, page: boolean): void => {
        const dx = node.scrollWidth - node.clientWidth, dy = node.scrollHeight - node.clientHeight;
        if (dx <= 1 && dy <= 1) return;
        const style = getComputedStyle(node);
        const scrollable = (overflow: string) => /^(auto|scroll)$/.test(overflow) || (page && overflow === 'visible');
        const horizontal = dx > 1 && scrollable(style.overflowX);
        const vertical = dy > 1 && scrollable(style.overflowY);
        if (!horizontal && !vertical) return;
        if (!page) {
          if (input.ignoreSelectors.some(selector => node.closest(selector))) return;
          const visible = clipped(node, clientBox(node));
          if (visible.width < 1 || visible.height < 1 || !rendered(node)) return;
        }
        const from = { selector: page ? undefined : uniqueSelector(node), x: node.scrollLeft, y: node.scrollTop };
        const axis = (key: 'x' | 'y', end: number, size: number) => {
          const far = Math.abs(from[key]) > Math.abs(end - from[key]) ? 0 : end;
          ends.push({ from, to: { ...from, [key]: far } });
          const near = far === 0 ? end : 0;
          if (Math.abs(near - from[key]) > 1) extra.push({ from, to: { ...from, [key]: near } });
          spans.push({ from, key, end: far, size });
        };
        if (horizontal && vertical) extra.push({ from, to: { ...from, x: style.direction === 'rtl' ? -dx : dx, y: dy } });
        if (horizontal) axis('x', style.direction === 'rtl' ? -dx : dx, node.clientWidth);
        if (vertical) axis('y', dy, node.clientHeight);
      };
      if (root) collect(root, true);
      const nodes = document.querySelectorAll('*');
      for (let i = 0; i < Math.min(nodes.length, 15000) && ends.length < input.limit; i++) {
        const node = nodes[i]!;
        if (node !== root && node instanceof HTMLElement) collect(node, false);
      }
      const moves = [...ends, ...extra].slice(0, input.limit);
      for (const { from, key, end, size } of spans) {
        const distance = end - from[key];
        const intervals = Math.min(input.limit - moves.length + 1, Math.ceil(Math.abs(distance) / Math.max(size * 0.85, 1)));
        for (let i = 1; i < intervals; i++) {
          moves.push({ from, to: { ...from, [key]: from[key] + distance * i / intervals } });
        }
      }
      // Only recheck controls with genuine initial clipping, never infer absence from a screenshot.
      const selectors: string[] = [];
      if (moves.length) {
        const controls = document.querySelectorAll('button,a[href],input:not([type="hidden"]),select,textarea,[role="button"]');
        for (let i = 0; i < Math.min(controls.length, 300) && selectors.length < 50; i++) {
          const control = controls[i]!;
          if (!rendered(control) || input.ignoreSelectors.some(selector => control.closest(selector))) continue;
          const clippedInitially = Array.from(control.getClientRects()).some(box => {
            const visible = clipped(control, box);
            return box.width - visible.width > 1 || box.height - visible.height > 1;
          });
          if (clippedInitially) selectors.push(uniqueSelector(control));
        }
      }
      return { ok: true, value: { moves, selectors } };
    }
    if (input.op === 'unmask') {
      document.getElementById(input.id)?.remove();
      return { ok: true, value: null };
    }
    if (input.op === 'mask') {
      if (document.getElementById(input.id)) return { ok: false, reason: 'Screenshot mask identifier collision' };
      const elements = new Set<Element>();
      for (const selector of input.selectors) for (const element of query(selector)) elements.add(element);
      const collect = (root: Document | ShadowRoot): void => {
        for (const element of root.querySelectorAll('input[type="password"],iframe,frame')) elements.add(element);
        for (const element of root.querySelectorAll('*')) if (element.shadowRoot) collect(element.shadowRoot);
      };
      collect(document);
      // A separate, inert visual layer: no input values or application styles are changed.
      const host = document.createElement('div');
      host.id = input.id;
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;z-index:2147483647!important;pointer-events:none!important;display:block!important;opacity:1!important;visibility:visible!important;';
      const shadow = host.attachShadow({ mode: 'closed' });
      for (const element of elements) {
        const r = element.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        const mask = document.createElement('div');
        mask.style.cssText = `position:absolute;left:${r.left - 2}px;top:${r.top - 2}px;width:${r.width + 4}px;height:${r.height + 4}px;background:#202020!important;opacity:1;pointer-events:none;`;
        shadow.append(mask);
      }
      document.documentElement.append(host);
      // The top layer also covers modal dialogs, which outrank ordinary z-index layers.
      try { host.setAttribute('popover', 'manual'); host.showPopover(); } catch { /* Old engines use the fixed layer. */ }
      await frame();
      return { ok: true, value: null };
    }
    if (input.op === 'action') {
      const matches = query(input.selector);
      if (matches.length !== 1) return { ok: false, reason: matches.length ? 'Selector matches multiple elements' : 'Selector did not match an element' };
      const element = matches[0]!;
      if (!rendered(element)) return { ok: false, reason: 'Element is not visible' };
      if (disabled(element)) return { ok: false, reason: 'Element is disabled or inert' };
      if (input.editable) {
        const editable = element instanceof HTMLTextAreaElement ||
          (element instanceof HTMLInputElement && ['text', 'search', 'email', 'password', 'tel', 'url', 'number'].includes(element.type)) ||
          (element instanceof HTMLElement && element.isContentEditable);
        if (!editable || element.matches('[readonly]')) return { ok: false, reason: 'Element is not an editable text control' };
      }
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      if (input.focus) {
        if (!(element instanceof HTMLElement)) return { ok: false, reason: 'Element cannot receive focus' };
        element.focus({ preventScroll: true });
        if (document.activeElement !== element) return { ok: false, reason: 'Element could not receive focus' };
      }
      let before = rect(element);
      for (let check = 0; check < 2; check++) {
        await frame();
        const after = rect(element);
        if (!stable(before, after)) return { ok: false, reason: 'Element bounds are not stable' };
        before = after;
      }
      const current = query(input.selector);
      if (current.length !== 1 || current[0] !== element || !rendered(element) || disabled(element) ||
          (input.focus && document.activeElement !== element) || (input.editable && element.matches('[readonly]'))) return { ok: false, reason: 'Element changed while preparing the action' };
      const point = hitPoint(element);
      if (!point || !point.hit || !(point.hit === element || element.contains(point.hit))) return { ok: false, reason: 'Element is clipped or covered at the interaction point' };
      return { ok: true, value: { x: point.x, y: point.y, ...(input.editable ? { password: element instanceof HTMLInputElement && element.type === 'password' } : {}) } };
    }
    if (input.op === 'link') {
      const matches = query(input.selector);
      if (matches.length !== 1) return { ok: false, reason: matches.length ? 'Link selector matches multiple elements' : 'Link selector did not match an element' };
      const element = matches[0]!;
      if (!(element instanceof HTMLAnchorElement) || !rendered(element)) return { ok: false, reason: 'Link selector must match a visible HTML anchor' };
      if (element.hasAttribute('download')) return { ok: false, reason: 'Download links are not supported' };
      const href = (element.getAttribute('href') ?? '').replace(/[\t\r\n]/g, '').trim();
      if (!href || href.startsWith('#')) return { ok: false, reason: 'Link must have a nonempty, non-fragment-only href' };
      const url = new URL(element.href);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return { ok: false, reason: 'Link must use HTTP(S) without URL credentials' };
      return { ok: true, value: url.href };
    }
    if (input.op === 'check') {
      const assertion = input.assertion;
      if (assertion.kind === 'url') return { ok: true, value: location.href.includes(assertion.includes) };
      if (assertion.kind === 'network') return { ok: false, reason: 'Network assertions must use intercepted events' };
      const elements = query(assertion.selector);
      if (['nonempty', 'attribute', 'in-viewport'].includes(assertion.kind) && elements.length > 500) return { ok: false, reason: 'Assertion exceeds the 500-element limit' };
      let value: boolean;
      switch (assertion.kind) {
        case 'visible': value = elements.some(rendered); break;
        case 'hidden': value = !elements.some(rendered); break;
        case 'count': value = elements.length === assertion.equals; break;
        case 'text': value = elements.some(element => rendered(element) && safeText(element, 100000).includes(assertion.contains)); break;
        case 'nonempty': {
          const rejected = new Set(assertion.rejectTexts.map(text => text.replace(/\s+/g, ' ').trim()));
          const deadline = performance.now() + 50;
          let nodes = 0, characters = 0;
          value = elements.length >= assertion.minCount;
          for (const element of elements) {
            if (!rendered(element)) { value = false; break; }
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            let text = '', node: Node | null;
            while ((node = walker.nextNode()) && text.length <= 200) {
              const raw = node.textContent ?? '';
              characters += raw.length;
              if (++nodes > 10000 || raw.length > 2000 || characters > 200000 || performance.now() > deadline) return { ok: false, reason: 'Nonempty text observation exceeded its bounded node, character or time budget' };
              const parent = node.parentElement;
              if (!parent || parent.closest('input,textarea,[contenteditable]:not([contenteditable="false"]),script,style,noscript,template') || !rendered(parent)) continue;
              const segment = raw.replace(/\s+/g, ' ').trim();
              if (segment) text += `${text ? ' ' : ''}${segment}`;
            }
            if (!text.length || rejected.has(text)) { value = false; break; }
          }
          break;
        }
        case 'attribute': value = elements.length > 0 && elements.every(element => rendered(element) && element.getAttribute(assertion.name) === assertion.equals); break;
        case 'in-viewport': {
          const geometry = elements.map(element => ({ element, fragments: element.getClientRects() }));
          if (geometry.reduce((count, entry) => count + entry.fragments.length, 0) > 1000) return { ok: false, reason: 'Viewport assertion exceeds the 1000-fragment / 5000-hit-point limit' };
          value = geometry.length > 0 && geometry.every(({ element, fragments }) => inViewport(element, fragments, assertion.tolerance));
          break;
        }
        case 'value': value = elements.some(element =>
          (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) && element.value === assertion.equals); break;
      }
      return { ok: true, value };
    }

    for (const selector of input.ignoreSelectors) query(selector); // Fail on invalid CSS, not on missing matches.
    const ignored = (element: Element): boolean => input.ignoreSelectors.some(selector => !!element.closest(selector));
    const limitations = [
      'CSS selectors cover only the main document; open/closed Shadow DOM, canvas, iframe and worker testing is not fully supported.',
      'Layout findings are candidates for review, not confirmed product failures; offscreen controls are not classified as inaccessible.',
      'Input values and editable text are omitted; URLs omit query/fragment; control names are limited to 200 characters.',
      'Screenshot masking covers main/open-shadow password fields and entire frames; closed-shadow secrets cannot be inspected.'
    ];
    const stability = input.stability;
    let layoutComplete = stability.settled && !stability.truncated;
    if (!stability.settled) limitations.push('Layout did not settle within the observation budget: ' + stability.reasons.join(', '));
    if (stability.truncated) limitations.push('Layout stabilization sampled only the first 1000 relevant elements and 300 images.');
    const viewport = { width: innerWidth, height: innerHeight }, scroll = { x: scrollX, y: scrollY };
    const layoutRules: LayoutRuleResult[] = [];
    const allNodes = document.querySelectorAll('*');
    const elements = Array.from(allNodes).slice(0, 15000);
    if (allNodes.length > elements.length) { layoutComplete = false; limitations.push('DOM scan truncated to 15000 elements.'); }
    const candidates = elements.filter(element => !ignored(element) && element.matches('a[href],button,input:not([type="hidden"]),select,textarea,[role],[tabindex],[contenteditable="true"]'));
    if (candidates.length > 300) { layoutComplete = false; limitations.push(`Controls truncated to 300 of ${candidates.length} scanned controls.`); }
    const controls: Control[] = candidates.slice(0, 300).map(element => {
      const labelledBy = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)).filter((label): label is HTMLElement => !!label).map(label => safeText(label, 200)).join(' ');
      const labels = 'labels' in element ? (element as HTMLInputElement).labels : null;
      const labelText = labels ? Array.from(labels).map(label => safeText(label, 200)).join(' ') : '';
      const tag = element.localName;
      const inputType = element instanceof HTMLInputElement ? element.type : undefined;
      const nativeRole: Record<string, string> = { a: 'link', button: 'button', textarea: 'textbox', select: 'combobox', summary: 'button' };
      const role = element.getAttribute('role') ?? (tag === 'input' ? ({ checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', range: 'slider', number: 'spinbutton' }[inputType ?? ''] ?? 'textbox') : nativeRole[tag] ?? 'generic');
      const name = (element.getAttribute('aria-label') || labelledBy || labelText || safeText(element, 201) || element.getAttribute('title') || element.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      return { selector: uniqueSelector(element), tag, role, name, disabled: disabled(element), visible: rendered(element), rect: rect(element), ...(inputType ? { inputType } : {}), ...(element instanceof HTMLAnchorElement ? { href: safeUrl(element.href) } : {}) };
    });
    const textRoot = document.body ?? document.documentElement;
    const collected = safeText(textRoot, 6001);
    if (collected.length > 6000) limitations.push('Page text truncated to 6000 characters.');
    const anchors = elements.filter((element): element is HTMLAnchorElement => element instanceof HTMLAnchorElement && !ignored(element));
    const links = Array.from(new Set(anchors.map(anchor => safeUrl(anchor.href))));
    if (links.length > 300) limitations.push('Links truncated to 300.');
    const findings: LayoutFinding[] = [];
    const tolerance = input.overflowTolerance;
    const add = (finding: LayoutFinding): void => { if (findings.length < 300) findings.push({ ...finding, viewport, scroll }); };
    const overflow = elements.filter(element => element !== document.body && element !== document.documentElement && !ignored(element) && rendered(element)).find(element => {
      const r = rect(element);
      return r.x < -tolerance || r.x + r.width > innerWidth + tolerance;
    });
    if (document.documentElement.scrollWidth > innerWidth + tolerance && overflow) add({ kind: 'horizontal-overflow', severity: 'candidate', selector: uniqueSelector(overflow), message: 'Document has horizontal overflow; review whether it is intentional.', rect: rect(overflow) });
    for (const element of elements) {
      if (ignored(element) || !rendered(element)) continue;
      const style = getComputedStyle(element);
      const bounds = rect(element), visible = clipped(element, bounds);
      if (visible.width > 0 && visible.height > 0) {
        if (element instanceof HTMLImageElement && (element.currentSrc || element.getAttribute('src')?.trim() || element.srcset)) {
          if (!element.complete) layoutComplete = false;
          else if (!element.naturalWidth) add({ kind: 'broken-image', severity: 'candidate', selector: uniqueSelector(element), rect: bounds, message: 'Visible image finished loading without usable image dimensions.' });
        }
        // Only flag plain text clipped by its own box. Ellipses and line clamps can be intentional.
        if (!element.childElementCount && !element.matches('input,textarea,select,[contenteditable]') &&
            element.textContent?.trim() && style.textOverflow !== 'ellipsis' && style.webkitLineClamp === 'none' &&
            ((/^(hidden|clip)$/.test(style.overflowX) && element.scrollWidth > element.clientWidth + tolerance) ||
             (/^(hidden|clip)$/.test(style.overflowY) && element.scrollHeight > element.clientHeight + tolerance))) {
          add({ kind: 'clipped-text', severity: 'candidate', selector: uniqueSelector(element), rect: bounds, message: 'Text exceeds a non-scrollable clipping box. Review intentional truncation.' });
        }
      }
      if (style.position === 'fixed' || element.matches('dialog[open],[role="dialog"],[aria-modal="true"]')) {
        const r = rect(element);
        if (r.x < -tolerance || r.y < -tolerance || r.x + r.width > innerWidth + tolerance || r.y + r.height > innerHeight + tolerance) add({ kind: 'viewport-overflow', severity: 'candidate', selector: uniqueSelector(element), message: 'Fixed element or dialog extends beyond the viewport; review intended behavior.', rect: r });
      }
    }
    for (let index = 0; index < controls.length; index++) {
      const control = controls[index]!, element = candidates[index]!;
      if (!control.visible) continue;
      if (element.matches('button,a,[role="button"]') && element.closest('td,[role="cell"]') && clipped(element, control.rect).height > 0) {
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          if (!/^(auto|scroll)$/.test(getComputedStyle(parent).overflowX)) continue;
          if (parent.scrollWidth <= parent.clientWidth) continue;
          const box = clientBox(parent), r = control.rect;
          if (r.x < box.x - tolerance || r.x + r.width > box.x + box.width + tolerance) {
            add({ kind: 'table-action-overflow', severity: 'candidate', selector: control.selector, relatedSelector: uniqueSelector(parent), rect: r, relatedRect: box, message: 'A vertically visible table action is horizontally clipped by an overflowing scroll container; horizontal scrolling may be required to expose it.' });
            break;
          }
        }
      }
      if (control.disabled) continue;
      // A hidden/clip ancestor has no user scrollbar on that axis.
      const box = control.rect;
      if (box.x < innerWidth && box.y < innerHeight && box.x + box.width > 0 && box.y + box.height > 0) {
        for (let parent = element.parentElement; parent && parent !== document.scrollingElement; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          const clipX = /^(hidden|clip)$/.test(style.overflowX);
          const clipY = /^(hidden|clip)$/.test(style.overflowY);
          if (!clipX && !clipY) {
            if (/auto|scroll/.test(style.overflow)) break;
            continue;
          }
          const area = clientBox(parent);
          if ((clipX && (box.x < area.x - tolerance || box.x + box.width > area.x + area.width + tolerance)) ||
              (clipY && (box.y < area.y - tolerance || box.y + box.height > area.y + area.height + tolerance))) {
            add({ kind: 'clipped-control', severity: 'candidate', selector: control.selector, relatedSelector: uniqueSelector(parent), rect: box, relatedRect: area, message: 'Control extends beyond an ancestor with hidden or clipped overflow. Check alternate access and intentional masking.' });
            break;
          }
          // An inner scroller can legitimately place controls beyond its outer frame.
          if (/auto|scroll/.test(style.overflow)) break;
        }
      }
      const point = hitPoint(element);
      if (point?.hit && !ignored(point.hit) && point.hit !== element && !element.contains(point.hit)) add({ kind: 'covered-control', severity: 'candidate', selector: control.selector, relatedSelector: uniqueSelector(point.hit), relatedRect: rect(point.hit), message: 'A currently viewport-visible control is covered at its center; review intentional overlays.', rect: control.rect });
    }
    if (input.sampleOnly) {
      const relevant = findings.filter(f => ['broken-image', 'clipped-text', 'clipped-control', 'covered-control'].includes(f.kind));
      return { ok: true, value: { findings: relevant, complete: layoutComplete && findings.length < 300 } };
    }
    for (const rule of input.rules) {
      const result: LayoutRuleResult = { kind: rule.kind, first: rule.first, second: rule.second, outcome: 'matched' };
      layoutRules.push(result);
      if ((rule.minWidth !== undefined && innerWidth < rule.minWidth) || (rule.maxWidth !== undefined && innerWidth > rule.maxWidth)) {
        result.outcome = 'outside-breakpoint';
        continue;
      }
      const first = query(rule.first).filter(rendered), second = query(rule.second).filter(rendered);
      if (first.length !== 1 || second.length !== 1) return { ok: false, reason: 'Layout rule requires exactly one visible element for each selector' };
      const a = first[0]!, b = second[0]!;
      if (a === b || ignored(a) || ignored(b)) return { ok: false, reason: 'Layout rule requires distinct elements not excluded by ignoreSelectors' };
      const ar = rect(a), br = rect(b);
      if (rule.kind === 'non-overlap') {
        const width = Math.min(ar.x + ar.width, br.x + br.width) - Math.max(ar.x, br.x);
        const height = Math.min(ar.y + ar.height, br.y + br.height) - Math.max(ar.y, br.y);
        if (width > rule.tolerance && height > rule.tolerance) {
          result.outcome = 'mismatch';
          add({ kind: 'declared-overlap', severity: 'candidate', selector: rule.first, relatedSelector: rule.second, rect: ar, relatedRect: br, message: `Declared non-overlap rule intersects by ${width.toFixed(1)}px horizontally and ${height.toFixed(1)}px vertically (tolerance ${rule.tolerance}px); review against its requirement source.` });
        }
      } else {
        const difference = Math.abs(ar.y + ar.height / 2 - br.y - br.height / 2);
        if (difference > rule.tolerance) {
          result.outcome = 'mismatch';
          add({ kind: 'alignment-mismatch', severity: 'candidate', selector: rule.first, relatedSelector: rule.second, rect: ar, relatedRect: br, message: `Declared same-row rule differs by ${difference.toFixed(1)}px vertically (tolerance ${rule.tolerance}px); review against its requirement source.` });
        }
      }
    }
    const styles = new Map<Element, CSSStyleDeclaration>();
    const styleOf = (element: Element): CSSStyleDeclaration => {
      let value = styles.get(element);
      if (!value) { value = getComputedStyle(element); styles.set(element, value); }
      return value;
    };
    const displayedCache = new Map<Element, boolean>();
    const displayed = (element: Element): boolean => {
      const chain: Element[] = [];
      let visible = true;
      for (let current: Element | null = element; current; current = current.parentElement) {
        if (displayedCache.has(current)) { visible = displayedCache.get(current)!; break; }
        chain.push(current);
        const style = styleOf(current);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0 || style.contentVisibility === 'hidden') { visible = false; break; }
      }
      for (const item of chain) displayedCache.set(item, visible);
      return visible;
    };
    const alpha = (color: string): number => {
      if (color === 'transparent') return 0;
      const slash = /\/\s*([\d.]+)(%)?\s*\)$/.exec(color);
      if (slash) return Number(slash[1]) / (slash[2] ? 100 : 1);
      const channels = /^rgba?\(([^)]+)\)$/.exec(color)?.[1]?.split(',');
      return channels?.length === 4 ? Number(channels[3]) : 1;
    };
    const opaqueCover = (element: Element, x: number, y: number): boolean => {
      for (const cover of document.elementsFromPoint(x, y)) {
        if (cover === element || element.contains(cover)) break;
        if (cover.contains(element) || alpha(styleOf(cover).backgroundColor) < 0.99) continue;
        let opacity = 1;
        for (let current: Element | null = cover; current; current = current.parentElement) opacity *= Number(styleOf(current).opacity);
        if (opacity >= 0.99) return true;
      }
      return false;
    };
    const fragments: { element: Element; rect: Rect }[] = [];
    const collapsed = new Set<Element>();
    const walker = document.createTreeWalker(textRoot, NodeFilter.SHOW_TEXT);
    const scanDeadline = performance.now() + 600;
    let visited = 0, truncated = false, node: Node | null;
    while ((node = walker.nextNode())) {
      if (++visited > 10000 || fragments.length >= 1200 || performance.now() > scanDeadline) { truncated = true; break; }
      const element = node.parentElement, text = node.textContent ?? '';
      if (!element || !text.trim() || ignored(element) || element.closest('input,textarea,[contenteditable]:not([contenteditable="false"]),script,style,noscript,template') || !displayed(element) || alpha(styleOf(element).color) === 0) continue;
      const range = document.createRange();
      range.setStart(node, text.length - text.trimStart().length);
      range.setEnd(node, text.trimEnd().length);
      for (const box of range.getClientRects()) {
        const r = clipped(element, box, true);
        if (r.width <= tolerance || r.height <= tolerance) continue;
        if (fragments.length >= 1200) { truncated = true; break; }
        fragments.push({ element, rect: r });
        const cell = element.closest('th,td,[role="cell"],[role="columnheader"]');
        if (cell && !collapsed.has(cell) && rect(cell).width <= tolerance && !opaqueCover(element, r.x + r.width / 2, r.y + r.height / 2)) {
          collapsed.add(cell);
          add({ kind: 'collapsed-table-cell', severity: 'candidate', selector: uniqueSelector(cell), rect: rect(cell), relatedRect: r, message: 'Table cell has collapsed width while its text still paints outside it; review column sizing.' });
        }
      }
    }
    fragments.sort((a, b) => a.rect.y - b.rect.y);
    const pairs = new Map<Element, Set<Element>>();
    let comparisons = 0;
    overlapScan: for (let i = 0; i < fragments.length; i++) {
      const a = fragments[i]!;
      for (let j = i + 1; j < fragments.length; j++) {
        const b = fragments[j]!;
        if (b.rect.y >= a.rect.y + a.rect.height - tolerance) break;
        if (++comparisons > 100000 || performance.now() > scanDeadline) { truncated = true; break overlapScan; }
        if (a.element === b.element || a.element.contains(b.element) || b.element.contains(a.element) || pairs.get(a.element)?.has(b.element) || pairs.get(b.element)?.has(a.element)) continue;
        const left = Math.max(a.rect.x, b.rect.x), right = Math.min(a.rect.x + a.rect.width, b.rect.x + b.rect.width);
        const top = Math.max(a.rect.y, b.rect.y), bottom = Math.min(a.rect.y + a.rect.height, b.rect.y + b.rect.height);
        if (right - left <= tolerance || bottom - top <= tolerance) continue;
        const x = (left + right) / 2, y = (top + bottom) / 2;
        if (opaqueCover(a.element, x, y) || opaqueCover(b.element, x, y)) continue;
        if (!pairs.has(a.element)) pairs.set(a.element, new Set());
        pairs.get(a.element)!.add(b.element);
        add({ kind: 'text-overlap', severity: 'candidate', selector: uniqueSelector(a.element), relatedSelector: uniqueSelector(b.element), rect: a.rect, relatedRect: b.rect, message: 'Visible text fragments from different elements intersect; review the screenshot for unintended overlap.' });
      }
    }
    if (truncated) { layoutComplete = false; limitations.push('Text geometry scan reached its 10000-node, 1200-fragment, 100000-comparison or 600ms budget.'); }
    limitations.push('Text geometry is a candidate heuristic, not pixel-level paint validation; pseudo-elements, complex compositing and pointer-events:none overlays may require visual review.');
    if (findings.length === 300) { layoutComplete = false; limitations.push('Layout findings limited to 300.'); }
    if (elements.some(element => element.shadowRoot)) limitations.push('Open shadow roots were detected but are not traversed by the snapshot.');
    if (elements.some(element => element.matches('iframe,frame,canvas'))) limitations.push('Frame or canvas surfaces were detected; their contents are not represented as controls.');
    const snapshot: Snapshot = { stability, url: safeUrl(location.href), title: document.title.slice(0, 300), text: collected.slice(0, 6000), controls, links: links.slice(0, 300), findings, limitations, viewport, scroll, layoutComplete, layoutRules };
    return { ok: true, value: snapshot };
  } catch {
    return { ok: false, reason: 'DOM probe failed: invalid CSS, unsupported surface, or changing document' };
  }
}

export interface ApiProbeInput {
  url: string;
  method: string;
  body?: unknown;
  token?: { storage: 'localStorage' | 'sessionStorage'; key: string; jsonPath?: string; header: string; prefix: string };
  timeoutMs: number;
}

/** Does not expose evaluation, storage data, request headers or raw fetch errors. */
export async function apiProbe(input: ApiProbeInput): Promise<ProbeResult<{ status: number; body: unknown }>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const url = new URL(input.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== location.origin || url.username || url.password) return { ok: false, reason: 'API requests must be same-origin HTTP(S) without URL credentials' };
    const headers = new Headers();
    if (input.token) {
      const config = input.token;
      if (!['localStorage', 'sessionStorage'].includes(config.storage) || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(config.header)) return { ok: false, reason: 'Invalid API token configuration' };
      const stored = window[config.storage].getItem(config.key);
      if (stored === null) return { ok: false, reason: 'Configured API token is missing' };
      let token: unknown = stored;
      if (config.jsonPath) {
        token = JSON.parse(stored) as unknown;
        const parts = config.jsonPath.replace(/^\$\.?/, '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
        for (const key of parts) {
          if (['__proto__', 'constructor', 'prototype'].includes(key) || token === null || typeof token !== 'object' || !Object.hasOwn(token, key)) return { ok: false, reason: 'Configured API token path is missing' };
          token = (token as Record<string, unknown>)[key];
        }
      }
      if (typeof token !== 'string' || !token.length) return { ok: false, reason: 'Configured API token must be a nonempty string' };
      headers.set(config.header, `${config.prefix}${token}`);
    }
    let body: string | undefined;
    if (input.body !== undefined) { body = JSON.stringify(input.body); headers.set('Content-Type', 'application/json'); }
    const response = await fetch(url.href, { method: input.method, headers, body, credentials: 'include', mode: 'same-origin', redirect: 'error', signal: controller.signal });
    const maximum = 1024 * 1024;
    const reader = response.body?.getReader();
    if (Number(response.headers.get('content-length')) > maximum) { await reader?.cancel(); return { ok: false, reason: 'API response exceeds the 1 MiB limit; no partial response returned' }; }
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > maximum) { await reader.cancel(); return { ok: false, reason: 'API response exceeds the 1 MiB limit; no partial response returned' }; }
          chunks.push(next.value);
        }
      } finally { reader.releaseLock(); }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const json = /(?:application\/json|[^;\s]+\+json)(?:;|$)/i.test(response.headers.get('content-type') ?? '');
    if (json && text.length) {
      try { return { ok: true, value: { status: response.status, body: JSON.parse(text) as unknown } }; }
      catch { return { ok: false, reason: 'API response is not complete valid JSON' }; }
    }
    return { ok: true, value: { status: response.status, body: text.length ? text : null } };
  } catch {
    return { ok: false, reason: controller.signal.aborted ? 'API request timed out' : 'API fetch, token decoding, or response decoding failed (details omitted)' };
  } finally { clearTimeout(timer); }
}
