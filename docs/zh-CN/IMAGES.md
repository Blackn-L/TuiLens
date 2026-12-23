# 图片与区域截图

[English](../IMAGES.md) · [简体中文](IMAGES.md)

图片能力来自 `terminalProfile`，或启动参数中的正交 `graphics`。`launch.images` 与
`--images` 已移除。

```json
{ "command": "node", "args": ["app.mjs"], "graphics": { "sixel": true, "kitty": true, "iterm": false } }
```

图片协议默认关闭。启用任一协议会激活按需 VisualRenderer，因此需要 Chrome/Chromium。
视觉层优先使用 WebGL，WebGL 不可用时自动回退 DOM；两种后端都支持 SIXEL、iTerm2 内联图片、
Kitty 图形（含虚拟占位符与负 z 放置）和区域截图。WebGL 上下文丢失时运行时立即释放 addon 切回 DOM，
不等待 xterm 延迟的上下文丢失通知；此后报告的 renderer、快照元数据与截图几何都以 DOM 后端为准。
不要用一个 `all` 简写暗示支持所有扩展。

浏览器仅加载所需组件，不声明未启用的能力。SIXEL 模式通过 DA1 属性 `4`
报告支持；字符像素尺寸由实际终端画布计算，WebGL 的整数格宽可能使截图尺寸与 DOM 不同。
Kitty 子集支持内联数据查询 `a=q`，不伪装终端品牌或版本。

## SIXEL

使用 `@xterm/addon-image 0.9.0`。启用时先等待公开图像查询确认解码器就绪，
避免首张图像在异步初始化期间丢失。每次写入等待解析完成，截图再等待字体、
终端绘制与浏览器合成。

- 支持图像数据、调色板、字符尺寸报告和终端擦除。
- 图像上限 4M 像素，单序列上限 8 MiB，缓存上限 32 MiB。
- 图片滚动与文字覆盖采用插件的字符格机制。
- 不保证每种终端的 SIXEL 光标策略一致；应以具体控制序列和截图验证。

## iTerm2 内联图片（OSC 1337）

```sh
node dist/src/interfaces/cli.js launch --terminal-profile iterm2 --cols 60 --rows 12 -- node examples/osc1337.mjs
```

![OSC 1337 示例](../assets/osc1337.png)

`iterm` 只开启本协议，不宣告 SIXEL，也不伪装 iTerm2 品牌。
这是 iTerm2 扩展协议，但可以在任何受支持的宿主系统上解析。
实现复用插件的解码与存储，并在入口归一化数据流：

- 支持 `File=...:base64`，以 BEL 或 `ESC \`（ST）结束；C1 OSC/ST 码点走同样的校验。
- 支持 `MultipartFile`、`FilePart`、`FileEnd`，以及任意终端数据块边界。
- 支持 `inline=1`、可选 name/size、width/height/preserveAspectRatio。
- 尺寸支持字符格、px 像素、% 视口比例和 auto。
- 支持 PNG、JPEG 和 GIF 首帧；PNG 限制为非交错 8 位，拒绝 APNG。
- 缺少 size 时按真实文件字节补齐；声明值小于实际文件时拒绝。
- 同时指定宽高并保持比例时，图像适配到两个边界以内。

文件解码上限 8 MiB，头部 8 KiB，单字段 1024 字符，最多 16384 个分段；
图片小于 4M 像素、边长不超过 4096。IIP 与 SIXEL 共用 32 MiB 缓存。
错误或不支持的请求被消费，不执行文件下载或其他 OSC 副作用。
PNG 在解码前校验容器；JPEG/GIF 先做有界浏览器预检，再交给插件。
插件仍会进行第二次解码，浏览器/进程超时保留为最终故障边界。

不支持 inline=0 下载、APNG 动画、PDF/PICT 等 macOS 原生格式、
shell 集成、剪贴板动作和 Feature Reporting 扩展。
通常使用 7 位 `ESC ]` 形式；GIF 不播放动画。
图片随插件字符格机制滚动和擦除，resize 后分数格宽可能使缓存缩放向外取整一像素。
协议需显式启用；仅设置 `graphics.iterm` 不会设置 `TERM_PROGRAM=iTerm.app`。

## Kitty 子集

本实现使用浏览器图像解码和独立绘制层，支持：

- `t=d` 内联数据，`f=100` PNG、`f=24` RGB、`f=32` RGBA。
- `a=t` 传输、`a=T` 传输并放置、`a=p` 放置、`a=q` 查询。
- `m=1/0` 分块传输，跨输入块的 APC 前缀和结束符。
- 显式图像 ID；替换已有图像、`d=i/I/a/A` 删除位置或图像。
- `q=0/1/2` 响应控制。
- 普通放置的字符矩形与 `C=1` 保留光标。
- `U=1` 虚拟放置，前景色编码图像 ID；Unicode 占位符携带行列，
  可选第三个组合符编码图像 ID 高位。
- 虚拟放置随实际字符格滚动，正文覆盖占位符时遮挡对应图块。
- `o=z` zlib 压缩传输，通过流式 `DecompressionStream("deflate")` 解压，
  解码后硬上限 8 MiB；超限输出立即取消并返回 `E2BIG`。
- `z=<int>` 图层排序：负层绘制在终端文字之下的独立底层画布，零层和正层
  绘制在文字之上的顶层画布。同一画布内按 `z` 升序、再按插入顺序绘制。
- 源矩形裁剪 `x/y/w/h`（非负整数），自动夹紧到图像边界；
  `w=0` 或 `h=0` 表示延伸到图像右/下边缘（协议语义）。
  裁剪原点越出图像或夹紧后矩形为空则拒绝。
- 相对放置 `P=<imageId>,Q=<placementId>,H=<dx>,V=<dy>`，基于已存在的父放置解析，
  递归深度上限 8 并做环检测。子放置随父放置滚动，父放置被删除后停止绘制。

虚拟放置只支持 `p=0`，图像保持纵横比。显示层隐藏私用占位符的缺字字形，
字符缓冲区仍保留原始占位符和组合符。

普通放置随行标记滚动；被实际内容变化覆盖的格会被作废，整屏擦除与行擦除
会清除对应图块。行擦除按 `EL 0/1/2` 的水平范围计算交集。
它不提供所有 Kitty 覆盖和合成语义：对同内容重写、其他复杂局部擦除或
特殊滚动区域，应使用虚拟放置或显式删除再放置。

### WebGL 负 z 合成：像素级近似

WebGL 画布整屏绘制不透明背景，因此负 z 的 Kitty 放置画在上层 overlay 画布，再把当前 WebGL 帧中
非背景的像素叠回上方。只有像素颜色等于当前默认背景、且所在字符格在缓冲区属性中为默认背景且
非反显时，该像素才透明。显式 RGB/调色板背景（即使颜色恰好等于主题默认背景）与反显格整格不透明，
与 DOM 一致。OSC 4/10/11/104/110/111 颜色更新按 xterm 6 相同的 `XParseColor` 格式镜像
（`#RGB` 每通道 nibble 左移 4 位；9/12 位 `#` 每通道取高 8 位），主题变化后抠底颜色仍保持同步。

这种合成是**像素级近似**，不是逐像素 alpha 混合：

- 字形抗锯齿在 WebGL 帧内已经与终端背景预混。把字形边缘像素复制到亮色图片上时，可能比 DOM
  多出轻微的深色/带色描边（matte）；DOM 是直接按字形 alpha 与图片混合。
- 实心块字符、显式单元格背景与整格填充是精确的；照片或亮色图上的文字形状边缘是近似值。
- 抠底依据是像素颜色与字符格属性，不是字形 alpha：显式前景色文字像素或光标强调像素若颜色恰好等于
  当前默认背景，也可能被当作背景透明而让负 z 图片透出（例如 OSC 11 设纯黑背景后，同色的显式前景
  文字或块光标强调像素）。
- 需要对图片区域做精确像素比较时，请显式使用 `renderer: "dom"`。

WebGL 的 Kitty 占位符抑制依赖已验证的 `@xterm/xterm 6.0.0` + `@xterm/addon-webgl 0.19.0` 组合中
私有的 `GlyphRenderer.updateCell` 路径。升级其中任一依赖都必须重新运行 `tests/images.test.ts` 的
虚拟占位符与负 z 回归。若该内部路径失效，补丁会静默跳过以免影响其余渲染，此时缺字框可能重新出现。

压缩传输与普通传输使用相同的像素、格式和存储上限；压缩载荷本身同样
限制为 8 MiB。仅接受 `o=z`，其他压缩方式返回 `ENOTSUP`。

不支持文件/共享内存传输（`t=f`、`t=s`）、`o=z` 之外的压缩方式、动画/APNG、
数字行列定位（`X`/`Y`）、虚拟放置的 placement ID、自动图像 ID，
以及相对到虚拟父放置的相对放置。不支持请求按协议返回错误，静默模式下不响应。
该子集是明确契约，不代表隐含承诺完整 Kitty 语义。

PNG 完整签名、分块边界、CRC 与结束块在浏览器解码前校验，APNG 明确拒绝。
每张图像最多 4M 像素、边长不超过 4096；缓存上限 32 MiB、128 张图片，
最多 256 个放置。所有放置的声明面积累计最多 65536 格，视口之外的面积也
计入预算；超过预算时在分配逐格元数据前拒绝。元数据仅保存实际可访问的格子。
达到图片缓存上限时逐出最旧图像及其放置，已移出缓冲区的直接放置自动释放。
超大或不支持的请求按协议返回错误；`q=2` 请求不会收到响应。

## 截取区间并导出 GIF

用支持图片的 profile 录制，然后只导出真正需要的片段：

```sh
tuilens launch --terminal-profile kitty --cols 80 --rows 24 --record -- node app.mjs
tuilens mark <id> image-ready
# ... 操作应用 ...
tuilens mark <id> done
tuilens export <录制路径> --format gif --out image.gif --from-marker image-ready --to-marker done
```

开启录制后，`launch` 返回的结果包含 `<录制路径>`。区间导出会在内部从 t=0 预热重放，
因此 `image-ready` 之前放置的 Kitty/SIXEL/iTerm2 图片已存在于 GIF 首帧。marker 按名称或 label 匹配；
`--from-ms`/`--to-ms` 是等价的按时间定位方式。

```ts
import { exportRecordingToGif, SessionManager } from "tuilens";

const manager = new SessionManager({ artifactDir: "artifacts" });
const session = await manager.launch({
  command: "node",
  args: ["app.mjs"],
  terminalProfile: "kitty",
  recording: {},
});
await manager.mark(session.id, "image-ready");
// ... 操作应用 ...
await manager.mark(session.id, "done");
await exportRecordingToGif(session.recordingPath!, "image.gif", {
  fromMarker: "image-ready",
  toMarker: "done",
});
await manager.close(session.id);
```

同一组区间参数也适用于 `--format frames`；逐帧 PNG 会保留图片层的完整分辨率。

## 区域截图

`observe` 的 `region` 使用从 0 起算的字符格坐标：

```json
{ "x": 2, "y": 1, "width": 10, "height": 4 }
```

区域必须完整位于当前终端内。根据实际字符像素度量裁剪，边缘向外取整，
返回的宽高来自实际 PNG。PNG 包含文字、SIXEL、IIP 和 Kitty 绘制层。
裁剪只影响截图，观察的字符状态仍可保留完整视口。

## 验证

`tests/images.test.ts` 使用独立生成的颜色图案验证原始像素：

- 协议启用与能力声明。
- 首图、更新、删除、查询与资源限制。
- Kitty 分块和虚拟放置、文字遮挡、滚动、resize、清屏。
- 字符格区域截图的尺寸与越界拒绝。

这些测试不代替目标终端宿主的全协议兼容性验证。
