# Third-party components / 第三方组件

Direct runtime dependencies / 直接运行依赖：

| 包 | 版本 | 用途 | 上游许可证 |
| --- | --- | --- | --- |
| node-pty | 1.2.0-beta.19 | PTY / ConPTY 进程通道 | MIT |
| libghostty-vt | 1.1.0 | Headless terminal engine (WASM) / 无头终端解析核心 | [MIT](vendor/ghostty-vt/LICENSE) |
| @xterm/xterm | 6.0.0 | Browser renderer / 浏览器绘制 | MIT |
| @xterm/addon-unicode-graphemes | 0.4.0 | Browser grapheme handling / 浏览器字素与宽字符处理 | MIT |
| @xterm/addon-image | 0.9.0 | SIXEL rendering / 图像渲染 | MIT |
| @xterm/addon-webgl | 0.19.0 | Preferred visual renderer with DOM fallback / 视觉层优先使用的 WebGL 绘制（可回退 DOM） | MIT |
| pngjs | 7.0.0 | PNG decoding and comparison / PNG 解码和比较 | MIT |
| gifenc | 1.0.3 | Pure-JS GIF encoding / 纯 JS GIF 编码 | MIT |
| playwright-core | 1.66.1 | 浏览器生命周期与截图 | Apache-2.0 |
| @modelcontextprotocol/sdk | 1.32.3 | MCP stdio 协议 | MIT |
| zod | 4.6.7 | 接口参数校验 | MIT |

The package includes the unmodified [libghostty-vt 1.1.0 ReleaseFast WASM](https://release.files.ghostty.org/libghostty-vt/1.1.0/ghostty-vt-1.1.0.wasm)
and its [Minisign signature](https://release.files.ghostty.org/libghostty-vt/1.1.0/ghostty-vt-1.1.0.wasm.minisig) in `vendor/ghostty-vt/`.
The binary runs locally without a download. The [upstream source and ABI](https://github.com/ghostty-org/ghostty/tree/vt-1.1.0) are licensed under MIT.

`vendor/ghostty-vt/` 随包提供未经修改的官方 libghostty-vt 1.1.0 ReleaseFast WASM、Minisign 签名及 MIT 许可证，运行时直接从本地加载。

WASM SHA-256 `9f8d64ca39a1a74391dcf3bfff0eb4f6899c51a613b499581b5566ba64120acf`

Exact transitive versions and integrity hashes are recorded in `package-lock.json`.
Preserve each dependency's license when distributing it. Chrome/Chromium and system fonts are external runtime dependencies.
The protocol diacritic table is standard Unicode/Kitty protocol data; the source is attributed in its module.
TuiLens is released under the [MIT License](LICENSE). Third-party components retain their own licenses.

传递依赖版本和校验值见锁文件，分发时保留各包许可证。浏览器与系统字体属于外部运行环境。
组合符表为协议标准数据，模块中保留来源。TuiLens 采用 [MIT 许可证](LICENSE) 开源；
各第三方组件仍保留上游许可证。
