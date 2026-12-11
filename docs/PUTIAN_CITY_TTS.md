# 莆田城里语音合成测试

管理员或工作人员登录测试站后，可以从原有 `/pronunciation/combine` 播放莆田城里合成音。接口接受 `words`、`ipas` 或 `pinyins`。文字模式默认用词表的连读读音。`style=citation` 选择逐字读音，`style=connected` 选择连读。IPA 和拼音的连读节奏保持输入的调值。音库缺项返回 422 及 `missing`。

两条原接口继续返回供播放器使用的 URL。新合成地址签发后有效 15 分钟，播放时才生成 MP3。合成发布用时效地址经测试后端交付，并支持音频分段读取。测试站普通访问沿用现有合成入口。

## 准备音库

使用含 NumPy 和 SoundFile 的本地环境。导出包包括正在使用的音节和词音、朗读需要的读音索引，以及合成程序直接使用的 16 kHz 单声道片段。可选参数只读取明确采用到合成的版本。

```sh
python tools/pack_city_tts.py /path/to/workbench /private/path/to/putian-pack \
  --listening-db /path/to/live-data/listening.sqlite3
```

生成的 `manifest.json` 和 `audio.f32le` 放在有权限限制的运行目录。打印的 `version` 是 manifest 的 SHA-256。试听答卷、历史候选和原始录音归档留在各自的保管位置。运行包与应用镜像分别发版。

## 服务配置

在保存处理后音库的节点上用已发布的后端镜像运行 `node word/pronunciation/city_tts_server.cjs`。将运行目录只读挂载。`CITY_TTS_MODEL_DIR` 指向音库，`CITY_TTS_EXPECTED_VERSION` 锁定包版本，`CITY_TTS_SHARED_KEY` 从私有配置注入。`/healthz` 返回实际版本。

测试 Django 后端使用 `CITY_TTS_INTERNAL_URL` 调用这项集群内部服务，使用同一份 `CITY_TTS_SHARED_KEY`。`CITY_TTS_PLAYBACK_ORIGIN` 指向测试 API 的 HTTPS 地址。由私有服务提供 MP3 数据，公开入口仅转发 Django 签发的时效地址。
