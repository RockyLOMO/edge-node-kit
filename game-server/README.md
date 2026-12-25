# 星语小镇服务端（账号、会话、权威存档）

只负责三件事：账号注册 / 登录 / 单有效会话，角色存档的读写与版本校验，照片图片的按哈希存取。
游戏规则、玩法和素材全部在浏览器本地运行，服务端不运行任何游戏逻辑。

- 运行时：Node.js 24.22.2（内置 `node:sqlite`、内置异步 scrypt）、Fastify 5.12.8、@fastify/cookie 11.1.5、@fastify/static 11.0.0
- 数据：一个 SQLite 文件（WAL），默认在 `game-server/data/`，这个目录不会进版本库
- 默认只监听 `127.0.0.1:4180`

## 本地一键启动

在仓库根目录：

```powershell
npm run dev:full        # 同时起服务端（4180）和游戏开发服务器（5173，/api 代理到服务端）
```

或者只起服务端（提供接口和 `game-client/dist` 的静态页面，需要先在 `game-client/` 里 `npm run build`）：

```powershell
npm run dev:server      # 直接运行 TypeScript 源码
# 或
npm run build:server && npm --prefix server start    # 编译后运行 dist/server/src/main.js
```

双击仓库根目录的 `start-server.bat` 也行：缺依赖就装、缺构建产物就构建，然后启动并打开 `http://127.0.0.1:4180/xiaowang/`。

注册是开放的：不需要邀请码，只受每个 IP 每小时 5 次的注册限流（`REGISTER_PER_HOUR`）约束。

## 环境变量

全部见 [`.env.example`](.env.example)。常用的几个：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `4180` | 监听地址和端口 |
| `DATA_DIR` | `game-server/data` | 数据库和备份 |
| `STATIC_DIR` | `../game-client/dist` | 游戏静态文件；`0` = 不提供页面 |
| `BASE_PATH` | `/xiaowang` | 额外的子路径部署；`/` = 只有根路径 |
| `COOKIE_SECURE` | `auto` | `auto` / `true` / `false` |
| `TRUST_PROXY` | 空 | 反代在同机时填 `loopback`，否则不信任任何代理头 |
| `SESSION_TTL_HOURS` / `REMEMBER_TTL_DAYS` | `24` / `30` | 会话有效期 |
| `MAX_CHARACTERS` | `4` | 一个账号最多几个角色 |
| `BACKUP_KEEP` | `5` | 每个角色保留几份历史备份 |
| `WEATHER_DEFAULT_CITY` | 空 | 拿不到可信的访问者地址时显示哪座城市（50 号起它不再抢在自动定位前面）；空 = 用家庭中枢自己的默认城市 |
| `WEATHER_UPSTREAM` | 空 | `off` = 不连天气上游，接口如实返回 503；`fixture` = 返回一份固定的天气，只给端到端测试用（见下） |
| `WEATHER_FORWARD_CLIENT_IP` | `off` | `on` = 把访问者的公网 IP 转给家庭中枢做天气定位；打开前必须先确认整条代理链可信（见「部署」） |
| `HUB_CREDENTIALS_FILE` | `.ci-keys\services.json` | 凭据文件：服务名 → `defaults` + `projects`（项目名 → 键值）；见 `src/phone/hub.ts` |
| `HUB_PROJECT` | `xiaowang` | 读凭据文件里哪个项目 |
| `HUB_BASE_URL` | `https://git.example.invalid:6410` | 家庭中枢地址（聊天和天气共用）；设了就盖过文件 |
| `HUB_USERNAME` / `HUB_PASSWORD` / `HUB_TOKEN` | 空 | 家庭中枢账号或长期令牌；一般写在凭据文件里，这里填了就盖过文件；都没有 = 聊天不启用 |
| `TTS_PROXY` | 空 | 微软在线语音用的 HTTP 代理；只影响居民回复的朗读 |

## 管理员命令（只能在本机用）

```powershell
cd server
npm run admin:reset-password -- <用户名> <新密码>    # 重置密码，并吊销这个账号的全部会话
npm run admin:backup                                 # SQLite 在线备份（不停服务），写到 data/backups/
npm run admin:backup -- D:\somewhere\backup.sqlite   # 备份到指定文件
npm run admin:restore -- <备份文件> --overwrite       # 用备份替换数据库：先停掉服务端再执行
```

备份用的是 SQLite 的在线备份接口，得到的是一份一致的快照，不是直接复制正在写入的文件。
恢复会先校验备份（完整性、迁移版本），把现有数据库改名留底（`.replaced`），再放新文件，并删掉旧库留下的 `-wal` / `-shm`。

## 部署（单容器 + HTTPS 反向代理）

```powershell
Copy-Item server\.env.example server\.env     # 按需修改；注册不需要邀请码
docker compose -f server/compose.yaml up -d --build
```

- 容器里监听 `0.0.0.0:4180`，但宿主机只映射到 `127.0.0.1:4180`；数据在命名卷 `dreamtown-data`（容器内 `/data`）。
- 对外必须经过 HTTPS 反向代理。Service Worker（离线重开）和 `crypto.subtle`（照片去重）只在 HTTPS 或 localhost 下可用；
  用 HTTP 的局域网地址访问时游戏能玩、能存档，但不能离线重开，照片会内嵌在存档里上传。
- 反代要在同一台机器上（`TRUST_PROXY=loopback`），并透传 `Host`、`X-Forwarded-Proto`。
  这样服务端才知道请求是 HTTPS（Cookie 才会带 `Secure`），CSRF 的 Origin 检查才能对上。

Caddy（自动证书）示例：

```caddyfile
town.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:4180
}
```

Nginx 示例（证书路径换成自己的）：

```nginx
server {
    listen 443 ssl http2;
    server_name town.example.com;
    ssl_certificate     /etc/ssl/town/fullchain.pem;
    ssl_certificate_key /etc/ssl/town/privkey.pem;
    client_max_body_size 30m;          # 一个存档包最大 24 MiB
    location / {
        proxy_pass http://127.0.0.1:4180;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

健康检查：`GET /healthz`（以及 `${BASE_PATH}/healthz`、`/api/v1/healthz`）返回 `{"ok":true}`，不暴露任何数据。

真实天气默认按访问者的公网 IP 定位（50 号）。家庭中枢只信任它自己入口 Nginx（`192.168.31.4`）转来的 `X-Forwarded-For`，
所以这条链要成立，必须是「玩家 → 入口反代（覆盖外来的转发头）→ xiaowang（`TRUST_PROXY` 只信任这个反代）→ 中枢（经可信的内部入口）」，
并且 xiaowang 设了 `WEATHER_FORWARD_CLIENT_IP=on`。链路没有核实之前不要打开：关着的时候服务端如实把城市标成兜底城市（`locationMode: fallback`），
界面会提示「按网络定位，可能不准」，家长可以手动选城市；绝不放宽成「信任所有代理」。

端到端测试用 `WEATHER_UPSTREAM=fixture`：不连上游，`GET /api/v1/weather` 返回一份固定的天气（默认晴 20℃），
用例用 `POST /api/v1/weather/fixture`（要登录，JSON：`phenomenon`、`intensity`、可选 `temperatureC`、`city`）切换成雨、雪、雾等；
这个接口只在夹具模式里注册，生产构建里不存在。

## 数据库与存档迁移

- 数据库结构：按 `PRAGMA user_version` 顺序执行迁移（`game-server/src/db.ts` 里的 `MIGRATIONS`），启动时自动完成；以后只追加，不改旧的。
- 玩家存档：服务端存的是游戏导出的那种存档包（`shared/save/save-schema.ts` 定义的格式），带 `app.schemaVersion`；
  比服务端支持更新的版本会被拒绝（`SAVE_TOO_NEW`），不会被悄悄截断。
- 还没有账号时的旧存档（浏览器里名为 `dreamtown` 的 IndexedDB 库）：服务端不知道它。
  家长在游戏里登录后，角色选择页会问要不要「认领到当前账号」，认领后作为新角色上传；旧库原样保留在那台设备上。
- 迁移 9（50 号）：天气仙女的祈愿（`weather_wish_days` 每日次数、`weather_wishes` 进行的那一条、`weather_wish_receipts` 命令回执）
  和户外环境记录（`weather_environments`，每角色每城市一行）。它们是服务端权威，不在存档包里，旧客户端上传存档覆盖不了；
  角色被删除时一起清掉（`src/weather/weatherWorld.ts`）。接口：`GET/PUT /api/v1/saves/:characterId/weather-world[/environment]`、
  `POST …/weather-world/wish` 和 `…/wish/end`（写接口带 `commandId`，重试不重复扣次数）。

## 安全边界

- 密码：内置异步 scrypt（随机盐），不存明文；登录失败不区分账号是否存在。
- 会话：随机 token，浏览器拿 HttpOnly + SameSite=Lax 的 Cookie，数据库只存哈希；一个账号同一时刻只有一个有效会话。
- 写请求必须带 `X-Dreamtown-Request: 1`，且 Origin 必须同源；接口响应一律 `Cache-Control: no-store`。
- 日志不记录请求体、Cookie 和密码。`game-server/data/`、`.env`、数据库和备份都不进版本库。
- 真实天气：访问者的 IP 只在内存里短暂使用，不写日志、存档、数据库或响应；自动定位的缓存只用它的 HMAC 指纹（密钥每次启动随机）。
  转发给家庭中枢的地址只来自服务端信任的代理链（`TRUST_PROXY` + `WEATHER_FORWARD_CLIENT_IP`），客户端自己带的转发头不算数。
- 这是家庭自部署的规模：单进程、进程内限流（重启清零）、没有邮箱 / 短信 / 第三方登录。密码忘了由管理员在本机重置。

## 目录

```text
server/
  src/main.ts        入口：配置 → 数据库 → 服务 → 安全关闭
  src/app.ts         Fastify 组装：安全头、统一错误、接口、静态文件、健康检查
  src/auth/auth.ts        账号、会话、接管
  src/save/saves.ts       存档读写、CAS、幂等、备份、照片
  src/admin.ts       重置密码、备份、恢复（cli.ts 调用）
  src/db.ts          node:sqlite：WAL、外键、迁移、事务
  src/config.ts      环境变量
  src/auth/security.ts    安全头、CSRF、限流
  src/phone/phone.ts       系统短信、每日零花钱
  src/weather/weather.ts     天气代理（上游是家庭中枢；`WEATHER_UPSTREAM=fixture` 时是端到端测试的夹具）
  src/weather/weatherWorld.ts  天气祈愿（每日次数、进行中的祈愿、命令回执）和户外环境记录（服务端权威）
  src/phone/hub.ts         家庭中枢的地址和账号（统一读凭据文件）
  src/phone/chat.ts        居民聊天：家庭中枢大模型的流式转发与会话映射
  src/phone/tts.ts         居民回复的朗读：微软 Edge 在线语音实时合成
  src/phone/phonePersonas.ts  联系人的人设与声音
  tests/             Vitest：数据库、接口外壳、账号、存档
shared/              两端共用的线上类型和存档校验（不依赖任何模块）
```
