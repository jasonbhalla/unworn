/** A small scrolling chart of one value on a logarithmic scale. */

const MIN = 0.1;
const MAX = 1000;
const GRID = [1, 10, 100];

export class Chart {
  private readonly values: Float32Array;
  private head = 0;
  private count = 0;
  private readonly ctx: CanvasRenderingContext2D;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    samples = 480,
  ) {
    this.values = new Float32Array(samples);
    this.ctx = canvas.getContext('2d')!;
  }

  push(value: number): void {
    this.values[this.head] = value;
    this.head = (this.head + 1) % this.values.length;
    this.count = Math.min(this.count + 1, this.values.length);
  }

  private y(value: number, height: number): number {
    const f = Math.log(Math.min(Math.max(value, MIN), MAX) / MIN) / Math.log(MAX / MIN);
    return height - 2 - f * (height - 4);
  }

  draw(color: string): void {
    const { canvas, ctx } = this;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(canvas.clientWidth * dpr),
      h = Math.round(canvas.clientHeight * dpr);
    if (w === 0 || h === 0) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.clearRect(0, 0, w, h);

    ctx.font = `${10 * dpr}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;
    for (const g of GRID) {
      const y = Math.round(this.y(g, h)) + 0.5;
      ctx.strokeStyle = 'rgba(255,255,255,0.09)';
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      ctx.fillStyle = 'rgba(151,163,176,0.9)';
      ctx.fillText(`${g}′`, 2, y - 6 * dpr);
    }

    const n = this.count;
    if (n < 2) return;
    const total = this.values.length;
    const step = w / (total - 1);
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const v = this.values[(this.head - n + i + total * 2) % total];
      const x = (total - n + i) * step;
      const y = this.y(v, h);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5 * dpr;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.lineTo(w, h);
    ctx.lineTo((total - n) * step, h);
    ctx.closePath();
    ctx.globalAlpha = 0.14;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 1;
  }
}
