# 问渠学堂 PPT 下载器

一个 **Microsoft Edge / Chrome 扩展**，把问渠学堂课程回放左侧的 PPT 幻灯片一次性下载为 ZIP 压缩包或 PDF 文档。

适用页面：

```text
https://classroom.wqxt.cdut.edu.cn/livingroom?course_id=...&sub_id=...
```

> 下载的是课程回放中公开展示的**幻灯片图片**，不是原始 `.pptx` 文件。是否允许保存、传播，请以学校和教师的要求为准。

界面：

<img width="371" height="320" alt="0c579bce-0d31-464f-ac65-7cc476947f31" src="https://github.com/user-attachments/assets/ada3b71d-b0e5-4316-939f-94807fa3a959" />

## 功能特性

- **ZIP 批量导出**：整节课幻灯片打包为一个 ZIP，图片按页编号，文件名自动带课程名与场次。
- **PDF 导出**：整节课幻灯片合成为一个 PDF，每页一张幻灯片，页面比例与原图一致。
- **可选的保守内容去重**：勾选后自动去除内容完全相同的重复页；**默认关闭**，不勾选时下载行为与原版完全一致（详见[去重说明](#去重说明)）。
- **课程与场次识别**：自动读取回放页的课程名与会话标签，用于面板展示和导出文件命名；取不到时使用确定性回退文件名。
- **逐页截图兜底**：页面只提供缩略图或原图接口不可用时，自动逐页点击左侧缩略图并截图打包。
- **双入口**：课程页右下角的浮动面板（默认收起，不遮挡视频）与浏览器工具栏弹窗，功能一致、互斥防并发。
- 幻灯片来源按优先级自动选择：页面 Vue 数据（原图）→ 同源接口 → 左侧缩略图 / 页面画布兜底。

## 安装

1. 下载或复制本项目文件夹到本机，例如 `C:\Users\你的用户名\Documents\wqxt-ppt-downloader`。
2. 打开 Edge，地址栏输入 `edge://extensions/`，打开左下角 **开发人员模式**。
3. 点 **加载解压缩的扩展**，选择含 `manifest.json` 的项目文件夹。
4. 打开课程回放页面，右下角出现小「PPT」按钮即安装成功。

Chrome 安装方式相同，地址是 `chrome://extensions/`。

修改代码后，在扩展管理页点击对应扩展的 **重新加载**，并刷新课程页面使新的 content script 生效。

## 使用方法

1. 打开课程回放，展开左侧「PPT」栏，等缩略图加载出来。
2. 点右下角小「PPT」按钮展开面板（或点工具栏扩展图标打开弹窗）。扩展会自动检测幻灯片数量；没有检测到时点 **重新检测**。
3. 需要去除重复页时，勾选「去除不同时间出现的相同幻灯片」（**默认不勾选**，勾选状态在每次导出开始时确定，导出期间勾选框禁用）。
4. 点 **打包下载 ZIP** 或 **下载 PDF**；打包失效时用 **逐页截图**。文件直接保存到浏览器下载目录，面板日志区显示进度与结果。

导出文件名由课程名与会话标签自动生成（取自当前回放页实时数据）：

| 场景 | ZIP | PDF |
|---|---|---|
| 课程与场次齐全 | `岩浆岩岩石学(B)-2026-10-10第5-6节.zip` | `岩浆岩岩石学(B)-2026-10-10第5-6节.pdf` |
| 场次标签缺失 | `岩浆岩岩石学(B)-PPT.zip` | `岩浆岩岩石学(B)-PPT.pdf` |
| 全部缺失（确定性回退） | `问渠课程-PPT.zip` | `问渠课程-PPT.pdf` |

逐页截图的 ZIP 在上述基础上追加 `-截图` 后缀，例如 `岩浆岩岩石学(B)-2026-10-10第5-6节-截图.zip`。

ZIP 内图片按页编号（`slide-001.png`、`slide-002.png`…）：未勾选去重时按原始页序编号、失败页保留编号空洞；勾选去重时对实际写入的图片连续编号。

## 去重说明

判定原则：**只删除能证明内容完全相同的图片**，数据完整性优先于去重效率；去重按每次导出独立进行，不产生额外网络请求。

勾选后，满足以下条件之一即认定为同一张图，保留播放顺序中**第一次出现**的页面：

1. **字节级相同**：SHA-256（浏览器原生 Web Crypto）完全一致，与 URL、文件名无关；同一文件的动图同样适用。
2. **像素级相同**：编码或元数据不同（如 PNG(RGBA) 与 PNG(RGB)、注释不同），但解码后尺寸与全部像素完全一致——仅限**所有像素均完全不透明**且不超过 16MP 内置上限的图片；解码统一按 EXIF 方向处理。

以下情况**一定保留**：

- 版式相似但内容有差异（哪怕只差 1 个像素）或感知哈希"看起来差不多"；
- 含半透明像素的图片（只做字节级比对）；
- 动图（GIF / APNG / 动图 WebP）帧内容不同的——动图检测以文件签名和容器结构为准（APNG 解析 `acTL`、WebP 校验 RIFF 与动画位），AVIF/HEIF、损坏或未知格式一律保守按"可能动图"处理，只做字节级比对；
- 任何一步处理失败（哈希、解码、像素读取）的图片**原样保留**，绝不误删。

**缩略图出处的保守限制**：只有成功取回且地址异于缩略图的原图才参与内容比对。原图失败改用缩略图兜底的页面、以及页面数据里 `full` 字段实为缩略图填充的页面，一律保守保留且不登记哈希——两张不同页面即使兜底到相同的缩略图也都会保留。

日志会分别报告重复页与失败页（严格分开统计，有缺失时日志为警告色）：

```text
ZIP 已生成：40 页，去除 3 张完全相同的重复页，第 12、18 页读取失败。
```

## PDF 导出说明

- 一张幻灯片对应 PDF 一页，页序与幻灯片顺序一致。
- 页面尺寸按**短边 540pt、长边不超过 960pt** 等比换算（16:9 → 960×540pt，4:3 → 720×540pt），图片铺满页面，不拉伸、不裁切。
- **JPEG / PNG 优先原始字节直接嵌入**（不重新压缩）；WebP、GIF、BMP 等其他支持格式由浏览器解码（统一 EXIF 方向）后转为 PNG 嵌入；个别直嵌失败的页自动尝试转换兜底。
- **动图按静态页面处理，只保留第一帧**，日志中会注明动图页数。
- 去重语义与 ZIP 完全一致，且始终在**原始图片字节**上判定（转换得到的 PNG 字节不参与去重）。
- 失败页直接跳过（不插入空白页），日志报告失败页序号；全部失败时不产出 PDF。
- AVIF 走与其他格式相同的浏览器解码转换路径；该格式的浏览器端验证**尚未执行**（无法合成有效测试样本）。

## 验证与测试

自动化测试（Node 内置框架，零第三方依赖）：

```bash
node --test tests/dedupe.test.js tests/export-name.test.js tests/pdf-doc.test.js tests/pdf-image.test.js tests/runtime.test.js tests/wiring.test.js
```

真实浏览器验证（无头 Edge/Chrome，夹具全部为程序合成）：

```bash
node tests/browser/run.js
```

当前基线：**Node 129/129，Edge 浏览器 32/32**。

| 测试文件 | 用例数 | 覆盖范围 |
|---|---|---|
| `tests/dedupe.test.js` | 35 | 去重判定、动图与半透明保护、损坏格式保守处理、失败兜底 |
| `tests/export-name.test.js` | 13 | 文件名清洗、截断、四种导出形态与回退规则 |
| `tests/pdf-doc.test.js` | 13 | PDF 装配：页数/页序/尺寸/比例、异常拒绝、`PDFDocument.load()` 重解析 |
| `tests/pdf-image.test.js` | 14 | 格式签名识别、直嵌判定、EXIF/渐进式/交错转换触发、转换失败处理 |
| `tests/runtime.test.js` | 27 | vm 沙箱驱动真实导出函数：会话守卫、去重语义、失败与 busy 恢复 |
| `tests/wiring.test.js` | 27 | 源代码契约：选项接线、生命周期守卫、manifest 顺序、无新增权限 |

手动验证（真实课程页面）：

1. 加载扩展，打开一节回放，确认面板能检测到幻灯片。
2. 分别执行 ZIP 与 PDF 导出，核对文件名、页数与页面顺序。
3. 勾选与取消勾选去重各导出一次，另测一次逐页截图。
4. 确认扩展弹窗与页面面板都能正常发起导出并跟踪进度。

## 常见问题

### 显示「未检测到 PPT」

先点左侧竖排的 **PPT** 标签展开缩略图栏，等几秒让缩略图加载，再点面板里的 **重新检测**；仍不行时改用 **逐页截图**。

### 导出很慢 / 有页面失败

整节课原图需逐张读取，通常需要几十秒；读取失败的页会自动尝试缩略图兜底。大量失败时改用 **逐页截图**。

### 下载的是缩略图而不是原图

说明页面没有把原图地址暴露给当前组件、或接口未返回原图。此时仍能得到可读的幻灯片图片；可在开发者工具中确认 `.note-ppt_item img` 的 `src` 是否为缩略图。

### PDF 导出异常

- 提示「PDF 模块未加载」：在扩展管理页 **重新加载** 扩展并刷新课程页面；
- 全部页面处理失败：确认网络能加载幻灯片图片，或改用 **逐页截图**；
- 动图幻灯片只保留首帧，属预期行为；部分页面失败时 PDF 仍会生成，日志中列出失败页。

## 开发者说明

### 架构

- **content.js**（隔离世界）：检测幻灯片来源（Vue 数据 → `/pptnote/v1/schedule/search-ppt` 接口 → `.note-ppt_item` 缩略图 → 页面画布）、驱动 ZIP/PDF/截图三种导出、内置极简 ZIP 生成器（store 模式，兼容中文文件名）、渲染浮动面板。
- **background.js**：`chrome.scripting` 以 MAIN world 注入读取页面 Vue 组件数据（隔离世界看不到 `__vue__`）与课程/会话元数据（`.living-page-wrapper` 的 `courseName`/`subTitle`，带 8 次有界重试自动补齐）；跨域时代取图片为 data URL。
- **导出生命周期**（三种导出一致）：入口同步冻结选项并占用 busy → 捕获会话 URL → 收集并校验会话 → 刷新元数据 → 不可变快照 → 逐页处理（前后双重会话守卫，导航即中止）→ 生成文件 → try/finally 恢复 busy；SPA 导航期间推迟重新检测，导出结束后补检。

### 模块职责

| 模块 | 职责 |
|---|---|
| `dedupe.js` | 保守去重：Web Crypto SHA-256 字节级 + `createImageBitmap`/`OffscreenCanvas` 像素级（仅静态、全不透明、≤16MP）；仅勾选时创建，未勾选不做任何哈希/解码 |
| `export-name.js` | 文件名纯函数：清洗 Windows 非法字符与保留设备名、按码点截断、确定性回退；kind 支持 `zip` / `screenshot` / `pdf` |
| `pdf-image.js` | 依据文件签名识别格式（不信任 MIME）；JPEG/PNG 直嵌（EXIF 方向≠1、渐进式/CMYK JPEG、交错 PNG 例外）；其余格式 `createImageBitmap`（EXIF from-image）→ `OffscreenCanvas` 转 PNG，动图取首帧；SVG 经 data URL 光栅化；`bitmap.close()` 在 finally 中必达 |
| `pdf-doc.js` | PDF 装配：`createPdfBuilder()` → `addImage()`（先嵌入后加页，嵌入失败不留空白页）→ `save()`（空文档禁保存）；默认走全局 `PDFLib`，支持测试注入 |
| `vendor/pdf-lib.min.js` | `pdf-lib@1.17.1` 官方 UMD 构建，原样本地打包（MIT，见 `vendor/pdf-lib.LICENSE`），运行时零网络请求 |

### 测试

运行方式见[验证与测试](#验证与测试)。各测试的详细覆盖范围见各测试文件头部注释；`tests/browser/run.js` 通过 CDP 驱动本机无头 Edge/Chrome，所有夹具均为程序合成，不访问真实课程内容。

### 权限与隐私

- 权限仅 `activeTab` 与 `scripting`，宿主限定为 `*.wqxt.cdut.edu.cn`；无 `downloads` 权限（导出由页面内 Blob + `<a download>` 触发）。
- 所有请求复用当前浏览器会话；不读取、不保存、不上传 cookie、localStorage、token 或任何登录凭据，不向外部服务器发送数据。

## 项目结构

```text
wqxt-ppt-downloader/
├── manifest.json        # MV3 清单（权限、注入顺序）
├── background.js        # Service worker：MAIN world 注入、图片代取
├── content.js           # 内容脚本：检测、三种导出、浮动面板
├── dedupe.js            # 保守内容去重
├── export-name.js       # 导出文件名纯函数
├── pdf-image.js         # 图片格式识别与转换
├── pdf-doc.js           # PDF 装配
├── vendor/
│   ├── pdf-lib.min.js   # pdf-lib@1.17.1 官方 UMD 构建
│   └── pdf-lib.LICENSE  # MIT 许可
├── popup.html / popup.css / popup.js   # 扩展弹窗
├── icons/               # 扩展图标
└── tests/               # 自动化测试（Node 内置框架，零依赖）
    ├── dedupe.test.js / export-name.test.js
    ├── pdf-doc.test.js / pdf-image.test.js
    ├── runtime.test.js / wiring.test.js
    ├── helpers/         # 测试夹具构造器（png / jpeg / gif / bmp / png-decode）
    └── browser/         # 无头 Edge/Chrome 验证（harness.html / harness.js / run.js）
```
