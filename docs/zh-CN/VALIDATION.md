# 验证

[English](../VALIDATION.md) · [简体中文](VALIDATION.md)

## 自动检查

```sh
npm run check
npm run lint
npm run format:check
npm test
npm run test:coverage
npm run smoke:install
```

`npm run soak` 单独运行有界渲染循环；可用 `TUILENS_SOAK_FRAMES` 调整长度。
覆盖率阈值为行 70%、分支 65%、函数 70%。`smoke:install` 会打包、在干净项目安装，并校验 SDK/CLI 版本。
测试覆盖：

- Chrome/xterm 的 Unicode、样式、模式、查询响应与 PNG。
- 同步输出期间的观察边界，以及轻量状态读取。
- PTY 输出合批、背压、取消、最后输出和进程清理。
- 字符格定位、输入编码、区域稳定判断。
- 迟到/及时终端应答、跨分片查询、suppress 策略和应答 metrics。
- clickText 命中区、inputAndWait 单次输入确认、超时证据和光标条件。
- 真实 PTY 未提交帧点击、区域指纹保护、按页和首尾滚动编码。
- MCP 使用 `colorMode:"truecolor"` 启动，非法 colorMode 诊断包含收到的值。
- 光标可见性/样式/闪烁、截图默认隐藏，以及 resize 后 PNG 网格尺寸；DOM 与 WebGL 两种后端下截图默认隐藏光标均保持，显式 `cursor:"show"` 仍显示；公开引擎并发 `Promise.all` 截图按引擎互斥，默认隐藏、`cursor:"show"` 与区域截图各自遵循自身选项并与串行参考一致，非法区域失败不阻塞后续队列。
- 默认按需视觉层优先 WebGL、显式 `renderer:"dom"` 保持 DOM：块字符条带由整格几何绘制为连续纯色且无周期暗列；注入视觉工厂模拟 WebGL 不可用时回退 DOM 并以实际 renderer 为准；真实 `WEBGL_lose_context.loseContext()` 回归验证上下文丢失后立即（不等待约 3 秒兜底）回退 DOM，`engine.renderer`、`snapshot.render.renderer`、会话/observe/compare 元数据与 DOM 实际截图几何一致，随后写入、滚动、resize、区域截图及 Kitty 负 z 图层继续正常；Kitty 虚拟占位符与负 z 图层在 WebGL 下正确渲染并显式断言实际 renderer。
- OSC 10/11/4/104/110/111 颜色镜像与 xterm 6 一致（`#RGB` nibble 左移、9/12 位 `#`、`rgb:` 1–4 位同宽、堆叠槽位、调色板恢复），OSC 11 各种格式后 WebGL 负 z 图片像素完整可见；显式等于主题默认色的 RGB/调色板背景与反显格在负 z 图片上整格不透明，默认背景仍透出。
- `headless` 录制导出 PNG 帧/GIF 优先 WebGL，结果与 `frames.json` 报告实际 renderer（旧自定义引擎省略）；真实 GIF 解码首帧验证连续纯蓝块条带（非仅 `GIF89a`）；`runProbe` 拒绝非法 renderer 为 `INVALID_ARGUMENT`，`dom`/`headless` 策略保持。
- `doctor` 的运行时、浏览器、PTY、存储和 daemon 检查，以及 daemon 幂等关闭。
- `observe --view compact|full|cells|styled|diff`：打包样式表（精确整数往返、调色板/RGB 填充阈值、两遍流式采集、非 ASCII 空白几何与 diff 标签）、主背景投票（只计非反显格；可见字形计票、近主题空白计票、高对比空白填充不计票、主题背景平票优先、白底 app、DevKit 类 app 底色）、`baselineBackground` 输出与各视图剥离、共享可读分类（显式着色/强调的非实心块按完整游程宽度分档、默认块艺术丢弃、装饰星点/烟花 denylist `✦ ✨ ⭐`、非装饰前景-only 符号/emoji 如 `● ✓ ✗ 🚀` 保留为低信号 35、带背景高亮的 `❯`、bold/italic/bg symbol 80/60/90、vivid/muted 前景文本、非实心强调填充 `fg!==bg`）、`MAX_LOW_SIGNAL_RUNS=24` 摘要与 diff 上限、按优先级 Top-K 的有界摘要与截断降级、可读样式变化 diff（目标字素对齐、非实心填充按完整连续范围判定增长/收缩/平移/换色、块元素按完整连续块游程分档并用 `baseGlyphs` 覆盖同字形亮/暗进度与空格未填充进度的增长/收缩/消失、装饰噪声过滤、high/low 两档准入与 24 条 low 上限及 region 规则、与 `changedLines` 重叠，如选中高亮移动与仅颜色状态切换）、按需会话样式跟踪（含 `inputAndWait` compact 基线、失败 styled 不开启跟踪、pending 截图/PNG/JSON 写入期间取消或超时也不开启）、OSC 11 `themeChanged`/`baselineChanged` 与 `after` 实际新色、整屏 app 底色切换的 `baselineChanged`、headless CLI styled 线上 JSON（省略空 `cells`）、prompt 的 frameId 分支消歧、区域 probeText、MCP 进度/取消、可选 PTY worker、固定字形探针和 JSONL watch。
- CLI 与 MCP 的会话、图片返回及断开清理。
- 并发启动、状态发布失败及服务重启。

测试使用仓库内的独立夹具，不需要外部应用或模型服务。

## 视觉检查

引擎测试将截图输出到 `artifacts/engine/`。查看中文、emoji、空白盲文、
前景背景、字重和行列尺寸；文字断言不能替代视觉检查。

## 性能

运行方式和测量边界见 [PERFORMANCE.md](PERFORMANCE.md)。
基准输出保存在忽略目录 `artifacts/`，不作为通用性能承诺。

## 平台限制

Windows `node-pty 1.2.0-beta.19` 在自然退出后的资源清理中可能由辅助进程输出
`AttachConsole failed`。必须核实进程最终释放，并保留原始诊断。
测试成功不能替代各终端宿主、字体和输入法配置下的验收。
