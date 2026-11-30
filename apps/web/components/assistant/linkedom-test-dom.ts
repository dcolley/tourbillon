/**
 * #373: a window for render tests. react-dom reads `window` once, at import, so call
 * `bootLinkedom` before importing `react-dom/client` or any module that imports it.
 * `restore` puts the process back to a window-less server.
 */
import { parseHTML } from 'linkedom';

/** linkedom's window carries the DOM constructors the browser exposes as globals. */
export interface LinkedomWindow extends Window {
  HTMLElement: typeof HTMLElement;
  Element: typeof Element;
  Node: typeof Node;
  Document: typeof Document;
  HTMLTextAreaElement: typeof HTMLTextAreaElement;
  MutationObserver: typeof MutationObserver;
  Event: typeof Event;
  KeyboardEvent: typeof KeyboardEvent;
  MouseEvent: typeof MouseEvent;
  FocusEvent: typeof FocusEvent;
}

const GLOBAL_KEYS = [
  'window',
  'document',
  'HTMLElement',
  'Element',
  'Node',
  'Document',
  'HTMLTextAreaElement',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

/**
 * linkedom has Event and InputEvent, not the pointer / key constructors. Base UI's menu
 * does `event instanceof window.KeyboardEvent`, which throws when that constructor is missing.
 */
function installDomEvents(dom: LinkedomWindow) {
  class KeyboardEvent extends dom.Event {
    key: string;
    code: string;
    shiftKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    isComposing: boolean;
    constructor(type: string, init: KeyboardEventInit = {}) {
      super(type, init);
      this.key = init.key ?? '';
      this.code = init.code ?? '';
      this.shiftKey = Boolean(init.shiftKey);
      this.ctrlKey = Boolean(init.ctrlKey);
      this.metaKey = Boolean(init.metaKey);
      this.altKey = Boolean(init.altKey);
      this.isComposing = Boolean(init.isComposing);
    }
  }
  class MouseEvent extends dom.Event {
    button: number;
    buttons: number;
    clientX: number;
    clientY: number;
    constructor(type: string, init: MouseEventInit = {}) {
      super(type, init);
      this.button = init.button ?? 0;
      this.buttons = init.buttons ?? 1;
      this.clientX = init.clientX ?? 0;
      this.clientY = init.clientY ?? 0;
    }
  }
  class FocusEvent extends dom.Event {}
  dom.KeyboardEvent = KeyboardEvent as unknown as typeof globalThis.KeyboardEvent;
  dom.MouseEvent = MouseEvent as unknown as typeof globalThis.MouseEvent;
  dom.FocusEvent = FocusEvent as unknown as typeof globalThis.FocusEvent;
}

export interface LinkedomBoot {
  dom: LinkedomWindow;
  host: HTMLElement;
  createRoot: typeof import('react-dom/client').createRoot;
  restore: () => Promise<void>;
}

export async function bootLinkedom(): Promise<LinkedomBoot> {
  const parsed = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const dom = parsed.window as unknown as LinkedomWindow;
  const previous: Record<string, unknown> = {};
  const g = globalThis as Record<string, unknown>;
  for (const key of GLOBAL_KEYS) previous[key] = g[key];
  g.window = dom;
  g.document = dom.document;
  g.HTMLElement = dom.HTMLElement;
  g.Element = dom.Element;
  g.Node = dom.Node;
  g.Document = dom.Document;
  g.HTMLTextAreaElement = dom.HTMLTextAreaElement;
  g.MutationObserver = dom.MutationObserver;
  // react-dom decides onChange support (`isInputEventSupported`) once, at import, from `oninput`.
  if (!('oninput' in dom.document)) (dom.document as unknown as { oninput: null }).oninput = null;
  const style = { getPropertyValue: () => '' };
  g.getComputedStyle = () => style;
  const raf = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  g.requestAnimationFrame = raf;
  g.cancelAnimationFrame = (id: number) => clearTimeout(id);
  dom.requestAnimationFrame = raf;
  dom.cancelAnimationFrame = (id: number) => clearTimeout(id);
  installDomEvents(dom);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import('react-dom/client');
  return {
    dom,
    host: dom.document.getElementById('root') as unknown as HTMLElement,
    createRoot,
    async restore() {
      await new Promise((resolve) => setTimeout(resolve, 50));
      for (const key of GLOBAL_KEYS) {
        if (previous[key] === undefined) delete g[key];
        else g[key] = previous[key];
      }
      delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    },
  };
}
