/** What stands in for the part of a text that was left out. */
function gap(chars: number): string {
  return `\n[... ${String(chars)} characters omitted here ...]\n`;
}

/** Cut without splitting a surrogate pair. */
function boundary(text: string, at: number): number {
  return at > 0 && at < text.length && /[\uD800-\uDBFF]/.test(text[at - 1]!) ? at - 1 : at;
}

/**
 * Shorten a text to about `max` characters by leaving out its middle. The beginning says what a
 * thing is and the end says how it turned out — a failing build's error is its last lines — so
 * neither can be the part that goes.
 */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const headEnd = boundary(text, Math.ceil(max / 2));
  const tailStart = boundary(text, text.length - Math.floor(max / 2));
  return text.slice(0, headEnd) + gap(tailStart - headEnd) + text.slice(tailStart);
}

/** `clipMiddle` for text that arrives in pieces, without holding all of it. */
export class MiddleClipper {
  private readonly headMax: number;
  private readonly tailMax: number;
  private head = "";
  private tail = "";
  private total = 0;

  constructor(max: number) {
    this.headMax = Math.ceil(max / 2);
    this.tailMax = Math.floor(max / 2);
  }

  /** Characters taken in, whether or not they are kept. */
  get length(): number {
    return this.total;
  }

  get clipped(): boolean {
    return this.total > this.headMax + this.tailMax;
  }

  write(piece: string): void {
    // Whatever the head has no room for goes to the tail, and from then on everything does.
    const taken = this.total > this.head.length ? 0 : boundary(piece, Math.min(piece.length, this.headMax - this.head.length));
    this.head += piece.slice(0, taken);
    this.tail += piece.slice(taken);
    this.total += piece.length;
    // Trimmed now and then rather than on every write, which would copy it each time.
    if (this.tail.length > this.tailMax * 2 + 1) this.tail = this.tail.slice(-(this.tailMax + 1));
  }

  toString(): string {
    if (!this.clipped) return this.head + this.tail;
    const tail = this.tail.slice(boundary(this.tail, this.tail.length - this.tailMax));
    return this.head + gap(this.total - this.head.length - tail.length) + tail;
  }
}
