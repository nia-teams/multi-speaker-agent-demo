# 多说话人实时对话工作台

[English](./README.md) | 简体中文

浏览器采集音频，本机服务完成多说话人转写、说话人区分与 Agent 实时建议。

```sh
npm install @nia-teams/multi-speaker-agent-demo
```

AI 编程助手可加载 `node_modules/@nia-teams/multi-speaker-agent-demo/skills/multi-speaker-agent-demo/SKILL.md`（[skills/multi-speaker-agent-demo/SKILL.md](./skills/multi-speaker-agent-demo/SKILL.md)）。

## 快速开始

需要 Node.js 20.12 或更高版本。在项目目录运行：

```sh
npx @nia-teams/multi-speaker-agent-demo setup
# 在 .env 中填写 ASR_API_KEY 与 LLM_API_KEY。
npx @nia-teams/multi-speaker-agent-demo doctor
npx @nia-teams/multi-speaker-agent-demo start
```

打开 `http://127.0.0.1:18765`，选择输入设备与收音模式，点击「开始收音」。

命令行工具从当前工作目录读取 `.env` 和 `models/eres2net_zh.onnx`。`setup` 根据 `.env.example` 创建配置文件，并下载经 SHA-256 校验的声纹模型；该模型用于单声道分人，双声道按物理声道区分说话人。

仓库目录也提供 `npm run setup`、`npm run doctor` 和 `npm start`。

## 收音与分人模式

| 模式 | 输入设备 | 说话人归属 |
| --- | --- | --- |
| 单声道（`mono`，默认） | 电脑内置麦克风、USB 会议麦克风或 USB 全向麦克风 | 用 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 提取 ERes2Net 声纹向量，会话内聚类分人（上限 2 人或 6 人），首位开口者归为 `SPK_A`（人 A） |
| 双声道（`stereo`） | 双通道无线领夹麦或按左右声道输出的双波束 USB 麦克风 | 左声道为 `SPK_A`（人 A），右声道为 `SPK_B`（人 B） |

默认建议策略以人 A（`SPK_A`）为辅助对象：单声道模式下由被辅助者先开口，双声道模式下由被辅助者使用左声道麦克风。

双声道模式抑制左右串音。误把单麦当双声道输入时，左右声道波形会持续高度一致；服务端检测到后只保留左声道转写，并在页面提示。

声纹用于会话内的发言归属，不作为身份认证依据。

## 架构与音频链路

```text
浏览器 WebAudio（16 kHz PCM16LE）──WS /ws/audio──▶ Qwen Realtime ASR ──▶ 说话人归属（sherpa-onnx 提取 ERes2Net 声纹 / 左右分轨）──▶ @nia-teams/agent-core ──▶ 实时字幕与 Agent 建议
```

- **采集与分帧**：浏览器重采样为 16 kHz PCM16LE，每约 100 ms 发送一帧；单声道为 3200 字节，双声道为左右交错的 6400 字节。单声道启用回声消除、降噪与增益控制；双声道关闭这些处理，保留独立的左右声道。
- **转写与说话人归属**：服务端维护持久转写连接，以 `partial` 返回中间转写，以 `utterance` 返回已结束的发言。单声道按上游语音时间戳从 120 秒 PCM 环形缓冲区提取片段，计算声纹并分配会话内的说话人标识；双声道分别转写左右声道。
- **会话与连接生命周期**：单个进程维护一个内存会话，所有打开页面的浏览器标签页共用同一份会话记录。切换输入或清空记录前，浏览器发送 `stop` 并等待尾部语音提交后的 `stopped` 确认；断线后可在 15 秒内通过 `reconnect=1` 接回原有转写流。浏览器与上游连接最多重试五次，发送队列设有容量上限；重试耗尽后，浏览器停止收音并调用 `/api/mute` 静音会话。

## 配置

服务仅监听本机回环地址 `http://127.0.0.1:<PORT>`（默认端口 `18765`），未内置用户身份认证。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PORT` | `18765` | HTTP 与 WebSocket 端口 |
| `ASR_BASE_URL` | `wss://dashscope.aliyuncs.com/api-ws/v1/realtime` | 实时转写地址 |
| `ASR_MODEL` | `qwen3-asr-flash-realtime` | 转写模型 |
| `ASR_API_KEY` | 空 | 转写凭证；缺失时禁用实时收音 |
| `ASR_LANGUAGE` | `zh` | 识别语言；留空时不向上游指定语言 |
| `ASR_PROMPT` | 空 | 转写热词或领域词汇提示；留空时不发送 |
| `LLM_PROTOCOL` | `openai-completions` | 可选 `openai-completions`、`openai-responses`、`anthropic`、`gemini` |
| `LLM_BASE_URL` | `https://dashscope.aliyuncs.com/compatible-mode/v1`（`openai-completions`） | 模型接口地址；其他协议留空时使用对应协议默认地址 |
| `LLM_MODEL` | `qwen-flash` | Agent 建议模型 |
| `LLM_API_KEY` | 空 | 模型凭证；缺失时禁用 Agent 实时建议 |

`GET /api/state` 提供会话状态；`POST /api/mute`、`/api/capture_mode`、`/api/speaker_mode` 和 `/api/prompt` 分别控制静音、收音模式、说话人上限与建议策略。`POST /api/clear` 清空对话及声纹状态，并轮换 `session_id`。

## 开发

```sh
npm run typecheck
npm test
npm run doctor
npm pack --dry-run
```

## 隐私与许可

转写、对话历史与声纹保存在进程内存中，清空会话或进程退出后释放。音频发送给配置的转写服务，对话发送给配置的模型服务；收音前应取得参会者同意。

基于 MIT 许可证发布；模型与依赖声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
