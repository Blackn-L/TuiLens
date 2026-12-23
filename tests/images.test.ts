import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { PNG } from "pngjs";
import { createBrowserEngine } from "../src/engine/browser-engine.js";
import { runtimeThemeColorsForTests } from "../src/engine/visual-renderer.js";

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
    // 默认（未显式指定 renderer）启用图形协议时按需/eager 视觉层优先 WebGL；本用例必须真跑 WebGL 路径。
    assert.equal(engine.renderer, "webgl");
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
    assert.equal(engine.renderer, "webgl");
    assert.equal((await engine.snapshot(1, { cells: false })).render?.renderer, "webgl");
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
    assert.equal(engine.renderer, "webgl");
    await engine.write(`${ESC}[?25l`);
    // 先写绿色全块字符，再把 3x3 格正方形图片放到同一位置；放置时登记的签名即文字格，
    // 图片按 z 层决定在文字之下还是之上。正方形图配方形格数，避免等比缩放后露出文字。
    // 用 █（U+2588）而非 # ：实心块几乎整格纯色，不依赖各平台字体的笔画粗细和抗锯齿。
    const placeImage = (z: number, id: number) => apc(`a=T,f=100,i=${id},C=1,c=3,r=3,z=${z},q=2;${bitmap(255, 0, 0)}`);
    await engine.write(`${ESC}[38;2;0;255;0m${ESC}[2;3H██${ESC}[0m`);
    await engine.write(`${ESC}[2;3H` + placeImage(-1, 61));
    const under = await engine.screenshot();
    assert.equal(engine.renderer, "webgl");
    assert.equal((await engine.snapshot(1, { cells: false })).render?.renderer, "webgl");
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

test("OSC 11 颜色格式与 xterm 6 一致，WebGL 负 z 图片在各格式下保持完整可见", { timeout: 90_000 }, async () => {
  const engine = await createBrowserEngine({ cols: 20, rows: 8, graphics: { kitty: true }, onData() {} });
  try {
    assert.equal(engine.renderer, "webgl");
    await engine.write(`${ESC}[?25l${ESC}[1;1H`);
    // 红色 16x16 PNG，z=-1 铺在左上 8x4 格（72x72 像素）作为背景图。
    await engine.write(apc(`a=T,f=100,i=91,C=1,c=8,r=4,z=-1,q=2;${bitmap(255, 0, 0)}`));
    const baseline = await engine.screenshot();
    const baselineRed = count(baseline.png, [255, 0, 0]);
    assert.equal(baselineRed, 72 * 72, "默认背景 #101114 下负 z 红图应完整可见");

    const cases: [string, readonly [number, number, number]][] = [
      // xterm XParseColor：#RGB 为 4 位/通道左移 4 位，不是重复 nibble。
      ["#fff", [240, 240, 240]],
      ["#abc", [160, 176, 192]],
      ["#111", [16, 16, 16]],
      // 9/12 位 # 格式：每通道取高位 8 位。
      ["#123456789abc", [18, 86, 154]],
      ["#123456789", [18, 69, 120]],
      // 既有合法格式对照：rgb: 1/2/3/4 位十六进制与 6 位大写 #。
      ["rgb:f/0/f", [255, 0, 255]],
      ["rgb:ff/80/00", [255, 128, 0]],
      ["rgb:fff/000/fff", [255, 0, 255]],
      ["rgb:ffff/0000/8000", [255, 0, 128]],
      ["#00FF00", [0, 255, 0]],
      ["RGB:00/00/FF", [0, 0, 255]],
    ];
    for (const [spec, expected] of cases) {
      await engine.write(`${ESC}]11;${spec}\x07`);
      const shot = await engine.screenshot();
      assert.equal(
        count(shot.png, [255, 0, 0]),
        baselineRed,
        `OSC 11 ${spec} 后负 z 红图必须完整可见（旧背景色抠底会把它吞掉）`
      );
      const decoded = PNG.sync.read(shot.png);
      const offset = ((decoded.height - 2) * decoded.width + (decoded.width - 2)) * 4;
      assert.deepEqual(
        [decoded.data[offset], decoded.data[offset + 1], decoded.data[offset + 2]],
        [...expected],
        `OSC 11 ${spec} 后 WebGL 实际背景色应与 xterm 解析结果一致`
      );
    }

    // 非法格式不改变背景；OSC 111 恢复主题默认背景。
    await engine.write(`${ESC}]11;#ff\x07${ESC}]11;rgb:f/ff/fff\x07${ESC}]11;rgb:12345/0/0\x07`);
    const invalid = await engine.screenshot();
    assert.equal(count(invalid.png, [255, 0, 0]), baselineRed);
    const invalidDecoded = PNG.sync.read(invalid.png);
    const invalidOffset = ((invalidDecoded.height - 2) * invalidDecoded.width + (invalidDecoded.width - 2)) * 4;
    assert.deepEqual(
      [
        invalidDecoded.data[invalidOffset],
        invalidDecoded.data[invalidOffset + 1],
        invalidDecoded.data[invalidOffset + 2],
      ],
      [0, 0, 255],
      "混合位宽/非法 # 长度应被忽略，背景保持上一个合法值"
    );
    await engine.write(`${ESC}]111\x07`);
    const restored = await engine.screenshot();
    assert.equal(count(restored.png, [255, 0, 0]), baselineRed);
    const restoredDecoded = PNG.sync.read(restored.png);
    const restoredOffset = ((restoredDecoded.height - 2) * restoredDecoded.width + (restoredDecoded.width - 2)) * 4;
    assert.deepEqual(
      [
        restoredDecoded.data[restoredOffset],
        restoredDecoded.data[restoredOffset + 1],
        restoredDecoded.data[restoredOffset + 2],
      ],
      [16, 17, 20]
    );
  } finally {
    await engine.close();
  }
});

test("OSC 10/4/104 颜色镜像与 xterm 一致：堆叠槽位、9/12 位 #、rgb 位宽与调色板恢复", { timeout: 60_000 }, async () => {
  // 显式 webgl 以便引擎立即激活浏览器运行时；直接读取页面运行时镜像的有效主题色，
  // 并用真实 WebGL 截图像素验证 xterm 自身渲染结果与镜像一致。
  const engine = await createBrowserEngine({ cols: 20, rows: 4, renderer: "webgl", onData() {} });
  try {
    assert.equal(engine.renderer, "webgl");
    const theme = () => runtimeThemeColorsForTests(engine);
    const bottomRight = async (): Promise<[number, number, number]> => {
      const decoded = PNG.sync.read((await engine.screenshot()).png);
      const offset = ((decoded.height - 2) * decoded.width + (decoded.width - 2)) * 4;
      return [decoded.data[offset]!, decoded.data[offset + 1]!, decoded.data[offset + 2]!];
    };
    // OSC 10 堆叠：槽 0 前景、槽 1 背景（xterm _setOrReportSpecialColor offset 0）。
    await engine.write("\x1b]10;#123456789;#abc\x07A");
    let colors = await theme();
    assert.equal(colors.foreground, "#124578", "#123456789 前景按每通道高 8 位解析");
    assert.equal(colors.background, "#a0b0c0", "#abc 背景为 nibble<<4（a0/b0/c0）");
    assert.deepEqual(await bottomRight(), [160, 176, 192], "xterm 实际背景渲染应与镜像一致");
    // 非法的槽被忽略但槽位仍前进：槽 0 无效、槽 1 仍设置背景。
    await engine.write("\x1b]10;rgb:f/ff/fff;#111\x07");
    colors = await theme();
    assert.equal(colors.foreground, "#124578", "非法混合位宽 rgb: 不改变前景");
    assert.equal(colors.background, "#101010", "槽 1 的 #111 → 0x10");
    assert.deepEqual(await bottomRight(), [16, 16, 16]);
    // OSC 10 槽 2 是光标色，不影响前景/背景。
    await engine.write("\x1b]10;#445566;#778899;#aabbcc\x07");
    colors = await theme();
    assert.equal(colors.foreground, "#445566");
    assert.equal(colors.background, "#778899");
    // OSC 11 堆叠：槽 0 背景；槽 1 光标色不影响背景。
    await engine.write("\x1b]11;#123456789abc;#ff0000\x07");
    colors = await theme();
    assert.equal(colors.background, "#12569a");
    assert.equal(colors.foreground, "#445566", "OSC 11 槽 1 是光标色，不应改写前景");
    // rgb: 1/2/3/4 位合法格式
    for (const [spec, expected] of [
      ["rgb:1/2/3", "#112233"],
      ["rgb:80/ff/00", "#80ff00"],
      ["rgb:800/fff/000", "#80ff00"],
      ["rgb:8000/ffff/0000", "#80ff00"],
    ] as const) {
      await engine.write(`\x1b]11;${spec}\x07`);
      assert.equal((await theme()).background, expected, `OSC 11 ${spec}`);
    }
    assert.deepEqual(await bottomRight(), [128, 255, 0]);
    // 非法格式与 `?` 查询不改变镜像；OSC 110 恢复主题默认前景/背景
    await engine.write("\x1b]11;#ff\x07\x1b]11;rgb:f/ff/fff\x07\x1b]11;rgb:12345/0/0\x07\x1b]11;?\x07");
    assert.equal((await theme()).background, "#80ff00", "非法/查询 OSC 11 不改变背景镜像");
    await engine.write("\x1b]110\x07\x1b]111\x07");
    colors = await theme();
    assert.equal(colors.foreground, "#d4d4d4");
    assert.equal(colors.background, "#101114");
    assert.deepEqual(await bottomRight(), [16, 17, 20]);

    // OSC 4：调色板颜色格式与 xterm 一致；`?` 查询不改变调色板。
    colors = await theme();
    assert.deepEqual(colors.palette.slice(0, 5), ["#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee"]);
    await engine.write("\x1b]4;1;#123456789abc;2;rgb:1/2/3;3;rgb:f/ff/fff;4;#fff;0;rgb:f/0/f\x07");
    colors = await theme();
    assert.equal(colors.palette[1], "#12569a", "OSC 4 槽 1：12 位 # 每通道取高 8 位");
    assert.equal(colors.palette[2], "#112233", "OSC 4 槽 2：rgb:1/2/3 按 15 归一化");
    assert.equal(colors.palette[3], "#cdcd00", "OSC 4 槽 3：混合位宽 rgb: 非法，保持原色");
    assert.equal(colors.palette[4], "#f0f0f0", "OSC 4 槽 4：#fff → f0f0f0");
    assert.equal(colors.palette[0], "#ff00ff", "OSC 4 槽 0：rgb:f/0/f");
    // 非数字索引被忽略：`4;abc;#ff0000` 不改变任何槽。
    await engine.write("\x1b]4;abc;#ff0000;1;?\x07");
    colors = await theme();
    assert.equal(colors.palette[1], "#12569a");
    assert.equal(colors.palette[0], "#ff00ff");

    // OSC 104 仅含空段（data 为 ";"）不含任何有效槽：xterm 不会恢复任何颜色，
    // 旧实现把空串 Number("") 当 0 号槽而错误恢复调色板 0。
    await engine.write("\x1b]104;;\x07");
    assert.equal((await theme()).palette[0], "#ff00ff", "OSC 104 空段不应恢复槽 0");
    // 仅恢复指定槽 1 与 4；槽 0/2 保持被修改后的值。
    await engine.write("\x1b]104;1;4\x07");
    colors = await theme();
    assert.equal(colors.palette[1], "#cd0000");
    assert.equal(colors.palette[4], "#0000ee");
    assert.equal(colors.palette[2], "#112233");
    assert.equal(colors.palette[0], "#ff00ff");
    // 无参数 OSC 104（以及 data 为空的 104;）恢复全部 ANSI 调色板槽。
    await engine.write("\x1b]104\x07");
    colors = await theme();
    assert.deepEqual(colors.palette.slice(0, 5), ["#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee"]);
    await engine.write("\x1b]4;2;#abcdef\x07\x1b]104;\x07");
    assert.equal((await theme()).palette[2], "#00cd00", "OSC 104; 的 data 为空，与 xterm 一样恢复全部");
  } finally {
    await engine.close();
  }
});

test("WebGL 负 z 合成按字符格属性判定不透明：显式背景等于主题默认色与反显格遮住图片，默认背景仍透出", {
  timeout: 150_000,
}, async () => {
  const redImage = bitmap(255, 0, 0);
  const render = async (renderer: "dom" | undefined, setup: string) => {
    const engine = await createBrowserEngine({
      cols: 20,
      rows: 8,
      graphics: { kitty: true },
      ...(renderer ? { renderer } : {}),
      onData() {},
    });
    try {
      assert.equal(engine.renderer, renderer ?? "webgl");
      await engine.write(`\x1b[?25l${setup}`);
      // 在光标 2;3 处放置 2x1 格、z=-1 的红色 16x16 图：等比缩放为 18x18 像素，恰好铺满两格宽度。
      await engine.write(`\x1b[2;3H${apc(`a=T,f=100,i=92,C=1,c=2,r=1,z=-1,q=2;${redImage}`)}`);
      const shot = await engine.screenshot();
      assert.equal(engine.renderer, renderer ?? "webgl");
      assert.equal((await engine.snapshot(1, { cells: false })).render?.renderer, engine.renderer);
      return { red: count(shot.png, [255, 0, 0]), blue: count(shot.png, [0, 0, 255]) };
    } finally {
      await engine.close();
    }
  };

  // 默认背景且非反显：背景像素透明，负 z 红图透出（仅有字形笔画遮挡）。
  for (const renderer of [undefined, "dom"] as const) {
    const visible = await render(renderer, "\x1b[2;3HCD\x1b[0m");
    assert.ok(visible.red > 100, `${renderer ?? "webgl"} 默认背景格应透出负 z 红图`);
  }
  // 显式 RGB 背景恰好等于主题默认背景 #101114：整格不透明，红图完全被遮住（与 DOM 一致）。
  for (const renderer of [undefined, "dom"] as const) {
    const opaque = await render(renderer, "\x1b[2;3H\x1b[48;2;16;17;20mCD\x1b[0m");
    assert.equal(opaque.red, 0, `${renderer ?? "webgl"} 显式 RGB 背景等于主题色时必须整格遮住负 z 图`);
  }
  // 显式调色板背景等于主题默认背景（OSC 4 把 0 号槽设为 #101114，再用 40m）：同样整格不透明。
  for (const renderer of [undefined, "dom"] as const) {
    const opaque = await render(renderer, "\x1b]4;0;#101114\x07\x1b[2;3H\x1b[40mCD\x1b[0m");
    assert.equal(opaque.red, 0, `${renderer ?? "webgl"} 显式调色板背景等于主题色时必须整格遮住负 z 图`);
  }
  // 反显格：前景显式设为 #101114 后反显，显示背景等于主题默认色；整格不透明，红图不可透出。
  for (const renderer of [undefined, "dom"] as const) {
    const opaque = await render(renderer, "\x1b[2;3H\x1b[38;2;16;17;20;7mCD\x1b[0m");
    assert.equal(opaque.red, 0, `${renderer ?? "webgl"} 反显格必须整格遮住负 z 图`);
  }
  // 对照：显式不同颜色背景整格遮住红图并显示自身颜色（修复前也正确）。
  const blue = await render(undefined, "\x1b[2;3H\x1b[48;2;0;0;255mCD\x1b[0m");
  assert.equal(blue.red, 0);
  assert.ok(blue.blue > 100, "显式蓝色背景应覆盖负 z 图并显示蓝色");
});
