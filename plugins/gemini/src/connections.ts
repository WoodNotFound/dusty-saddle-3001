/** A connection that never came to be set up is tried again after this. */
const PAUSE_MS = 1000;
/** How long a new connection may take until it is set up. */
const SETUP_MS = 5000;
/** How long the person may be left in silence, whatever is tried. */
const GAP_MS = 15_000;
/** The longest call needs two or three. A vendor that ends each one at once
 * is not asked forever. */
const MOST_CHANGES = 6;

interface Owner {
  /** The connection is gone. False: the session cannot go on in another. */
  resume(): boolean;
  /** The last word before the end is passed on. */
  ended(code: number): Promise<void>;
}

/**
 * One socket for `callSocket`, over as many connections as the call takes: the
 * vendor ends a connection sooner than a call. Each `open` is a new connection
 * that wants its setup. What is sent between two of them is dropped, as old
 * sound must not arrive late.
 */
export class Connections extends EventTarget {
  binaryType = "arraybuffer";
  readyState = 0;
  #socket?: WebSocket;
  #settled = false;
  #changes = 0;
  #timer?: ReturnType<typeof setTimeout>;
  #gap?: ReturnType<typeof setTimeout>;

  constructor(
    readonly connect: () => WebSocket,
    readonly owner: Owner,
  ) {
    super();
    this.#open();
  }
  get bufferedAmount() {
    return this.#socket?.bufferedAmount ?? 0;
  }
  send(data: string) {
    if (this.#socket?.readyState === 1) this.#socket.send(data);
  }
  /** The vendor took the setup of this connection. */
  settled() {
    clearTimeout(this.#timer);
    clearTimeout(this.#gap);
    this.#gap = undefined;
    this.#settled = true;
  }
  /** Leaves this connection for a new one before the vendor ends it. The old
   * one goes first: a session may not be in two at once. */
  renew() {
    this.#lost(1000);
  }
  close() {
    this.readyState = 3;
    clearTimeout(this.#gap);
    this.#drop();
  }

  #drop() {
    clearTimeout(this.#timer);
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close();
  }
  #open() {
    const socket = this.connect();
    this.#socket = socket;
    this.#settled = false;
    socket.binaryType = "arraybuffer";
    const on = <K extends keyof WebSocketEventMap>(
      type: K,
      heard: (event: WebSocketEventMap[K]) => void,
    ) =>
      socket.addEventListener(type, (event) => {
        if (socket === this.#socket) heard(event);
      });
    on("open", () => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
    on("message", ({ data }) => this.dispatchEvent(new MessageEvent("message", { data })));
    on("error", (event) => {
      if (this.#changes || this.#settled) return this.#lost(1006);
      const message = "message" in event ? event.message : "";
      this.dispatchEvent(Object.assign(new Event("error"), { message }));
    });
    on("close", ({ code, reason }) => this.#lost(code, reason));
  }
  #lost(code: number, reason = "") {
    const pause = this.#settled ? 0 : PAUSE_MS;
    this.#drop();
    if (this.#changes >= MOST_CHANGES || !this.owner.resume()) return this.#over(code, reason);
    this.#gap ??= setTimeout(() => {
      this.#drop();
      this.#over(1006);
    }, GAP_MS);
    this.#changes++;
    this.#settled = false;
    this.#timer = setTimeout(() => {
      this.#timer = setTimeout(() => this.#lost(1006), SETUP_MS);
      try {
        this.#open();
      } catch {
        this.#lost(1006);
      }
    }, pause);
  }
  #over(code: number, reason = "") {
    clearTimeout(this.#gap);
    void this.owner.ended(code).then(() => {
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
    });
  }
}
