# 问渠学堂 PPT 下载器

DeepSeek生成

界面

<img width="371" height="320" alt="0c579bce-0d31-464f-ac65-7cc476947f31" src="https://github.com/user-attachments/assets/ada3b71d-b0e5-4316-939f-94807fa3a959" />



一个 **Microsoft Edge / Chrome 扩展**，用于把问渠学堂课程回放左侧的 PPT 一次性下载下来：可以打包成图片 ZIP，也可以直接生成 `.pptx` 演示文稿。

适用页面：

```text
https://classroom.wqxt.cdut.edu.cn/livingroom?course_id=...&sub_id=...
```

## 功能

- **打包下载 PPTX**：把整节课的幻灯片直接生成一个 `.pptx`，每页一张图，可在 PowerPoint / WPS / Keynote 里直接放映、批注、导出 PDF。
- **打包下载 ZIP**：把整节课的幻灯片打包成一个 ZIP（图片按页编号），适合再自行处理。
- **逐页截图（打包下载失效时可使用此功能）**：当页面只提供缩略图或原图接口不可用时，自动逐页点击左侧缩略图并截图。
- 自动检测课程页，右下角默认显示一个小「PPT」按钮，点开才是下载面板，不会遮挡视频；扩展弹窗里也能操作。
- 优先读取页面 Vue 组件里的 `pptimgurl`（原图），其次读取 `/pptnote/v1/schedule/search-ppt` 接口，最后才用缩略图/画布兜底。

> 下载的是课程回放中公开展示的幻灯片图片，不是原始 `.pptx` 文件。生成的 PPTX 同样是「一页一张图」，文字不可编辑。是否允许保存、传播，请以学校和教师的要求为准。

## 安装（Edge）

1. 下载或复制本文件夹到本机，例如：

   ```text
   C:\Users\你的用户名\Documents\wqxt-ppt-downloader
   ```

2. 打开 Edge，地址栏输入：

   ```text
   edge://extensions/
   ```

3. 打开左下角的 **开发人员模式**。
4. 点 **加载解压缩的扩展**，选择上面的文件夹（里面有 `manifest.json` 的那一层）。
5. 打开课程回放页面，右下角会出现一个小「PPT」按钮；点它才展开下载面板（默认收起，不挡视频）。

Chrome 的安装方式相同，地址是 `chrome://extensions/`。

## 使用

1. 打开课程回放，确认左侧「PPT」栏已经展开、缩略图能看到。
2. 点右下角的小「PPT」按钮展开面板，或点浏览器工具栏的扩展图标。
3. 点 **打包下载 PPTX**（想自己处理图片就点 **打包下载 ZIP**）。

文件名：

```text
<课程名>-PPT.pptx     # 演示文稿
<课程名>-PPT.zip      # 图片压缩包
```

ZIP 内的图片按页编号：

```text
slide-001.png
slide-002.png
...
```

PPTX 的版式：

- 16:9 画布（13.333in × 7.5in），一页一张图；
- 图片按原始比例缩放到最大并居中，**不拉伸、不裁切**；
- 图片本身不是 16:9 时（例如 4:3 或竖版），四周留白，底色为白色。

## 常见问题

### 显示「未检测到 PPT」

- 先点左侧竖排的 **PPT** 标签，把缩略图栏展开；
- 等几秒让缩略图加载；
- 点面板里的 **重新检测**；
- 如果仍然不行，点 **逐页截图（打包下载失效时可使用此功能）**。

### 打包很慢 / 有几页失败

- 57 页原图需要逐张读取，通常要几十秒；
- 失败页会自动尝试缩略图；
- 如果大量失败，改用 **逐页截图（打包下载失效时可使用此功能）**。

### 生成的 PPTX 打不开 / 提示修复

- 本扩展生成的是标准 OOXML（`.pptx`），不含宏、不含外部链接；
- 如果 PowerPoint 提示修复，通常是文件被中断写入（下载未完成）——重新下载一次即可；
- WPS、Keynote、Google Slides 也能打开。

### PPTX 里的文字能改吗

- 不能。PPTX 与 ZIP 用的是同一批图片，「一页一张图」，相当于把幻灯片当背景图铺满整页；
- 需要可编辑文字，只能拿到学校/教师提供的原始课件。

### 下载的是缩略图而不是原图

- 说明页面没有把 `pptimgurl` 暴露给当前组件，或接口未返回原图；
- 此时仍会得到可读的幻灯片图片；
- 可在浏览器开发者工具中确认 `.note-ppt_item img` 的 `src` 是否已经是缩略图。

## 实现说明（给维护者）

- `content.js` / `background.js`
  - content script 在隔离世界看不到页面挂在 DOM 上的 `__vue__`，因此由 background 用 `chrome.scripting.executeScript({world:'MAIN'})` 注入读取 Vue 组件树，找 `pptList` / `pptData`，读取 `pptimgurl`、`pptthumb`、`switchTime`。
  - 调同源接口：

    ```text
    GET /pptnote/v1/schedule/search-ppt?course_id=...&sub_id=...&page=1&per_page=100
    ```

    返回 `data.list[].content` 是 JSON 字符串，里面同样有 `pptimgurl` / `pptthumb`。
  - DOM 兜底选择器：`.note-ppt_item`、`.ppt_order`、`.ppt_time`、`img`。
  - 页面画布兜底：左侧 canvas / `#ppt_canvas`。
- `background.js`
  - 提供 `WQXT_FETCH_IMAGE`，在页面 fetch 跨域失败时代取图片，只在本机内存里转换为 data URL；
  - 不再申请 `downloads` 权限，ZIP 由页面内 Blob + `<a download>` 触发，只产生一个下载文件。
- `content.js` 内置极简 ZIP 生成器（store 模式，不压缩），兼容中文文件名；ZIP 与 PPTX 共用同一个写包函数。
- `pptx.js` 负责生成 OOXML 演示文稿，不依赖第三方库：
  - 输出 `[Content_Types].xml`、`_rels`、`ppt/presentation.xml`、母版、空白版式、主题、每页 `slideN.xml` 和对应 `media/imageN.*`；
  - 每页只有一个图片形状，位置按「等比缩放 + 居中」算 EMU（16:9 画布 12192000 × 6858000）；
  - `webp` / `avif` / `svg` 在页面里用 canvas 转成 PNG 再嵌入（PowerPoint 对这几类支持不稳），`png` / `jpg` / `gif` / `bmp` 原样嵌入，避免无谓的体积膨胀。
- 不读取 cookie、localStorage、token，也不向任何外部服务器发送数据。

## 目录结构

```text
wqxt-ppt-downloader/
├── manifest.json
├── background.js
├── pptx.js          # 图片 → .pptx（OOXML）
├── content.js
├── popup.html
├── popup.css
├── popup.js
├── README.md
└── icons/
    ├── icon16.png
    ├── icon32.png
    ├── icon48.png
    └── icon128.png
```
