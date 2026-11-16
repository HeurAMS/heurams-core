# 存储结构图（KiriMemo）

两张图说明「配置 / 学习状态 / 日志」现在分别放在哪、结构长什么样：

| 文件 | 内容 |
| --- | --- |
| store-overview.png / .mmd | 总览：随包资产、SharedPreferences/localStorage 键、应用支持目录文件、进程内存，以及读写与失效关系 |
| store-blob.png / .mmd | 结构：单个存档 StoredCoreSession、客户端设置 ClientSettings 及其子文档字段 |

图的依据（改代码后请同步改图）：

- KiriMemo/mobile/lib/core/core_state_store.dart（会话存档键与 blob 字段）
- KiriMemo/mobile/lib/core/client_settings_store.dart（客户端设置与 diagnostics）
- KiriMemo/mobile/lib/core/core_config_store.dart（kiri.core.config）
- KiriMemo/mobile/lib/core/favorite_store.dart / account_profile_store.dart
- KiriMemo/mobile/lib/core/app_log.dart + log_sink_io.dart（日志文件）
- KiriMemo/mobile/lib/core/kernel_override_store_io.dart（外部内核脚本）
- KiriMemo/mobile/docs/CORE_INTEGRATION.md §3 状态存储标准

## 重新生成

需要 node/npx 与 Chromium。示例使用本机 /usr/bin/chromium：

    cd /tmp && mkdir -p mmd-render && cd mmd-render
    cat > puppeteer.json <<'JSON'
    {"executablePath":"/usr/bin/chromium","args":["--no-sandbox","--disable-setuid-sandbox","--disable-dev-shm-usage"]}
    JSON
    export PUPPETEER_SKIP_DOWNLOAD=1 PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=1
    D=/home/pluv/Documents/开发/个人项目/HeurAMS/heurams-core/docs/diagrams
    npx -y @mermaid-js/mermaid-cli@11 -p puppeteer.json -i "$D/store-overview.mmd" -o "$D/store-overview.png" -b white -w 2200
    npx -y @mermaid-js/mermaid-cli@11 -p puppeteer.json -i "$D/store-blob.mmd"     -o "$D/store-blob.png"     -b white -w 1900
