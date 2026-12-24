/** 样式观察夹具：真实 raw PTY；菜单与状态词文字恒定，按键只改变样式，光标停在固定位置。 */
if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("PTY required");
process.stdin.setRawMode(true);

const ESC = "\x1b";
const RESET = `${ESC}[0m`;
/** 每次重绘后把光标放回第 5 行第 1 列并显示，保证仅有样式变化时不触发 cursorChanged。 */
const PARK_CURSOR = `${ESC}[5;1H${ESC}[?25h`;
const ITEMS = ["Option A", "Option B", "Option C"];
let selected = 0;
let statusRed = false;
let descriptionUpdated = false;
let phase = 0;

/**
 * 第 10 行（y=9）的装饰动画：星点 `. + #` 前景色、暗背景渐变空白、fg===bg 的实心块、
 * 彩色圆角线框/盲文。所有像素每帧（phase）都在变，但都只是装饰，不应进入 styles 或 styleChanges。
 * 列宽：星点 24 + 暗渐变 16 + 实心块 2 + 线框 6 + 盲文 2 = 50 列。
 */
const STAR_PATTERN = ". + # ";
const STAR_COLORS = ["51;65;92", "61;77;107", "71;90;122", "81;103;137", "91;116;152", "101;129;167"];
/** 两种暗背景都贴近主题主背景 #101114（通道差 ≤ 14 < MIN_FILL_CONTRAST），宽度 8 也不应作为强调填充。 */
const GRADIENT_SHADES = ["21;22;28", "23;23;34"];
const SOLID_SHADES = ["51;85;119", "58;95;133", "65;105;147"];
const BORDER_COLORS = ["255;95;135", "255;175;95", "95;215;255"];
const BRAILLE_COLORS = ["135;175;255", "175;135;255"];

function animationRow(): string {
  let line = "";
  for (let index = 0; index < 24; index += 1) {
    const glyph = STAR_PATTERN[index % STAR_PATTERN.length]!;
    const color = STAR_COLORS[(index + phase) % STAR_COLORS.length]!;
    line += `${ESC}[38;2;${color}m${glyph}`;
  }
  line += RESET;
  for (let index = 0; index < 16; index += 1) {
    const group = Math.floor(index / 8);
    const shade = GRADIENT_SHADES[(group + phase) % GRADIENT_SHADES.length]!;
    line += `${ESC}[48;2;${shade}m `;
  }
  line += RESET;
  const solid = SOLID_SHADES[phase % SOLID_SHADES.length]!;
  line += `${ESC}[38;2;${solid};48;2;${solid}m██${RESET}`;
  const border = BORDER_COLORS[phase % BORDER_COLORS.length]!;
  line += `${ESC}[38;2;${border}m╭─╮╰─╯${RESET}`;
  const braille = BRAILLE_COLORS[phase % BRAILLE_COLORS.length]!;
  line += `${ESC}[38;2;${braille}m⣾⣽${RESET}`;
  return line;
}

function descriptionRow(): string {
  return descriptionUpdated ? "Plain description text updated" : "Plain description text";
}

function menuRow(): string {
  let line = "  ";
  ITEMS.forEach((item, index) => {
    if (index > 0) line += "    ";
    // 选中项把两侧空格一起反显；未选中项文字与列位置完全相同，只有样式不同。
    line += index === selected ? `${ESC}[7m ${item} ${RESET}` : ` ${item} `;
  });
  return `${line}  `;
}

function statusRow(): string {
  return statusRed ? `${ESC}[31mSTATUS${RESET}` : `${ESC}[32mSTATUS${RESET}`;
}

function positionedRow(y: number, content: string): string {
  return `${ESC}[${y + 1};1H${RESET}${content}${RESET}`;
}

function drawAll(): void {
  const rows = [
    `${ESC}[1m中文标题${RESET}`, // y=0：加粗 CJK 标题（8 列）
    descriptionRow(), // y=1：默认样式说明文字，不应出现在 styles
    `${ESC}[31mERROR${RESET} ${ESC}[32mOK${RESET}`, // y=2：彩色文字
    menuRow(), // y=3：反显选中项，左右方向键只重绘此行
    "", // y=4：固定光标停放行
    statusRow(), // y=5：绿色/红色状态词，按 t 只换颜色
    `${ESC}[48;2;35;35;56m CHIP ${RESET}`, // y=6：带背景色的有意义文本
    [
      `${ESC}[38;2;50;60;90m.${RESET}`,
      `${ESC}[38;2;50;60;90m.${RESET}`,
      `${ESC}[38;2;50;60;90m.${RESET}`,
      `${ESC}[38;2;255;255;255;48;2;255;255;255m████${RESET}`,
      `${ESC}[38;2;0;119;255;48;2;28;28;42m▄▄▄▄${RESET}`,
    ].join(" "), // y=7：装饰噪点、实心块与彩色进度块
    `${ESC}[3;4mNote${RESET}`, // y=8：斜体 + 下划线
    animationRow(), // y=9：持续变化的纯装饰动画（星点/暗渐变/实心块/彩色线框/盲文）
  ];
  process.stdout.write(
    `${ESC}[?25l${ESC}[2J${ESC}[H${rows.map((row, y) => positionedRow(y, row)).join("")}${PARK_CURSOR}`
  );
}

function redrawMenu(): void {
  process.stdout.write(`${positionedRow(3, menuRow())}${PARK_CURSOR}`);
}

function redrawStatus(): void {
  process.stdout.write(`${positionedRow(5, statusRow())}${PARK_CURSOR}`);
}

function redrawDescription(): void {
  process.stdout.write(`${positionedRow(1, descriptionRow())}${PARK_CURSOR}`);
}

drawAll();

// 动画只重绘 y=9 的装饰行；文字、可读样式、光标停放位置都保持不变，用来验证 diff/summary 对装饰噪声免疫。
setInterval(() => {
  phase += 1;
  process.stdout.write(`${positionedRow(9, animationRow())}${PARK_CURSOR}`);
}, 60);

process.stdin.on("data", (data: Buffer) => {
  const value = data.toString();
  if (value.includes("\x11")) {
    process.stdout.write(RESET);
    process.stdin.setRawMode(false);
    process.exit(0);
  }
  for (let index = 0; index < value.length; index += 1) {
    const rest = value.slice(index);
    if (rest.startsWith(`${ESC}[C`)) {
      if (selected < ITEMS.length - 1) {
        selected += 1;
        redrawMenu();
      }
      index += 2;
    } else if (rest.startsWith(`${ESC}[D`)) {
      if (selected > 0) {
        selected -= 1;
        redrawMenu();
      }
      index += 2;
    } else if (value[index] === "t") {
      statusRed = !statusRed;
      redrawStatus();
    } else if (value[index] === "u") {
      // 默认样式说明文字变化：验证普通文本 diff 在样式采集开启后仍然正常，且不产生 styleChanges。
      descriptionUpdated = !descriptionUpdated;
      redrawDescription();
    }
  }
});
process.stdin.resume();
