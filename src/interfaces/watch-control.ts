import { StringDecoder } from "node:string_decoder";
import { TuiLensError } from "../core/errors.js";
import { MAX_INPUT_BYTES } from "../core/limits.js";
import { isWatchDisconnect } from "../transport/client.js";

const MAX_CHUNKS = 512;
const STARTUP_BYTES = 64 * 1024;
const START = "\x1b[200~";
const END = "\x1b[201~";
type SendInput = (data: string) => Promise<unknown>;

function delimiterTail(data: string, delimiter: string): string {
  const offset = data.lastIndexOf("\x1b");
  if (offset < 0) return "";
  const tail = data.slice(offset);
  return delimiter.startsWith(tail) ? tail : "";
}

/** Only the first online attach buffers keys. A new subscription starts with an empty queue. */
export class WatchControl {
  private decoder = new StringDecoder("utf8");
  private starting = true;
  private send: SendInput | undefined;
  private modesKnown = false;
  private queue: string[] = [];
  private bytes = 0;
  private sending = false;
  private paste: string | undefined;
  private discardPaste = false;
  private prefix = "";
  private discardPrefix = false;
  private consumedPrefix = 0;
  private prefixTimer: NodeJS.Timeout | undefined;
  private skipContinuation = false;

  constructor(private readonly stop: (error?: TuiLensError) => void) {}

  attach(send: SendInput, bracketedPaste: boolean | undefined): void {
    // A paste beginning before mode discovery remains untrusted even if its opener was split.
    if (!this.modesKnown && this.prefix) this.discardPrefix = true;
    this.starting = false;
    this.modesKnown = typeof bracketedPaste === "boolean";
    this.send = send;
    void this.drain();
  }

  disconnect(): void {
    this.starting = false;
    this.send = undefined;
    this.modesKnown = false;
    this.queue.length = 0;
    this.bytes = 0;
    this.decoder = new StringDecoder("utf8");
    this.skipContinuation = true;
    clearTimeout(this.prefixTimer);
    this.discardPrefix = !!this.prefix;
    this.consumedPrefix = this.prefix.length;
    // Retain only delimiter state so the tail of an interrupted paste cannot become fresh input.
    if (this.paste !== undefined) {
      this.discardPaste = true;
      this.paste = delimiterTail(this.paste, END);
    }
  }

  readonly read = (chunk: Buffer | string): void => {
    if (chunk.includes("\x03")) {
      this.disconnect();
      this.stop();
      return;
    }
    if (typeof chunk === "string") this.parse(chunk);
    else if (!this.starting && !this.send) this.parse(chunk.toString("latin1"));
    else {
      let offset = 0;
      if (this.skipContinuation) {
        while (offset < chunk.length && (chunk[offset]! & 0xc0) === 0x80) offset++;
        if (offset === chunk.length) return;
        this.skipContinuation = false;
      }
      this.parse(this.decoder.write(chunk.subarray(offset)));
    }
  };

  private parse(chunk: string): void {
    if (!chunk) return;
    clearTimeout(this.prefixTimer);
    let rest = this.prefix + chunk;
    if (this.prefix && START.startsWith(rest) && rest !== START) {
      this.prefix = rest;
      if (!this.starting && !this.send) this.consumedPrefix = rest.length;
      return;
    }
    // A split arrow (or other CSI) is still a key. Skip only bytes already sent or read offline.
    let interrupted = this.discardPrefix && rest.startsWith(START);
    if (!interrupted) rest = rest.slice(this.consumedPrefix);
    this.prefix = "";
    this.discardPrefix = false;
    this.consumedPrefix = 0;
    while (rest) {
      if (this.paste !== undefined) {
        const combined = this.paste + rest;
        const end = combined.indexOf(END);
        if (end < 0) {
          this.paste = this.discardPaste ? delimiterTail(combined, END) : combined;
          if (Buffer.byteLength(this.paste) > MAX_INPUT_BYTES) this.overflow();
          return;
        }
        if (!this.discardPaste) this.enqueue(START + combined.slice(0, end) + END);
        this.paste = undefined;
        this.discardPaste = false;
        rest = combined.slice(end + END.length);
        continue;
      }
      const start = rest.indexOf(START);
      if (start >= 0) {
        this.enqueue(rest.slice(0, start));
        this.paste = "";
        this.discardPaste = interrupted || !this.modesKnown;
        interrupted = false;
        rest = rest.slice(start + START.length);
        continue;
      }
      // A split paste delimiter must not escape as raw input. Allow a standalone Esc key.
      this.prefix = delimiterTail(rest, START);
      if (this.prefix) {
        rest = rest.slice(0, -this.prefix.length);
        this.discardPrefix = !this.starting && !this.send;
        if (this.discardPrefix) this.consumedPrefix = this.prefix.length;
        else if (this.prefix === "\x1b") {
          this.prefixTimer = setTimeout(() => {
            // Esc is also a standalone key. Remember it as a possible delimiter, but never send it twice.
            this.consumedPrefix = 1;
            this.discardPrefix = true;
            this.enqueue(this.prefix);
          }, 30);
        }
      }
      this.enqueue(rest);
      return;
    }
  }

  private overflow(): void {
    this.disconnect();
    this.stop(new TuiLensError("REQUEST_LIMIT", "watch 输入队列已满", undefined, "Watch input queue full."));
  }

  private enqueue(data: string): void {
    if (!data || (!this.starting && !this.send)) return;
    if (!this.modesKnown && data.length > 1 && /[\r\n]/u.test(data)) return;
    const bytes = Buffer.byteLength(data);
    if (this.queue.length >= MAX_CHUNKS || this.bytes + bytes > (this.starting ? STARTUP_BYTES : MAX_INPUT_BYTES)) {
      this.overflow();
      return;
    }
    this.queue.push(data);
    this.bytes += bytes;
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.sending || !this.send) return;
    const send = this.send;
    this.sending = true;
    try {
      while (this.send === send && this.queue.length) {
        const data = this.queue.shift()!;
        this.bytes -= Buffer.byteLength(data);
        await send(data);
      }
    } catch (error) {
      if (this.send !== send) return;
      this.disconnect();
      // The watch owns transport recovery. Never echo rejected input or retry an uncertain write.
      if (!isWatchDisconnect(error)) {
        this.stop(new TuiLensError("INPUT_FAILED", "watch 输入失败", undefined, "Watch input failed."));
      }
    } finally {
      this.sending = false;
      if (this.queue.length) void this.drain();
    }
  }
}
