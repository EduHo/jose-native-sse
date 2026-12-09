import type { StorageAdapter } from './types';

/**
 * Writes the last event ID to storage without one write per event.
 *
 * A busy stream can carry hundreds of IDs a second; writing each one to
 * AsyncStorage queues that many disk writes on the bridge. Instead:
 *
 *  - the first ID after a quiet period is written at once (leading edge);
 *  - later IDs within `intervalMs` collapse into one trailing write of the
 *    newest value;
 *  - at most one write is in flight, so an older value can never land after
 *    a newer one, whatever the adapter's own ordering;
 *  - `flush()` writes the pending value now (used on close, pause, errors).
 *
 * `intervalMs <= 0` writes every new ID, still serialised.
 */
export class LastEventIdPersister {
  private _pending: string | null = null;
  private _written: string | null = null;
  private _inFlight = false;
  private _flushRequested = false;
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _lastWriteAt = -Infinity;

  constructor(
    private readonly _adapter: StorageAdapter,
    private readonly _key: string,
    private readonly _intervalMs: number,
  ) {}

  /** Record a new ID; it is written now or within `intervalMs`. */
  set(id: string): void {
    this._pending = id === this._written && !this._inFlight ? null : id;
    if (this._pending !== null) this._schedule();
  }

  /** Write any pending ID now, ignoring the interval. */
  flush(): void {
    this._clearTimer();
    if (this._pending === null) return;
    if (this._inFlight) {
      this._flushRequested = true;
      return;
    }
    this._write();
  }

  private _schedule(): void {
    if (this._timer !== null || this._inFlight) return;
    const wait = this._lastWriteAt + this._intervalMs - Date.now();
    if (wait <= 0) {
      this._write();
    } else {
      this._timer = setTimeout(() => {
        this._timer = null;
        if (this._pending !== null) this._write();
      }, wait);
    }
  }

  private _write(): void {
    const value = this._pending;
    if (value === null) return;
    this._pending = null;
    this._inFlight = true;
    this._lastWriteAt = Date.now();

    const done = (ok: boolean): void => {
      this._inFlight = false;
      if (ok) this._written = value;
      if (this._pending === this._written) this._pending = null;
      if (this._pending === null) {
        this._flushRequested = false;
        return;
      }
      if (this._flushRequested) {
        this._flushRequested = false;
        this._write();
      } else {
        this._schedule();
      }
    };

    let p: Promise<void>;
    try {
      p = this._adapter.setItem(this._key, value);
    } catch {
      p = Promise.reject();
    }
    p.then(() => done(true), () => done(false));
  }

  private _clearTimer(): void {
    if (this._timer !== null) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }
}
