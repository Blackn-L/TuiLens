import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { PNG } from "pngjs";
import { createBrowserEngine } from "../src/engine/browser-engine.js";

const ESC = "\x1b";
const apc = (data: string) => `${ESC}_G${data}${ESC}\\`;
const redSixel = `${ESC}Pq"1;1;16;12#1;2;100;0;0#1!16~-!16~${ESC}\\`;
function bitmap(r: number, g: number, b: number, height = 16): string {
  const png = new PNG({ width: 16, height });
  for (let i = 0; i < png.data.length; i += 4) png.data.set([r, g, b, 255], i);
  return PNG.sync.write(png).toString("base64");
}
/** 左半红、右半蓝的 16x16 PNG，用于验证源矩形裁剪。 */
function splitBitmap(): string {
  const png = new PNG({ width: 16, height: 16 });
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      png.data.set(x < 8 ? [255, 0, 0, 255] : [0, 0, 255, 255], (y * 16 + x) * 4);
    }
  }
  return PNG.sync.write(png).toString("base64");
}
const zlib = (data: Buffer): string => deflateSync(data).toString("base64");
function count(png: Buffer, color: [number, number, number]): number {
  const decoded = PNG.sync.read(png);
  let pixels = 0;
  for (let i = 0; i < decoded.data.length; i += 4) {
    if (decoded.data[i] === color[0] && decoded.data[i + 1] === color[1] && decoded.data[i + 2] === color[2])
      pixels += 1;
  }
  return pixels;
}
function chunk(type: string, bytes: Buffer): Buffer {
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length, 0);
  result.write(type, 4, "ascii");
  bytes.copy(result, 8);
  let crc = 0xffffffff;
  for (const byte of result.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

test("SIXEL 只在启用时声明能力，首图与擦除均进入截图", { timeout: 30000 }, async () => {
  const responses: string[] = [];
  const off = await createBrowserEngine({ cols: 20, rows: 8, onData: (data) => responses.push(data) });
  try {
    await off.write(`${ESC}[c${ESC}[?25l` + redSixel);
    assert.equal(
      responses.some((data) => data.startsWith(`${ESC}[?`) && data.split(";").includes("4")),
      false
    );
    assert.equal(count((await off.screenshot()).png, [255, 0, 0]), 0);
  } finally {
    await off.close();
  }
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true },
    onData: (data) => responses.push(data),
  });
  try {
    await engine.write(`${ESC}[c${ESC}[?25l${ESC}[2;3H` + redSixel);
    assert.ok(
      responses.some((data) => /^\x1b\[\?[^c]*;4(?:;|c)/.test(data)),
      "启用 SIXEL 后应声明 DA1 属性 4"
    );
    const image = await engine.screenshot();
    assert.equal(count(image.png, [255, 0, 0]), 192);
    await mkdir("artifacts/images", { recursive: true });
    await writeFile("artifacts/images/sixel.png", image.png);
    await engine.write(`${ESC}[2J${ESC}[H`);
    assert.equal(count((await engine.screenshot()).png, [255, 0, 0]), 0);
  } finally {
    await engine.close();
  }
});

test("WebGL renderer 与 SIXEL 图片层共存", { timeout: 30000 }, async () => {
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    renderer: "webgl",
    graphics: { sixel: true },
    onData() {},
  });
  try {
    await engine.write(`${ESC}[?25l${ESC}[2;3H` + redSixel);
    const image = await engine.screenshot();
    assert.equal(engine.renderer, "webgl");
    assert.equal(count(image.png, [255, 0, 0]), 192);
  } finally {
    await engine.close();
  }
});

test("Kitty PNG 内联分块传输、替换和删除不依赖额外观察轮次", { timeout: 30000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData: (data) => responses.push(data),
  });
  try {
    await engine.write(`${ESC}[?25l${ESC}[2;3H`);
    const red = bitmap(255, 0, 0);
    await engine.write(apc(`a=T,f=100,i=7,C=1,c=2,r=2,m=1;${red.slice(0, 40)}`));
    await engine.write(apc(`m=0;${red.slice(40)}`));
    assert.ok(responses.includes(apc("i=7;OK")));
    assert.ok(count((await engine.screenshot()).png, [255, 0, 0]) > 150);
    await engine.write(apc(`a=t,f=100,i=7;${bitmap(0, 255, 0)}`));
    const replacement = await engine.screenshot();
    assert.equal(count(replacement.png, [255, 0, 0]), 0);
    assert.ok(count(replacement.png, [0, 255, 0]) > 150);
    await engine.write(apc("a=d,d=I,i=7"));
    assert.equal(count((await engine.screenshot()).png, [0, 255, 0]), 0);
    await engine.write(apc("a=q,i=8,f=24,s=1,v=1;/wAA"));
    assert.ok(responses.includes(apc("i=8;OK")));
    await engine.write(apc("a=q,i=9,f=32,s=4096,v=4096;AAAA"));
    assert.ok(responses.some((response) => response.includes("i=9;E2BIG")));
  } finally {
    await engine.close();
  }
});

test("Kitty 虚拟占位符跟随正文覆盖、滚动、resize 和清屏", { timeout: 30000 }, async () => {
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData() {},
  });
  try {
    await engine.write(`${ESC}[?25l`);
    const sequence = apc(`a=T,f=100,i=42,U=1,c=2,r=2,q=2;${bitmap(255, 0, 0, 32)}`);
    // APC 的前缀、载荷和结束符都可能跨 PTY 数据块。
    await engine.write(sequence.slice(0, 1));
    await engine.write(sequence.slice(1, -1));
    await engine.write(sequence.slice(-1));
    const p = String.fromCodePoint(0x10eeee);
    await engine.write(
      `${ESC}[2;3H${ESC}[38;5;42m${p}\u0305\u0305${p}\u0305\u030d${ESC}[3;3H${p}\u030d\u0305${p}\u030d\u030d${ESC}[0m`
    );
    const first = await engine.screenshot();
    const firstPixels = count(first.png, [255, 0, 0]);
    assert.ok(firstPixels > 500, "占位符应绘制两个字符行的真实图像像素");
    assert.equal(count(first.png, [0, 215, 135]), 0, "占位符不能残留前景色缺字框");
    await mkdir("artifacts/images", { recursive: true });
    await writeFile("artifacts/images/kitty-virtual.png", first.png);
    await engine.write(`${ESC}[2;3HX`);
    assert.ok(count((await engine.screenshot()).png, [255, 0, 0]) < firstPixels, "正文覆盖占位符必须遮挡图块");
    await engine.resize(30, 10);
    assert.ok(count((await engine.screenshot()).png, [255, 0, 0]) > 0);
    await engine.write(`${ESC}[S`);
    assert.ok(count((await engine.screenshot()).png, [255, 0, 0]) > 0);
    await engine.write(`${ESC}[2J`);
    assert.equal(count((await engine.screenshot()).png, [255, 0, 0]), 0);
  } finally {
    await engine.close();
  }
});

test("Kitty 图像数量有上限，拒绝外部介质和不支持的放置", { timeout: 30000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({
    cols: 8,
    rows: 4,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData: (data) => responses.push(data),
  });
  try {
    await engine.write(
      Array.from({ length: 129 }, (_, index) => apc(`a=t,f=24,s=1,v=1,i=${index + 1},q=2;/wAA`)).join("")
    );
    await engine.write(apc("a=p,i=1,C=1"));
    assert.ok(
      responses.some((data) => data.includes("i=1;ENOENT")),
      "最旧图像应已逐出缓存"
    );
    await engine.write(apc("a=q,i=999,t=f,f=100;L2ZpbGU="));
    assert.ok(responses.some((data) => data.includes("i=999;ENOTSUP:transmission medium")));
    await engine.write(apc("a=p,i=129,U=1,c=1,r=1,p=3"));
    assert.ok(responses.some((data) => data.includes("p=3;ENOTSUP:virtual placement id")));
    await engine.write(apc("a=d,d=A"));
    await engine.write(apc("a=p,i=129,C=1"));
    assert.ok(responses.some((data) => data.includes("i=129;ENOENT")));
  } finally {
    await engine.close();
  }
});

test("Kitty 超长 APC 抛错后复位解析状态，后续写入仍正常", { timeout: 30000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { kitty: true },
    onData: (data) => responses.push(data),
  });
  try {
    // 单条 APC 控制序列超过 8 MiB + 4096 上限：必须抛错，且不能把解析器留在 APC 模式。
    const oversized = `${ESC}_Ga=t,f=24,s=1,v=1,i=200;${"A".repeat(8 * 1024 * 1024 + 4097)}`;
    await assert.rejects(engine.write(oversized), /8 MiB/u);
    // 若未复位，这次 write 会被当作仍在 APC 内吞掉，永远收不到 OK 响应。
    await engine.write(apc(`a=q,f=100,i=201;${bitmap(255, 0, 0)}`));
    assert.ok(
      responses.some((data) => data.includes("i=201;OK")),
      "抛错后解析器必须回到 text 模式"
    );
  } finally {
    await engine.close();
  }
});

test("Kitty 放置面积预算包含视口外格子，删除释放预算", { timeout: 30000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData: (data) => responses.push(data),
  });
  try {
    await engine.write(apc("a=t,f=24,s=1,v=1,i=41,q=2;/wAA"));
    await engine.write(apc("a=p,i=41,p=1,c=500,r=250,C=1"));
    assert.ok(responses.at(-1)?.includes("ENOSPC:placement cell limit"));
    await engine.write(apc("a=p,i=41,p=1,c=256,r=128,C=1"));
    assert.equal(responses.at(-1), apc("i=41,p=1;OK"));
    await engine.write(apc("a=p,i=41,p=2,c=256,r=128,C=1"));
    assert.equal(responses.at(-1), apc("i=41,p=2;OK"));
    await engine.write(apc("a=p,i=41,p=3,c=1,r=1,C=1"));
    assert.ok(responses.at(-1)?.includes("ENOSPC:placement cell limit"));
    await engine.write(apc("a=d,d=i,i=41,p=1"));
    await engine.write(apc("a=p,i=41,p=3,c=1,r=1,C=1"));
    assert.equal(responses.at(-1), apc("i=41,p=3;OK"));
  } finally {
    await engine.close();
  }
});

test("Kitty 普通放置的行擦除只移除水平交集", { timeout: 30000 }, async () => {
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData() {},
  });
  try {
    await engine.write(`${ESC}[?25l${ESC}[2;3H` + apc(`a=T,f=100,i=18,c=2,r=2,C=1,q=2;${bitmap(255, 0, 0, 32)}`));
    const before = count((await engine.screenshot()).png, [255, 0, 0]);
    await engine.write(`${ESC}[2;18H${ESC}[K`);
    assert.equal(count((await engine.screenshot()).png, [255, 0, 0]), before, "右侧尾部擦除不得影响左侧图片");
    await engine.write(`${ESC}[2;2H${ESC}[1K`);
    assert.equal(count((await engine.screenshot()).png, [255, 0, 0]), before, "左侧擦除不得影响右侧图片");
    await engine.write(`${ESC}[2;4H${ESC}[K`);
    const partial = count((await engine.screenshot()).png, [255, 0, 0]);
    assert.ok(partial < before && partial > before / 2, "只擦除图像首行的右半格");
    await engine.write(`${ESC}[3;1H${ESC}[2K`);
    const bottomErased = count((await engine.screenshot()).png, [255, 0, 0]);
    assert.ok(bottomErased > 0 && bottomErased < partial, "整行擦除不影响图像的另一行");
  } finally {
    await engine.close();
  }
});

test("Kitty PNG 容器检查拒绝动画、坏 CRC 与尾随数据", { timeout: 30000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({
    cols: 8,
    rows: 4,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData: (data) => responses.push(data),
  });
  try {
    const raw = Buffer.from(bitmap(255, 0, 0), "base64");
    const animationControl = Buffer.alloc(8);
    animationControl.writeUInt32BE(1);
    const animated = Buffer.concat([raw.subarray(0, 33), chunk("acTL", animationControl), raw.subarray(33)]);
    await engine.write(apc(`a=q,i=21,f=100;${animated.toString("base64")}`));
    assert.ok(responses.at(-1)?.includes("ENOTSUP:animated PNG"));
    const corrupt = Buffer.from(raw);
    corrupt[29] = corrupt[29]! ^ 1;
    await engine.write(apc(`a=q,i=22,f=100;${corrupt.toString("base64")}`));
    assert.ok(responses.at(-1)?.includes("EINVAL:PNG CRC"));
    await engine.write(apc(`a=q,i=23,f=100;${Buffer.concat([raw, Buffer.from("trailing")]).toString("base64")}`));
    assert.ok(responses.at(-1)?.includes("EINVAL:PNG end"));
  } finally {
    await engine.close();
  }
});

test("字符格截图区域按真实像素裁剪并拒绝越界", { timeout: 30000 }, async () => {
  const engine = await createBrowserEngine({ cols: 20, rows: 8, onData() {} });
  try {
    await engine.write(`${ESC}[?25l${ESC}[48;2;0;255;0m${ESC}[2J`);
    const full = await engine.screenshot();
    const crop = await engine.screenshot({ x: 0, y: 0, width: 5, height: 2 });
    assert.ok(Math.abs(crop.width - full.width / 4) < 2);
    assert.ok(Math.abs(crop.height - full.height / 4) < 2);
    assert.equal(count(crop.png, [0, 255, 0]), crop.width * crop.height);
    await assert.rejects(engine.screenshot({ x: 19, y: 0, width: 2, height: 1 }), { code: "INVALID_REGION" });
  } finally {
    await engine.close();
  }
});

test("图形会话的标准终端应答仍只由 TerminalCore 发送", { timeout: 30000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData: (data) => responses.push(data),
  });
  try {
    await engine.write(`${ESC}[c${ESC}[>c`);
    assert.equal(responses.filter((data) => /^\x1b\[\?[0-9;]*c$/u.test(data)).length, 1);
    assert.equal(responses.filter((data) => /^\x1b\[>[0-9;]*c$/u.test(data)).length, 1);
    await engine.write(apc("a=q,i=8,f=24,s=1,v=1;/wAA"));
    assert.ok(responses.includes(apc("i=8;OK")));
  } finally {
    await engine.close();
  }
});

test("Kitty o=z 压缩传输的 PNG/RGB/RGBA 渲染与未压缩一致", { timeout: 30000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData: (data) => responses.push(data),
  });
  try {
    await engine.write(`${ESC}[?25l`);
    const red = Buffer.from(bitmap(255, 0, 0), "base64");
    const uncompressed = apc(`a=T,f=100,i=31,C=1,q=2;${red.toString("base64")}`);
    await engine.write(`${ESC}[1;1H` + uncompressed);
    const plain = count((await engine.screenshot()).png, [255, 0, 0]);
    assert.ok(plain > 150, "未压缩 PNG 应渲染出红色像素");
    await engine.write(`${ESC}[2J${ESC}[H`);
    assert.equal(count((await engine.screenshot()).png, [255, 0, 0]), 0);
    await engine.write(`${ESC}[1;1H` + apc(`a=T,f=100,o=z,i=32,C=1,q=2;${zlib(red)}`));
    assert.equal(count((await engine.screenshot()).png, [255, 0, 0]), plain, "压缩 PNG 像素应与未压缩完全一致");
    await engine.write(`${ESC}[2J${ESC}[H`);
    // 原始 RGB/RGBA：4x4 像素，与未压缩逐像素对照，验证非 PNG 格式同样可解压渲染。
    const size = 4;
    const rgb = Buffer.alloc(size * size * 3);
    for (let pixel = 0; pixel < size * size; pixel += 1) rgb[pixel * 3] = 255;
    await engine.write(`${ESC}[1;1H` + apc(`a=T,f=24,s=${size},v=${size},i=35,C=1,q=2;${rgb.toString("base64")}`));
    const plainRgb = count((await engine.screenshot()).png, [255, 0, 0]);
    assert.ok(plainRgb > 0, "未压缩 RGB 应渲染");
    await engine.write(`${ESC}[2J${ESC}[H`);
    await engine.write(`${ESC}[1;1H` + apc(`a=T,f=24,s=${size},v=${size},o=z,i=33,C=1,q=2;${zlib(rgb)}`));
    assert.equal(count((await engine.screenshot()).png, [255, 0, 0]), plainRgb, "压缩 RGB 像素应与未压缩完全一致");
    await engine.write(`${ESC}[2J${ESC}[H`);
    const rgba = Buffer.alloc(size * size * 4);
    for (let pixel = 0; pixel < size * size; pixel += 1) {
      rgba[pixel * 4 + 1] = 255;
      rgba[pixel * 4 + 3] = 255;
    }
    await engine.write(`${ESC}[1;1H` + apc(`a=T,f=32,s=${size},v=${size},i=36,C=1,q=2;${rgba.toString("base64")}`));
    const plainRgba = count((await engine.screenshot()).png, [0, 255, 0]);
    assert.ok(plainRgba > 0, "未压缩 RGBA 应渲染");
    await engine.write(`${ESC}[2J${ESC}[H`);
    await engine.write(`${ESC}[1;1H` + apc(`a=T,f=32,s=${size},v=${size},o=z,i=34,C=1,q=2;${zlib(rgba)}`));
    assert.equal(count((await engine.screenshot()).png, [0, 255, 0]), plainRgba, "压缩 RGBA 像素应与未压缩完全一致");
  } finally {
    await engine.close();
  }
});

test("Kitty o=z 解压超过 8 MiB 时有界拒绝且页面不崩溃", { timeout: 30000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData: (data) => responses.push(data),
  });
  try {
    // 高压缩比载荷：9 MiB 全零解压后远超 8 MiB 上限，压缩后却很小。
    const bomb = zlib(Buffer.alloc(9 * 1024 * 1024));
    await engine.write(apc(`a=q,i=51,f=100,o=z;${bomb}`));
    assert.ok(
      responses.some((data) => data.includes("i=51;E2BIG:payload limit")),
      "超限解压应返回 E2BIG"
    );
    // 拒绝后会话必须仍可写入、渲染并截图，证明没有把页面拖垮。
    await engine.write(`${ESC}[1;1H` + apc(`a=T,f=100,i=52,C=1,q=2;${bitmap(0, 0, 255)}`));
    assert.ok(count((await engine.screenshot()).png, [0, 0, 255]) > 150, "拒绝 Zip Bomb 后仍应正常渲染新图片");
    // 其他压缩方式仍保持 ENOTSUP。
    await engine.write(apc("a=q,i=53,f=100,o=x;AAAA"));
    assert.ok(responses.some((data) => data.includes("i=53;ENOTSUP:compression")));
  } finally {
    await engine.close();
  }
});

test("Kitty z 图层：z<0 文字压在图片上，z>=0 图片压在文字上", { timeout: 30000 }, async () => {
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData() {},
  });
  try {
    await engine.write(`${ESC}[?25l`);
    // 先写绿色全块字符，再把 3x3 格正方形图片放到同一位置；放置时登记的签名即文字格，
    // 图片按 z 层决定在文字之下还是之上。正方形图配方形格数，避免等比缩放后露出文字。
    // 用 █（U+2588）而非 # ：实心块几乎整格纯色，不依赖各平台字体的笔画粗细和抗锯齿。
    const placeImage = (z: number, id: number) => apc(`a=T,f=100,i=${id},C=1,c=3,r=3,z=${z},q=2;${bitmap(255, 0, 0)}`);
    await engine.write(`${ESC}[38;2;0;255;0m${ESC}[2;3H██${ESC}[0m`);
    await engine.write(`${ESC}[2;3H` + placeImage(-1, 61));
    const under = await engine.screenshot();
    assert.ok(count(under.png, [255, 0, 0]) > 100, "z<0 图片仍应在文字周围可见");
    assert.ok(count(under.png, [0, 255, 0]) > 200, "z<0 时文字必须压在图片之上可见");
    await engine.write(`${ESC}[2J${ESC}[H`);
    await engine.write(`${ESC}[38;2;0;255;0m${ESC}[2;3H██${ESC}[0m`);
    await engine.write(`${ESC}[2;3H` + placeImage(5, 62));
    const over = await engine.screenshot();
    assert.ok(count(over.png, [255, 0, 0]) > 100, "z>=0 图片应可见");
    // 等比缩放的浮点边缘可能露出 1px 列；远低于 z<0 时的 >200 即可证明被盖住。
    assert.ok(count(over.png, [0, 255, 0]) < 50, "z>=0 时图片必须盖住文字");
  } finally {
    await engine.close();
  }
});

test("Kitty 源矩形裁剪 x/y/w/h 只绘制选定区域", { timeout: 30000 }, async () => {
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData() {},
  });
  try {
    await engine.write(`${ESC}[?25l${ESC}[1;1H`);
    const split = splitBitmap();
    await engine.write(apc(`a=T,f=100,i=71,C=1,q=2;${split}`));
    const whole = await engine.screenshot();
    assert.ok(count(whole.png, [255, 0, 0]) > 50 && count(whole.png, [0, 0, 255]) > 50, "整图应同时含红蓝");
    await engine.write(`${ESC}[2J${ESC}[H`);
    // 只取右半（蓝色）：x=8,w=8。
    await engine.write(apc(`a=T,f=100,i=72,C=1,x=8,w=8,q=2;${split}`));
    const right = await engine.screenshot();
    assert.equal(count(right.png, [255, 0, 0]), 0, "裁剪后不应出现左半红色");
    assert.ok(count(right.png, [0, 0, 255]) > 50, "裁剪后应保留右半蓝色");
    await engine.write(`${ESC}[2J${ESC}[H`);
    // 越界裁剪自动夹紧：x=12,w=100 → 实际 w=4。
    await engine.write(apc(`a=T,f=100,i=73,C=1,x=12,w=100,q=2;${split}`));
    const clamped = await engine.screenshot();
    assert.ok(count(clamped.png, [0, 0, 255]) > 10, "夹紧后的裁剪仍应绘制");
    assert.equal(count(clamped.png, [255, 0, 0]), 0);
    // 原点完全越界必须拒绝。
    const responses: string[] = [];
    const probe = await createBrowserEngine({
      cols: 8,
      rows: 4,
      graphics: { kitty: true },
      onData: (data) => responses.push(data),
    });
    try {
      await probe.write(apc(`a=t,f=100,i=74,q=2;${split}`));
      await probe.write(apc("a=p,i=74,C=1,x=99,w=1"));
      assert.ok(responses.some((data) => data.includes("EINVAL:crop origin")));
      // 协议约定 w=0 / h=0 表示「到图像末尾」，等价于不裁剪，不应被拒绝。
      responses.length = 0;
      await probe.write(apc("a=p,i=74,p=2,C=1,x=8,w=0"));
      assert.equal(responses.at(-1), apc("i=74,p=2;OK"), "w=0 应被接受");
      responses.length = 0;
      await probe.write(apc("a=p,i=74,p=3,C=1,y=8,h=0"));
      assert.equal(responses.at(-1), apc("i=74,p=3;OK"), "h=0 应被接受");
    } finally {
      await probe.close();
    }
  } finally {
    await engine.close();
  }
});

test("Kitty 相对放置 P/Q/H/V 跟随父放置，非法与循环引用拒绝", { timeout: 30000 }, async () => {
  const responses: string[] = [];
  const engine = await createBrowserEngine({
    cols: 20,
    rows: 8,
    graphics: { sixel: true, kitty: true, iterm: true },
    onData: (data) => responses.push(data),
  });
  try {
    await engine.write(`${ESC}[?25l`);
    await engine.write(apc(`a=t,f=100,i=81,q=2;${bitmap(255, 0, 0)}`));
    await engine.write(apc(`a=t,f=100,i=82,q=2;${bitmap(0, 0, 255)}`));
    // 父放置在第 2 行第 2 列；子放置相对父偏移 H=6 列、V=1 行。
    await engine.write(`${ESC}[2;2H` + apc("a=p,i=81,p=1,c=2,r=2,C=1"));
    await engine.write(apc("a=p,i=82,p=1,P=81,Q=1,H=6,V=1,c=2,r=2,C=1"));
    assert.equal(responses.at(-1), apc("i=82,p=1;OK"), "相对放置应成功");
    const image = await engine.screenshot();
    const cellWidth = image.width / 20;
    const cellHeight = image.height / 8;
    // 父图：第 2 行第 2-3 列。子图：第 3 行第 8-9 列。
    assert.ok(count(image.png, [255, 0, 0]) > 50, "父放置应渲染");
    assert.ok(count(image.png, [0, 0, 255]) > 50, "相对子放置应渲染在偏移位置");
    const pixel = (png: Buffer, x: number, y: number): [number, number, number] => {
      const decoded = PNG.sync.read(png);
      const offset = (y * decoded.width + x) * 4;
      return [decoded.data[offset]!, decoded.data[offset + 1]!, decoded.data[offset + 2]!];
    };
    const childCenter = pixel(image.png, Math.floor(cellWidth * 7.5), Math.floor(cellHeight * 2.5));
    assert.deepEqual(childCenter, [0, 0, 255], "子放置中心应为蓝色");
    const parentCenter = pixel(image.png, Math.floor(cellWidth * 1.5), Math.floor(cellHeight * 1.5));
    assert.deepEqual(parentCenter, [255, 0, 0], "父放置中心应为红色");
    // 协议：父放置的字符格被全部覆盖后，相对子放置随之作废（无需显式 a=d）。
    await engine.write(`${ESC}[2;2HXXXX${ESC}[3;2HXXXX`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const orphan = await engine.screenshot();
    assert.equal(count(orphan.png, [255, 0, 0]), 0, "父图应已被覆盖");
    assert.equal(count(orphan.png, [0, 0, 255]), 0, "父放置全部覆盖后子放置必须级联作废");
    // 恢复父放置，子放置应重新可见。
    await engine.write(`${ESC}[2;2H` + apc("a=p,i=81,p=1,c=2,r=2,C=1"));
    const restored = await engine.screenshot();
    assert.ok(count(restored.png, [0, 0, 255]) > 50, "父放置恢复后子放置应重新绘制");
    // 父放置不存在时拒绝。
    await engine.write(apc("a=p,i=82,p=2,P=81,Q=99,H=1,V=1,C=1"));
    assert.ok(responses.at(-1)?.includes("ENOENT:parent placement not found"));
    // 构造循环：82/1 依赖 83/1，83/1 再依赖 82/1。
    await engine.write(apc(`a=t,f=100,i=83,q=2;${bitmap(0, 255, 0)}`));
    await engine.write(apc("a=p,i=83,p=1,P=81,Q=1,H=2,V=2,C=1"));
    assert.equal(responses.at(-1), apc("i=83,p=1;OK"));
    await engine.write(apc("a=p,i=83,p=1,P=82,Q=1,H=2,V=2,C=1"));
    assert.equal(responses.at(-1), apc("i=83,p=1;OK"));
    await engine.write(apc("a=p,i=82,p=1,P=83,Q=1,H=1,V=1,C=1"));
    assert.ok(responses.at(-1)?.includes("EINVAL:relative placement cycle"), "循环引用必须被拒绝");
    // 自引用替换：已有 81/1 时，用 i=81,p=1,P=81,Q=1 替换自身必须被拒绝，不能写入自环。
    await engine.write(apc("a=p,i=81,p=1,P=81,Q=1,H=1,V=1,C=1"));
    assert.ok(responses.at(-1)?.includes("EINVAL:relative placement cycle"), "自引用替换必须被拒绝");
    // 间接环：先建立根 84/1 → 子 85/1（指向 84/1），再把根 84/1 替换为指向其子孙 85/1。
    // 旧根无 relative，旧链在走到它时必须先做环检查再退出，否则 A→B→A 被写入。
    await engine.write(apc(`a=t,f=100,i=84,q=2;${bitmap(255, 0, 0)}`));
    await engine.write(apc(`a=t,f=100,i=85,q=2;${bitmap(0, 0, 255)}`));
    await engine.write(`${ESC}[5;2H` + apc("a=p,i=84,p=1,c=2,r=2,C=1"));
    await engine.write(apc("a=p,i=85,p=1,P=84,Q=1,H=4,V=0,c=2,r=2,C=1"));
    assert.equal(responses.at(-1), apc("i=85,p=1;OK"), "子放置应成功");
    await engine.write(apc("a=p,i=84,p=1,P=85,Q=1,H=0,V=0,c=2,r=2,C=1"));
    assert.ok(responses.at(-1)?.includes("EINVAL:relative placement cycle"), "替换根为指向其子孙必须被拒绝");

    // 缓冲区隔离：normal 里的父放置在 alternate 里不可引用。
    await engine.write(`${ESC}[?1049h${ESC}[2J${ESC}[H`);
    await engine.write(apc("a=p,i=85,p=2,P=84,Q=1,H=1,V=1,C=1"));
    assert.ok(responses.at(-1)?.includes("ENOENT:parent placement not found"), "跨缓冲区引用必须被拒绝");
    await engine.write(`${ESC}[?1049l`);

    // 深度上限一致：用全新 id 建 100→101→102→103→104→105→106 的 6 层链（含根 7 个节点，恰在上限内）。
    for (const imageId of [100, 101, 102, 103, 104, 105, 106, 107]) {
      await engine.write(apc(`a=t,f=100,i=${imageId},q=2;${bitmap(0, 255, 0)}`));
    }
    await engine.write(apc("a=p,i=100,p=1,c=1,r=1,C=1"));
    let parentId = 100;
    for (const imageId of [101, 102, 103, 104, 105, 106]) {
      await engine.write(apc(`a=p,i=${imageId},p=1,P=${parentId},Q=1,H=0,V=0,c=1,r=1,C=1`));
      assert.equal(responses.at(-1), apc(`i=${imageId},p=1;OK`), `子放置 ${imageId} 应成功`);
      parentId = imageId;
    }
    // 107/1 是独立的根。替换根 100/1 为指向 107/1 后，106 的链变成 8 个节点，必须被拒绝。
    await engine.write(apc("a=p,i=107,p=1,c=1,r=1,C=1"));
    await engine.write(apc("a=p,i=100,p=1,P=107,Q=1,H=0,V=0,c=1,r=1,C=1"));
    assert.ok(responses.at(-1)?.includes("EINVAL:relative placement depth"), "替换父节点使下游链超限必须被拒绝");
  } finally {
    await engine.close();
  }
});
