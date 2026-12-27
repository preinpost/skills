/** Encode a gray image as one baseline H.264 IDR frame of raw (I_PCM) macroblocks. Dimensions are multiples of 16. */
export function encodePcmKeyframe(width: number, height: number, lumaAt: (x: number, y: number) => number): Buffer {
  class Bits {
    readonly bytes: number[] = [];
    private count = 0;
    u(n: number, value: number): this {
      for (let i = n - 1; i >= 0; i--) {
        if (this.count % 8 === 0) this.bytes.push(0);
        this.bytes[this.bytes.length - 1] |= ((value >> i) & 1) << (7 - (this.count % 8));
        this.count++;
      }
      return this;
    }
    ue(value: number): this {
      const len = 32 - Math.clz32(value + 1);
      return this.u(len - 1, 0).u(len, value + 1);
    }
    align(): this {
      while (this.count % 8 !== 0) this.u(1, 0);
      return this;
    }
  }
  const mbW = width / 16;
  const mbH = height / 16;
  const sps = new Bits().u(8, 0x67).u(8, 66).u(8, 0xc0).u(8, 30);
  sps.ue(0).ue(0).ue(2).ue(1).u(1, 0).ue(mbW - 1).ue(mbH - 1).u(1, 1).u(1, 1).u(1, 0).u(1, 0).u(1, 1).align();
  const pps = new Bits().u(8, 0x68);
  pps.ue(0).ue(0).u(2, 0).ue(0).ue(0).ue(0).u(3, 0).ue(0).ue(0).ue(0).u(1, 1).u(2, 0).u(1, 1).align();
  const idr = new Bits().u(8, 0x65);
  idr.ue(0).ue(7).ue(0).u(4, 0).ue(0).u(2, 0).ue(0).ue(1);
  for (let mb = 0; mb < mbW * mbH; mb++) {
    const x0 = (mb % mbW) * 16;
    const y0 = Math.floor(mb / mbW) * 16;
    idr.ue(25).align();
    for (let i = 0; i < 256; i++) idr.u(8, lumaAt(x0 + (i % 16), y0 + (i >> 4)));
    for (let i = 0; i < 128; i++) idr.u(8, 128);
  }
  idr.u(1, 1).align();
  return Buffer.concat([sps, pps, idr].flatMap((b) => [Buffer.from([0, 0, 0, 1]), Buffer.from(b.bytes)]));
}
