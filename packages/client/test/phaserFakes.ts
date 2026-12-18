// Minimal stand-ins for the Phaser objects the scenes touch, so scene methods
// can run under vitest without a canvas. Every unknown method is chainable and
// recorded; a few setters also mirror their value onto the fake for assertions.

export interface FakeCall {
  method: string;
  args: unknown[];
}

export interface FakeObject {
  readonly calls: FakeCall[];
  [key: string]: unknown;
}

const MIRRORED: Record<string, string> = {
  setText: 'text',
  setVisible: 'visible',
  setColor: 'color',
  setTint: 'tint',
  setRotation: 'rotation',
};

function mirror(target: Record<string, unknown>, method: string, args: unknown[]): void {
  if (method in MIRRORED) target[MIRRORED[method]] = args[0];
  else if (method === 'setPosition') Object.assign(target, { x: args[0], y: args[1] });
  else if (method === 'clearTint') target.tint = undefined;
  else if (method === 'destroy') target.destroyed = true;
}

export function fakeObject(props: Record<string, unknown> = {}): FakeObject {
  const state: Record<string, unknown> = { calls: [], ...props };
  const proxy = new Proxy(state, {
    get(target, key) {
      if (typeof key === 'symbol') return undefined;
      if (key in target) return target[key];
      if (key === 'then') return undefined; // not a thenable
      return (...args: unknown[]) => {
        (target.calls as FakeCall[]).push({ method: key, args });
        mirror(target, key, args);
        return proxy;
      };
    },
  });
  return proxy as FakeObject;
}

/** Names of the methods called on a fake, in order. */
export const methodsCalled = (o: FakeObject): string[] => o.calls.map((c) => c.method);

/** `scene.add` stand-in: every factory call returns a fresh fake, remembered in `created`. */
export function fakeFactory(created: FakeObject[] = []): { add: FakeObject; created: FakeObject[] } {
  const add = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key === 'symbol') return undefined;
        return (...args: unknown[]) => {
          const props: Record<string, unknown> = { factory: key, args };
          if (key === 'text') props.text = args[2];
          if (key === 'circle') props.fillColor = args[3];
          const o = fakeObject(props);
          created.push(o);
          return o;
        };
      },
    },
  );
  return { add: add as FakeObject, created };
}

/**
 * A stable stand-in that forwards every access to the object last passed to `set`.
 * Lets a shared harness export a `const` that tests use as if it were a fresh object per test.
 */
export function liveRef<T extends object>(): { ref: T; set: (value: T) => void } {
  let current = {} as T;
  const ref = new Proxy({} as T, {
    get: (_t, key) => Reflect.get(current, key, current),
    set: (_t, key, value) => Reflect.set(current, key, value, current),
    has: (_t, key) => Reflect.has(current, key),
    deleteProperty: (_t, key) => Reflect.deleteProperty(current, key),
    defineProperty: (_t, key, desc) => Reflect.defineProperty(current, key, desc),
    getOwnPropertyDescriptor: (_t, key) => {
      const desc = Reflect.getOwnPropertyDescriptor(current, key);
      // A proxy may not report a property as non-configurable unless its target has it too.
      return desc && { ...desc, configurable: true };
    },
    ownKeys: () => Reflect.ownKeys(current),
    getPrototypeOf: () => Reflect.getPrototypeOf(current),
  });
  return {
    ref,
    set: (value) => {
      current = value;
    },
  };
}

type Handler = (...args: unknown[]) => void;

/** Tiny event emitter matching the on/once/off/emit(context) shape scenes use. */
export class FakeEmitter {
  readonly emitted: { event: string; args: unknown[] }[] = [];
  private readonly handlers = new Map<string, { fn: Handler; ctx: unknown }[]>();

  on(event: string, fn: Handler, ctx?: unknown): this {
    const list = this.handlers.get(event) ?? [];
    list.push({ fn, ctx });
    this.handlers.set(event, list);
    return this;
  }

  once(event: string, fn: Handler, ctx?: unknown): this {
    return this.on(event, fn, ctx);
  }

  off(event: string, fn: Handler): this {
    this.handlers.set(
      event,
      (this.handlers.get(event) ?? []).filter((h) => h.fn !== fn),
    );
    return this;
  }

  emit(event: string, ...args: unknown[]): boolean {
    this.emitted.push({ event, args });
    for (const { fn, ctx } of this.handlers.get(event) ?? []) fn.apply(ctx, args);
    return true;
  }

  /** Payloads of every emit of `event`, oldest first. */
  payloads(event: string): unknown[][] {
    return this.emitted.filter((e) => e.event === event).map((e) => e.args);
  }
}
