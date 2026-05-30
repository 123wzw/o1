# 🧬 Genome Aligner Viewer

基于 Rust/Wasm 的基因组序列比对与可视化系统，实现内存级的 Smith-Waterman 算法和 IGV 风格的堆叠条形图展示。

## 架构概览

```
┌─────────────────────────────────────────────────────────────┐
│                        前端 (React)                          │
│  ┌─────────────┐  ┌─────────────┐  ┌────────────────────┐   │
│  │ Canvas 渲染器│  │ Wasm 模块    │  │ WebSocket 客户端   │   │
│  │ (IGV 风格)   │  │ (Rust 编译)  │  │ (分片数据接收)     │   │
│  └─────────────┘  └─────────────┘  └────────────────────┘   │
└──────────────────────────────────┬──────────────────────────┘
                                   │ WebSocket / HTTP
┌──────────────────────────────────┴──────────────────────────┐
│                     后端 (Node.js)                           │
│  ┌─────────────┐  ┌─────────────┐  ┌────────────────────┐   │
│  │ 静态资源服务 │  │ WebSocket   │  │ FASTA 索引读取器   │   │
│  │             │  │ 服务        │  │ (64KB 分片传输)    │   │
│  └─────────────┘  └─────────────┘  └────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
```

## 核心功能

### 🔬 算法层 (Rust + Wasm)
- **Smith-Waterman 局部比对算法**：简化版实现，支持自定义匹配/错配/空位罚分
- **批量比对**：支持多条序列同时比对，充分利用 Wasm 性能
- **覆盖度计算**：生成 pileup 格式的覆盖度数据，包含各碱基分布
- **文件解析**：内置 FASTA 和 SAM 格式解析器

### 📊 可视化层 (Canvas)
- **IGV 风格堆叠条形图**：三层展示结构（覆盖度 + 比对序列 + 参考序列）
- **覆盖度轨道**：按碱基颜色分层显示的柱状图，直观展示测序深度
- **比对轨道**：显示每条 read 的比对位置、方向和碱基序列
- **参考轨道**：高亮显示参考基因组碱基
- **坐标标尺**：动态刻度，支持 K/M 单位显示

### 🎮 交互功能
- **滚轮缩放**：以鼠标位置为中心进行缩放（10bp - 1Mbp 范围）
- **拖拽平移**：按住鼠标左键拖动浏览基因组区域
- **按钮控制**：提供缩放/平移快捷按钮
- **实时渲染**：60fps 流畅动画

### 🔄 数据传输
- **WebSocket 流式传输**：64KB 分片传输大基因组文件
- **FASTA 索引支持**：基于 .fai 文件的随机访问
- **本地文件上传**：支持直接加载本地 FASTA/SAM 文件

## 目录结构

```
o1/
├── wasm/                          # Rust + Wasm 核心算法
│   ├── Cargo.toml                 # Rust 依赖配置
│   └── src/
│       └── lib.rs                 # 核心算法实现
├── server/                        # Node.js 后端服务
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       └── index.ts               # Express + WebSocket 服务
├── client/                        # React 前端应用
│   ├── package.json
│   ├── tsconfig.json
│   ├── vite.config.ts
│   ├── index.html
│   └── src/
│       ├── main.tsx               # 应用入口
│       ├── App.tsx                # 主应用组件
│       ├── types.ts               # TypeScript 类型定义
│       ├── wasm.ts                # Wasm 模块封装
│       ├── websocket.ts           # WebSocket 客户端
│       ├── renderer/
│       │   └── GenomeRenderer.ts  # Canvas 渲染器
│       └── components/
│           └── GenomeViewer.tsx   # 基因组浏览器组件
├── data/                          # 示例数据
│   ├── example.fasta              # 示例参考基因组
│   ├── example.fasta.fai          # FASTA 索引
│   └── example.sam                # 示例比对结果
└── package.json                   # 根工作区配置
```

## 快速开始

### 前置要求

- **Rust** (1.70+)：https://rustup.rs/
- **wasm-pack**：`cargo install wasm-pack`
- **Node.js** (18+)：https://nodejs.org/
- **npm** 或 **pnpm**

### 安装依赖

```bash
# 安装根依赖
npm install

# 安装各子项目依赖
cd server && npm install
cd ../client && npm install
```

### 编译 Wasm 模块

```bash
# 在项目根目录
npm run build:wasm
```

这将编译 Rust 代码为 Wasm 模块，并输出到 `client/src/wasm/` 目录。

### 启动开发服务

```bash
# 同时启动后端和前端开发服务器
npm run dev
```

或者分别启动：

```bash
# 终端 1：启动后端服务 (端口 3001)
cd server && npm run dev

# 终端 2：启动前端开发服务器 (端口 3000)
cd client && npm run dev
```

### 生产构建

```bash
# 完整构建
npm run build

# 启动生产服务器
npm start
```

## 使用说明

### 1. 加载示例数据

点击 "Load Demo" 按钮加载内置演示数据，立即查看比对效果。

### 2. 加载本地文件

1. 点击 FASTA 文件选择器，选择参考基因组文件 (.fa / .fasta)
2. 点击 SAM 文件选择器，选择比对结果文件 (.sam)
3. 系统自动运行 Wasm 比对并显示结果

### 3. 从服务器流式加载大文件

```javascript
// 通过 WebSocket 注册 FASTA 文件
const fileId = await ws.registerFile(
  '/path/to/genome.fasta',
  '/path/to/genome.fasta.fai'
);

// 流式加载指定区域
ws.streamSequence(
  fileId,
  'chr1',
  1000000,
  2000000,
  (chunk) => console.log(`Received chunk ${chunk.chunkIndex}`),
  () => console.log('Streaming complete'),
  (error) => console.error(error)
);
```

## 核心 API

### Rust/Wasm API

```rust
// 创建比对器
let sw = SmithWaterman::new(2, 2, 3, 1);

// 单条序列比对
let result = sw.align("ATCGATCG", "ATCGATCGATCG");

// 批量比对
let results = sw.align_batch(queries, reference, ref_start);

// 计算覆盖度
let coverage = sw.compute_coverage(alignments, reference, start, end);

// 解析文件
let fasta = parse_fasta(fasta_data);
let sam = parse_sam(sam_data);
```

### TypeScript API

```typescript
// 初始化 Wasm
await initWasm();

// 创建比对器
const sw = createSmithWaterman(2, 2, 3, 1);

// 运行比对
const { alignmentRegions, coverageTrack } = await runAlignment(
  querySequences,
  reference,
  refStart
);

// WebSocket 连接
const ws = new GenomeWebSocket('ws://localhost:3001/ws');
await ws.connect();
```

### Canvas 渲染器 API

```typescript
const renderer = new GenomeRenderer(canvasElement, {
  showCoverage: true,
  showAlignments: true,
  showReference: true,
  coverageHeight: 100,
  alignmentHeight: 12,
});

renderer.setViewport({ chrom: 'chr1', start: 0, end: 1000, pixelWidth: 1000 });
renderer.render(coverage, alignments, reference);
renderer.renderRuler();
```

## 性能特点

| 组件 | 性能指标 | 说明 |
|------|---------|------|
| 序列比对 | ~1M 碱基/秒 | Wasm 优化的 Smith-Waterman |
| 渲染帧率 | 60 FPS | Canvas 批量绘制 |
| 内存占用 | < 100MB | 流式加载，按需渲染 |
| 传输延迟 | < 100ms | 64KB 分片，WebSocket 传输 |

## 配色方案

| 碱基 | 颜色 | 十六进制 |
|------|------|----------|
| A | 绿色 | `#00FF00` |
| C | 蓝色 | `#0000FF` |
| G | 橙色 | `#FFA500` |
| T | 红色 | `#FF0000` |
| N | 灰色 | `#808080` |
| Forward | 浅蓝 | `#6699cc` |
| Reverse | 红棕 | `#cc6666` |

## 技术栈

**算法层：**
- Rust 1.70+
- wasm-bindgen / wasm-pack
- serde / serde-wasm-bindgen

**后端：**
- Node.js 18+
- Express
- WebSocket (ws 库)
- TypeScript

**前端：**
- React 18
- TypeScript
- Vite
- Canvas 2D API

## 开发说明

### Rust 代码测试

```bash
cd wasm
cargo test
wasm-pack test --headless --chrome
```

### TypeScript 类型检查

```bash
cd client && npx tsc --noEmit
cd server && npx tsc --noEmit
```

### 代码格式化

```bash
# Rust
cd wasm && cargo fmt

# TypeScript
npx prettier --write "**/*.ts" "**/*.tsx"
```

## 扩展功能建议

- [ ] BAM 格式支持（二进制 SAM）
- [ ] BED 基因注释轨道
- [ ] VCF 变异位点显示
- [ ] 多样本比较视图
- [ ] 导出 PNG/SVG 图像
- [ ] WebGL 硬件加速渲染
- [ ] SharedArrayBuffer 多线程比对
- [ ] WebGPU 加速

## License

MIT
