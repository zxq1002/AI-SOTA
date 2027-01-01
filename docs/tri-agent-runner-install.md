# AI-SOTA 自托管 Runner 安装与操作手册

> 适用项目版本 v1.94.6 · 更新日期 2027-01-01 · 见 [研发工作流](tri-agent-dev-workflow.md)
> 手册版本 v1.4.2 · 修订日期 2027-01-01

## 1. 准备主机和仓库

- 使用 Debian 12+ 或 Ubuntu 24.04+ 的 x86_64/arm64 Linux，启用 systemd 和 cgroup v2。主机须能出站访问 GitHub、Node.js、npm 和订阅服务。工作流使用裸机任务，安装脚本无需 Docker。若容器平台覆盖 systemd 的文件或权限隔离参数，预检会停止并保持 Runner 离线。
- Ubuntu 24.04 默认启用 AppArmor 对非特权用户命名空间的限制。若首次预检报 Bubblewrap 失败，按[排障步骤](#ubuntu-2404-bubblewrap-预检失败)检查 `/usr/bin/bwrap` 的配置。 [Ubuntu 24.04 发行说明](https://documentation.ubuntu.com/release-notes/24.04/)
- 在目标**私有仓库**的 Settings → Actions → Runners → New self-hosted runner 获取短效注册令牌。脚本只注册到指定仓库，标签为工作流使用的 `ai-sota-agent`，保留 GitHub Runner 自动更新。私有免费仓库可以启动工作流，合并前人工核对同一 SHA 的两个检查。 [注册 Runner](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners) · [分支保护的套餐范围](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
- 准备 Codex 的 ChatGPT 订阅、Antigravity 的 Google 订阅和 OpenCode Go 订阅。使用自己的账号在终端完成授权，关闭 OpenCode Go Extra Usage 和 Antigravity 自动扣用 AI Credits。 [Codex 登录](https://developers.openai.com/codex/auth) · [Antigravity SSH 授权](https://antigravity.google/docs/cli-install) · [OpenCode Go](https://opencode.ai/docs/console/go/)

## 2. 安装、登录和启动

从可信的 AI-SOTA checkout 根目录执行。安装结束后 Runner 已注册，服务在短调用验证通过前保持离线。

```bash
sudo bash scripts/ci/install-runner.sh install --repo OWNER/PRIVATE_REPO
```

输入时注册令牌不回显。安装器建立锁定密码、仅有同名组的 `ai-sota-runner` 用户，安装 Node.js、三家 CLI 和 Runner，生成 systemd 服务与专用密钥环。GitHub Runner 下载后按官方发布资产的 SHA-256 校验，Node.js 按官方版本摘要校验。Codex 和 OpenCode 在专用目录安装固定 npm 版本，预检与 Actions 均调用对应二进制。Antigravity 通过 Google 官方在线脚本在受限的专用用户进程中安装到 `~/.local/bin/agy`。三家版本显示在安装输出中。脚本也支持 `--token-stdin`，通过标准输入接收一行短效令牌。令牌由管理员在 GitHub 一侧获取，Runner 账号无需长期 PAT。远程安装可在 tmux 中执行，连接中断后用同一仓库和参数重试。 [Antigravity 官方 CLI 安装](https://antigravity.google/docs/cli-install)

在交互终端依次登录。Codex 在浏览器完成设备授权；Antigravity 通过 SSH 给出的链接完成 Google 授权，再把一次性码填回终端，进入会话后可用 `Ctrl+C` 退出；OpenCode 在提示时输入 Go 订阅对应的凭据。

```bash
sudo ai-sota-runner login codex
sudo env "SSH_CONNECTION=$SSH_CONNECTION" /usr/local/sbin/ai-sota-runner login antigravity
sudo ai-sota-runner login opencode
sudo ai-sota-runner start
```

`start` 在同一类资源与文件系统限制下，用空缓存执行 `npm ci --ignore-scripts`，然后串行短调用三家真实订阅。全通过后才启动并启用 Runner 服务。仅测预检时可运行 `sudo ai-sota-runner verify`。请到目标仓库确认 Runner 为 Online。命令也会输出冷安装、各 CLI 的耗时和进程 RSS，以及整个预检资源组的内存峰值。RSS 是进程指标，整个资源组的峰值包括同时运行的子进程。

预检使用仓库原有的 `run-agent.sh`，保留角色权限和沙箱。OpenCode 关闭共享后台，确保模型 CLI 和它启动的服务计入同一限额。Antigravity 使用专用 D-Bus 与密钥环，密钥环解锁材料由 root 写入，仅 root 和 Runner 专用组可读。重启时用同一材料解锁，保留原登录态，订阅续登按各家要求处理。 [OpenCode 独立进程](https://opencode.ai/docs/cli/#background-service) · [systemd 服务隔离](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)

## 3. 配置与调整默认模型

首次安装可同时指定三家模型。把示例中的 `CODEX_MODEL_ID` 和 `ANTIGRAVITY_MODEL_ID` 换成对应订阅下 CLI 实际可用的模型 ID。

```bash
sudo bash scripts/ci/install-runner.sh install --repo OWNER/PRIVATE_REPO \
  --codex-model CODEX_MODEL_ID \
  --antigravity-model ANTIGRAVITY_MODEL_ID \
  --opencode-model 'opencode-go/deepseek-v4.1-flash#high'
```

| 参数 | 首次安装省略或传 `default` 的效果 |
| --- | --- |
| `--codex-model` | 使用专用用户的 Codex CLI 默认模型 |
| `--codex-effort` | 由专用用户的 Codex CLI 决定思考等级。可填模型支持的档位，或用 `default` 恢复 CLI 默认行为 |
| `--antigravity-model` | 使用专用用户的 Antigravity CLI 默认模型 |
| `--opencode-model` | 使用 `opencode-go/deepseek-v4.1-flash`。自选模型须填写完整 Go 模型 ID，可附加一个思考档位，例如 `opencode-go/deepseek-v4.1-flash#high` |

安装并完成三家订阅登录后，可用以下方式查看当前配置、查询各家订阅实际可用的模型目录或交互调整模型：

```bash
# 查看当前已保存的三家模型和 Codex 思考等级
sudo ai-sota-runner models

# 只读查询三家（或单家）订阅当前可用的模型，Codex 同时显示默认和支持的档位
sudo ai-sota-runner models --list
sudo ai-sota-runner models --list codex
sudo ai-sota-runner models --list antigravity
sudo ai-sota-runner models --list opencode

# 等 GitHub 作业空闲后停止 Runner，进入交互式菜单选择模型并保存
sudo ai-sota-runner stop
sudo ai-sota-runner models --interactive
sudo ai-sota-runner start

# 或继续通过命令行参数修改模型和档位（high 须由所用 Codex 模型支持）
sudo ai-sota-runner stop
sudo ai-sota-runner models --codex-effort high
sudo ai-sota-runner start
```

- `models` 显示 Runner 保存的 Codex 思考等级。显示 `CLI 默认` 表示档位由 Codex CLI 决定。`models --list codex` 额外显示订阅目录中的默认模型、各模型建议的默认档位及支持档位。目录默认档位可能与本地 Codex 配置不同。交互选择三家模型后可设置 Codex 档位，回车保留当前档位，输入 `default` 恢复 CLI 默认行为。显式设置的档位同时传给 Codex 的 Builder、Reviewer 和预检短调用。切换模型时档位独立保留，可同时用 `--codex-effort default` 恢复默认。 [Codex 档位配置](https://developers.openai.com/codex/config-reference/) · [Codex 模型目录](https://developers.openai.com/codex/app-server/)
- `--list` 会在与预检相同的 systemd 文件与资源隔离边界下调用专用用户目录中的三家 CLI（Codex 通过 `codex app-server` 的 `model/list` 查询并默认排除隐藏模型；Antigravity 调用 `agy models`，解析按 `agy 1.5.30` 的制表符分隔格式验证，若上游输出格式变更则降级为 `[不可用]`；OpenCode 调用 `opencode --standalone models` 并仅展示 `opencode-go/` 模型），不修改配置。Runner 运行中执行 `--list` 为尽力查询（best-effort），不抢占安装锁，但若查询目标全部失败则返回非零退出码；与当前已保存配置的模型完全匹配的目录项末尾标 `*`；若目录只有基础模型、而当前配置带档位，则在基础模型行标 `* (#VARIANT)`（未配置时标题显示 `CLI 默认` 且不标 `*`，已保存模型不在当前目录时也不标 `*`）。
- `--interactive`（简写 `-i`）仅在交互终端且 Runner 已停止时运行。每家支持按序号选择、输入 `0`/回车保持当前、输入 `d` 恢复默认、输入 `m` 手工录入模型 ID。指定 OpenCode 思考档位时，用 `m` 输入完整的 `opencode-go/MODEL#VARIANT`，模型和档位合计最多 128 字符；按序号选择同名模型时会保留当前档位，如需去掉档位，用 `m` 输入不带 `#VARIANT` 的完整 ID，或按 `d` 恢复默认。`#VARIANT` 的合法取值以 OpenCode 及模型提供方文档为准（例如 `high`）。Codex 和 Antigravity 的手工 ID 同样最多 128 字符，`default` 和 `auto` 为保留字。单家目录暂不可用时仍可选择其他家或手工输入。确认 `y` 后原子写入 `/etc/ai-sota-runner/models.env`，输入其他内容或按 `Ctrl+C` 可取消。
- 命令行修改时，未传的选项保留原值，`default` 可单独恢复某家默认值，无需重新注册或登录已有订阅。systemd 从 root 管理的 `/etc/ai-sota-runner/models.env` 给预检和 Runner 服务传入同一组模型，Actions 的 Builder 和 Reviewer 继承 Runner 的设置。需要固定模型时，请填写明确的模型 ID。`start` 会用保存的设置重跑短调用，验证账号和模型实际可用后才启动 Runner。若预检失败，可以用 `models` 改回可用模型，再运行 `start`。 [systemd 环境文件](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#EnvironmentFile=)

从旧安装器升级时，先停 Runner，再用原仓库重跑 `install`。旧安装器保存的 Go 模型会自动沿用。若曾用 `systemctl edit` 手工设置 Codex 或 Antigravity 模型，升级时用对应参数迁入，并移除旧的模型覆盖项，保留其他服务配置。模型统一用 `models` 维护。

## 4. 资源档位与生产同机

| 本机配置 | 自动 CPU 上限 | 自动内存限额 | Swap |
| --- | --- | --- | --- |
| 物理内存小于 2 GiB | 100%，相当于 1 核 | 接近 1 GiB 时为 640/784 MiB。更小的主机预留至少 128 MiB 并下调 | 目标 2 GiB，Runner 最多 1536 MiB |
| 物理内存至少 2 GiB | 4 核起为 200%，其余为 100% | 硬上限为本机内存的一半，封顶 4096 MiB。软限为硬限的 75% | 默认不建，Runner Swap 配额为 0 |
| 4 核 24 GiB 的同机示例 | 200% | 软限 3072 MiB，硬限 4096 MiB | 0 |

自动档位是安装初值。同机部署前先核对生产高峰 CPU 与内存占用，按实际余量设置上限。示例中的数值可替换：

```bash
sudo bash scripts/ci/install-runner.sh install \
  --repo OWNER/PRIVATE_REPO --name ora1-ai-sota-agent \
  --cpu-percent 200 --memory-high-mib 3072 --memory-max-mib 4096 \
  --swap-gib 0 --opencode-model opencode-go/deepseek-v4.1-flash
```

- `--swap-gib 0` 不创建文件或改动 `fstab`，Runner 不会使用系统现有 Swap。设置正数时，有足够活动 Swap 就复用，否则在 ext4/XFS 根分区创建并登记脚本自己的文件。已有脚本 Swap 文件大小不同会退出，先停 Runner、检查主机内存是否足以承受 `swapoff`，再由管理员处理本文件及对应的 `fstab` 条目。
- 重装同一仓库可更新资源参数，既有注册和订阅登录保留。先确认目标 Runner 空闲并执行 `sudo ai-sota-runner stop`，在 checkout 用相同仓库和名称重跑安装，再执行 `start`。未传的参数沿用已保存值。只改模型时使用 `models`。仓库更新 `scripts/ci/run-agent.sh`、`scripts/ci/runner-model-catalog.py`、`package.json` 或 `package-lock.json` 后，也用这一步同步 `/usr/local/libexec/ai-sota-runner/` 中的副本。Actions 从仓库检出这些文件。重装还会把 Codex/OpenCode 升级到安装器固定版本：Codex `0.177.4`、OpenCode `2.5.1`；已有 Antigravity 安装通过 `agy update` 升级到官方最新版（本次核对为 `1.5.30`），自更新不可用时回退官方安装脚本的暂存目录安装（隔离临时 HOME，避免写入 Runner 真实 profile）。
- 共用生产主机时只运行自己控制的可信私有仓库、工作流及分支。Runner 和生产服务使用不同 UID，不给 Runner 加 Docker、sudo 或生产服务组。预检和 Runner 服务均限制文件写入范围，并屏蔽其他家目录、常见生产目录、讨论组环境文件、兼容路由登记及长期凭据文件、容器管理套接字。文件系统保护不隔离本机网络服务，生产 API 仍需独立鉴权。 [GitHub 自托管 Runner 信任边界](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners) · [systemd 文件系统保护](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)
- 同机启用前按本机实际路径核对生产数据、备份和凭据不可被 Runner 账号访问。用 `sudo systemctl edit ai-sota-runner.service` 增加实际需要屏蔽的 `InaccessiblePaths=`，保留原有限额。登录和注册 CLI 本身以独立 UID 运行，仍要检查生产文件的操作系统权限。脚本遇到已有同名但未由它创建的用户或服务会退出，ora2 的手工环境继续保留。可在新主机（或经计划注销并迁移旧 Runner 后）使用脚本。

## 5. 验收与运维

```bash
sudo ai-sota-runner status
sudo journalctl -u ai-sota-runner.service -u ai-sota-runner-keyring.service -n 80
```

1. 用一个不含生产数据的小 Issue 触发设计阶段。保持默认 Builder，核对 Actions 作业的 Runner 名称、`tri-agent-context` 和方案产物；Antigravity 完整交付且无命令确认。Builder 的方案只用内置文件工具。
   ```bash
   gh workflow run tri-agent-dev.yml -R OWNER/PRIVATE_REPO --ref main \
     -f action=draft_design -f issue_number=ISSUE_NUMBER
   ```
2. 查设计 PR 最新头提交，并人工核对该 SHA 上的 `ci` 和 `tri-agent-gate`。自动修订会生成新 SHA，须重新对账，只有两项都成功才按维护流程合并。若 GitHub 拒绝 Actions 创建 PR，检查该私有仓库的 Workflow permissions。GitHub 的创建与审批是同一开关，如只为隔离验收而临时启用，验收结束后恢复。脚本无需更改仓库权限、分支保护或站点部署工作流。 [GitHub 工作流权限](https://docs.github.com/en/rest/actions/permissions)
   ```bash
   repo=OWNER/PRIVATE_REPO
   sha="$(gh pr view PR_NUMBER -R "$repo" --json headRefOid --jq .headRefOid)"
   gh api "repos/$repo/commits/$sha/status" \
     --jq '{sha,checks:[.statuses[]|select(.context=="ci" or .context=="tri-agent-gate")|{context,state,target_url}]}'
   ```
3. 登录过期或额度用尽时，等作业空闲再停止服务、补登录或等待额度恢复，重跑预检。失败日志留在专用家目录的 `preflight.*`；成功后会清理临时依赖。检查 OOM 时以同一资源组的 `memory.events` 为准。生产同机遇到系统压力时先停止 Runner，核对生产服务后再调配额。
4. 退役时，先确认空闲并执行 `sudo ai-sota-runner stop`，再从目标仓库的 Settings → Actions → Runners 删除该实例。专用家目录内的订阅登录态和工作区继续受权限保护，由管理员按保留要求处理。脚本不会删除用户或清空数据目录。

### Ubuntu 24.04 Bubblewrap 预检失败

先用 `sysctl -n kernel.apparmor_restrict_unprivileged_userns` 确认全局限制为 `1`。再用 `sudo journalctl -k -g 'apparmor="DENIED"' -n 50` 确认失败是否来自 Bubblewrap 及其用户命名空间。若主机已有 `bwrap-userns-restrict` 配置，请核对是否已加载及是否适用于 `/usr/bin/bwrap`。若缺少配置，可从 Ubuntu 软件包中仅提取并加载该 profile。以下步骤保留已有 profile 和全局限制。 [Ubuntu AppArmor 文档](https://ubuntu.com/server/docs/security-apparmor/)

```bash
(
  set -e
  profile=/etc/apparmor.d/bwrap-userns-restrict
  if ! sudo test -e "$profile"; then
    work_dir=$(mktemp -d)
    trap 'rm -rf -- "$work_dir"' EXIT
    cd "$work_dir"
    apt-get download apparmor-profiles
    dpkg-deb -x ./apparmor-profiles_*.deb .
    sudo install -o root -g root -m 0644 \
      ./usr/share/apparmor/extra-profiles/bwrap-userns-restrict "$profile"
  fi
  sudo apparmor_parser -r "$profile"
  sudo ai-sota-runner verify
)
```

若内核日志指向其他限制，请保留 Runner 离线并按实际报错排查。容器宿主限制或文件系统挂载失败也可能导致 Bubblewrap 探测失败。

ora2 的真实试跑中，冷安装和三家订阅短调用通过；实际流水线峰值约 641 MiB 内存和 310 MiB Swap，0 OOM。PR #116 同步后的新 Issue 也在 ora2 完成了 Antigravity 构建和自动修订，两次无命令确认。该测试的设计 PR 在同一 SHA 上 CI 通过、双审门禁因方案内容异议阻断。 [资源验收](https://github.com/zxq1002/AI-SOTA/pull/114#issuecomment-7234733292) · [真机 Actions](https://github.com/zxq1002/ai-sota-pr114-actions-acceptance/actions/runs/46164156766) · [设计 PR #14](https://github.com/zxq1002/ai-sota-pr114-actions-acceptance/pull/14)

## 6. 受控 Builder 隔离自测入口（ai-sota-test）

仅当维护者完成审批与实机前置核验后，方可在专用非生产主机（如 `ora2`）安装隔离自测入口；生产同机 Runner 严禁接入。该入口保留原 Runner 服务 `NoNewPrivileges=yes` 与零 `sudo` 边界，通过 systemd `Accept=yes` 按连接激活 root 模板服务，仅由包装器隔离调用系统 Docker。

自测串行执行，优先检查语法（30 秒）和相关单文件（180 秒；支持 `test/` 直属 `*.test.js` 与本仓 `discuss/` 直属 `test_*.py`，后者走 `python3 -B -s -m unittest`，`discuss/test_discussion_compat.py` 仅运行本地 fixture 并显式提示跳过真实跨仓 `DISCUSSION_GROUP_DIR` 校验），按需运行全量（1,500 秒，仅枚举 `test/*.test.js`）。会话桥接层 `builder-test-session.py` 仅对轻量快检（`js-check`/`py-check`）提供 ≤15 秒有界 FIFO 串行排队，超时或取消中止返回 `BUSY` 并记入 `queue_wait_ms`；宿主机 `ai-sota-test` 保持 `LOCK_NB` 单活跃文件锁，`test-file`/`test-all` 与 `--cleanup-if-idle` 并发仍立即返回 `BUSY`，不阻塞 `ai-sota-test.socket` 连接槽位。同一快照全量超时后记录结果并交正式 CI，不原样重跑。MCP、桥接与 Codex 工具调用上限为 1,680 秒，取消仍限 10 秒，会话期限不变。Dockerfile 变动后，须待主干 `test-image.yml` 构建并产出候选锁、再经独立 PR 审入与新指纹匹配的 `.github/test-image.lock` 后才更新 `ora2` 启用，禁止将旧 digest 配上新指纹。

执行器端到端按主题选择：阶段推进、终审与翻译用 `test/worker.test.js`，额度、预检与冻结宿主用 `test/worker-quota.test.js`，报告再审议、站内检索与预研用 `test/worker-research.test.js`。换锁后按上文同步宿主入口 `/usr/local/bin/ai-sota-test` 和 `/usr/local/lib/ai-sota-test/mcp.py`，核对权限及摘要并拉取锁定镜像。在空载 ora2 用受控夹具串行抽检至少一个拆分文件与一次全量，确认回执为 PASS、耗时分别 ≤144 秒和 ≤1200 秒，结束后容器与账本归零。日志与 Step Summary 在达到硬限 80% 时标注慢测试。

合入 #305 且主干换锁 PR 完成后，维护者在 `ora2` 同步更新 `/usr/local/bin/ai-sota-test` 与 `/usr/local/lib/ai-sota-test/mcp.py`（核对 `sha256sum`、`root:root` `0755` 与 `NoNewPrivileges=yes` 状态不变），并拉取新锁定的测试镜像（核对 digest 与 `.github/test-image.lock` 一致）；随后使用受控夹具完成一次 `discuss/test_*.py` 断网只读执行与一次同会话双并发 `js-check` 有界排队回收核验，确认任务结束后容器与账本归零。

启动 socket 前，systemd 创建权限为 `0700` 的状态目录和 Docker 客户端配置目录，再执行阻塞式 `--cleanup`。对账失败时禁止开始监听。每个连接的服务启动前与停止后使用 `--cleanup-if-idle`，仅当其他任务持锁时跳过本次清理。实际执行仍须取得独占锁并对账，锁忙返回 `BUSY`，清理失败保留账本。

管理员可在主机配置中按正整数字节数调整以下初始阈值。创建任务前和创建容器前各查一次，余量低于阈值或无法读取时返回 `RESOURCE_UNAVAILABLE`。试装时按实测并发峰值复核这些值。

| 配置键 | 默认值 | 观测位置 |
|---|---|---|
| `min_free_bytes` | 512 MiB | 状态目录与 `docker info` 返回的 DockerRootDir 所在文件系统，各自检查 |
| `min_available_bytes` | 256 MiB | 宿主 `/proc/meminfo` 的 MemAvailable |
| `min_runner_free_bytes` | 64 MiB | `/sys/fs/cgroup/system.slice/ai-sota-runner.service` 的 memory.max 减 memory.current，要求有限上限 |

管理员在受限 journal 中核对 `handshake`、`run`、`cleanup` 三类 JSON 记录。按 run_id、run_attempt 和 seq 关联握手匿名额度、各项测试退出状态、耗时、快照与镜像摘要。核对限流、取消、清理失败及忙时跳过记录，确认日志无测试正文和凭据。当前 Job 日志仅保留原有会话汇总。

合并后先按上文安装方式从已审主干同步 `scripts/builder-test/ai-sota-test`，确认支持 `运行 Builder 执行 CI 自修（席位，code）`，再按下文复核并更新 `allowed_workflow_sha256`。旧入口无法批准该步骤，缺失必测回执的 Worker 和 Python 测试补丁会停止导出。

`config.json` 的 `enabled_seats` 按已验收席位列出；当前可启用 `opencode`、`codex` 与 `antigravity`，未列入的席位即使步骤名匹配也在握手阶段拒绝。**启用或复验前，先核对已审入主干的工作流。** 从可信仓库获取最新主干并确认提交后，执行 `git show origin/main:.github/workflows/tri-agent-dev.yml | sha256sum`，对照 ora2 的 `/etc/ai-sota-test/config.json` 中的 `allowed_workflow_sha256`。摘要变化时先审查对应差异，再由维护者更新配置。不得从待测 PR 工作区取值。摘要不符时所有席位均拒绝握手，保留原 CI 路径。另用 `fingerprint.py check-lock` 核对主干锁、主干依赖与待测快照，若返回 `lock_behind_main`，先将对应主干构建产出的锁候选独立审入主干再复验。 Antigravity 的 `agy --print` 模式（含 `--settings`）不支持会话级 MCP 注入，代码阶段受控自测改走 `agy acp --stdio --sandbox --include-default-customizations=false`：启动层以独立 0700 临时目录隔离 HOME（仅软链接订阅令牌文件并隔离配置目录，不复制凭据、不加载用户全局配置与插件；若宿主使用专用密钥环则沿用会话 D-Bus，不额外创建令牌文件）并与桥接目录分置，经 `session/new` 的 `mcpServers` 仅注入 `ai-sota-test` 并显式请求 eager 加载，以 `session/set_config_option`/`session/set_model` 应用 `accept-edits`、模型与思考档位（消费 `set_model` 返回的 `configOptions` 并处理 `config_option_update`），并在 `session/request_permission` 每次仅申请单次授权（`allow_once`，缺少时取消）、先拒绝 shell 与命令字段，edit 仅从 `Path`/`TargetFile` 等明确路径键取路径（`Target`/`Edits[].Target` 为源码文本），仅放行工作区内非受保护/控制面/敏感路径（与 `FORBIDDEN_CODE_PATHS` 对齐，拒绝 `.github`、`.githooks`、`.gemini`、`.git`、`.agents*`、任意层级 `.env`/`.env.*`、`.sensitive-words`、`site.local.json`、`mcp_config.json`、`hooks.json`、`.tri-agent*`、`scripts/ci`、`deploy/deploy.env*`（`deploy/deploy.env.example` 模板例外）、`deploy/site.local.json*`、`node_modules`、`public/vendor`、`dist`/`data`/`backups`/`reports`（精确同名路径/文件及子路径均拒绝）、`*.db*`/`*.sqlite*`，删除/移动额外拒绝 `scripts`/`deploy`/`public` 等受保护目录）的编辑并精确匹配结构化身份（同身份多别名冲突拒绝）或已核实完整工具名的 `ai-sota-test/builder_test`、拒绝近似名称/未知 MCP/伪造 `rawInput`；最终答复优先取最后一次工具调用后的 `agent_message_chunk` 段（末段为空时前段以空行分隔回退），工具输出与中间话术不混入；失败日志对临时 HOME、桥接目录、套接字与令牌文件路径统一脱敏，ACP 结构化 RPC 错误优先于 stderr 分类并以独立 `acp_error` 事件记录（stderr 独立字段，避免外层 `run-agent.sh` 二次改写退出码），退出关闭会话并清除两处临时目录。入口未就绪或握手被拒时回退原 `agy --print`/stream-json 路径与正式 CI，不得改写全局/工作区 `mcp_config.json`、放宽 shell/sandbox 或使用 `--dangerously-skip-permissions`。宿主 `build`、`revise` 与 `ci-fix` 首期继续执行 `npm ci --ignore-scripts`，容器测试复用镜像依赖；方案 §4.7 的有无宿主安装配对实验作为验收证据单独记录，证据不足保持现状。

启用 Antigravity 前核对 `agy acp --stdio --sandbox --include-default-customizations=false`、隔离 HOME、原订阅密钥环或令牌文件软链接及会话级工具可用性。不得加载全局或工作区插件配置。`session/request_permission` 拒绝 shell、命令字段与受保护路径。保留模型档位、最终答复分段、登录与额度错误分类、失败脱敏及退出清理的自动化回归。登录刷新、权限拒绝和失败日志在后续真实需求触发时核对，未触发记为未观察。

Antigravity ACP 1.5.32 的单次工具调用限时 180 秒。同步安装新版 `mcp.py` 后，首次调用 `test-all` 不传 wait。若 120 秒内没有终态，收到 `RUNNING` 后立即用 `{"op":"test-all","wait":true}` 继续等待，直到取得最终回执。期间不得改动源码或启动其他测试。续等只读取本次会话中的同一任务，不重置容器或桥接期限。只有最终 PASS 且快照匹配才能记为通过。未取到终态按未完成记录。

启用 Codex 席位前须在 `ora2` 用锁定版本（Codex `0.177.4`）实测无头 `codex exec`：确认 `--ignore-user-config` 位于 `exec` 之后生效、跳过 `~/.codex/config.toml` 时 `ai-sota-runner-keyring.service` 订阅登录态仍有效、带 `readOnlyHint`/`idempotentHint` 的 `builder_test` 在默认 `approval_policy=never` 下自动放行而不被取消（必要时再评估是否补充 `enabled_tools` 等白名单配置）；并在后续真实失败场景核查 `run-agent.sh` 输出的 `$LOG` 尾部不会由 Codex 原样打印 `-c` 传入的桥接套接字与令牌文件路径。

1. **安装核验前固定文件**：经管理员授权后，从审定的候选提交核对文件 SHA-256 并安装 `root:root` 且不可由 `ai-sota-runner` 写入的副本（`/usr/local/bin/ai-sota-test` `0755`、`/usr/local/lib/ai-sota-test/{fingerprint.py,diagnostics.py,mcp.py}` `0755`、`ai-sota-test.socket` 与 `ai-sota-test@.service` 到 `/etc/systemd/system/`），同时创建 `0600` `/etc/ai-sota-test/config.json`（固定 `repo`、`runner_id`、`runner_name`、`checkout_root`、`allowed_maintainers`、`enabled_seats`、`allowed_workflow_sha256`、`enabled_at`），逐级核实父目录均为 `root:root` 独占写入。
2. **启用与状态核验**：`sudo systemctl daemon-reload && sudo systemctl enable --now ai-sota-test.socket`，确认 `/run/ai-sota-test` 为 `root:ai-sota-runner`、权限 `0750`，首个连接退出后 Runner 仍可重新连接。确认 `/run/ai-sota-test/control.sock` 属主为 `root:ai-sota-runner` 且权限为 `0660`；确认原 `ai-sota-runner.service` 无新增 drop-in、无 sudoers、无附加组且继续拦截 direct Docker API，随后按实际触发的受信任务核对握手、容器 UID 1000 能读取只读快照、容器 cgroup 峰值，以及准备阶段取消、依赖失配和异常退出后的任务目录、容器与账本均已清理。模板使用系统服务默认 root 身份，避免在 ora2 的 systemd 259 下显式指定用户导致 CAP_SETUID 缺失。须确认子进程可清空附加组并切换至 Runner UID/GID，禁止回退为 root 读取工作区。模板服务启用 NoNewPrivileges、内核参数与模块保护、控制组只读、实时调度和执行域限制。试装时确认降权采集、无代理 HTTPS 和 Docker CLI 正常，镜像拉取超时回执保留快照、依赖及镜像摘要。核查按 ID 回收后按名称复查时 Docker 29 的小写缺失提示能正确清账，其他查询错误仍保留账本。按[方案 §5.2、§5.3](plans/issue-233-builder-runner.md#5-测试与验收)复用已有证据，三家真实端到端流程随真实需求观察。
3. **撤销顺序**：维护者先暂停新派发，停止并禁用 `ai-sota-test.socket`，枚举并停止全部 `ai-sota-test@*.service` 实例；运行 `sudo python3 -I /usr/local/bin/ai-sota-test --cleanup` 核对账本与残余容器清零（保留无关容器），移除两份 unit、socket、`/usr/local/bin/ai-sota-test`、`/usr/local/lib/ai-sota-test/` 与 `/etc/ai-sota-test/config.json`，执行 `sudo systemctl daemon-reload` 并重跑 `sudo ai-sota-runner verify` 确认原有隔离与订阅无退化。

## 更新历史

| 版本 | 日期 | 概要 |
| --- | --- | --- |
| v1.4.2 | 2027-01-01 | 更新自测入口、耗时预警和换锁后抽检步骤。 |
| v1.4.1 | 2026-12-28 | 补充 CI 自修步骤准入与必测回执要求。 |
| v1.4.0 | 2026-12-23 | 同步 Issue #305：说明 `test-file` 扩展支持本仓 `discuss/test_*.py`（`test_discussion_compat.py` 仅跑本地 fixture 并提示跳过跨仓校验）、会话层 `js-check`/`py-check` ≤15 秒有界串行排队与宿主机 `LOCK_NB` 隔离边界，补充主干重建换锁后的 `ora2` 更新与夹具核验步骤。 |
| v1.3.9 | 2026-12-20 | 同步 #233 v1.12 的最小核验与后续观察范围。 |
| v1.3.8 | 2026-12-18 | 明确启用前从可信主干核对工作流摘要与镜像锁。 |
| v1.3.7 | 2026-12-16 | 说明 Antigravity 全量续等与终态回执核验。 |
| v1.3.6 | 2026-12-16 | 二轮双审修复：受保护前缀精确同名/子路径与数据库文件全量拦截、重复 MCP 身份别名冲突拒绝、ACP 普通失败以独立 `acp_error` 事件记录避免 `run-agent.sh` 误判 10/11，并补充 `run-agent.sh` 混合错误端到端回归。 |
| v1.3.5 | 2026-12-16 | 对齐双审意见：Antigravity 权限路径与 `FORBIDDEN_CODE_PATHS` 一致、真实 `edit_file` 的 `Target`/`Edits` 视为源码文本、单次授权、近似 MCP 名称与伪造身份拒绝、受保护目录移删拒绝、结构化 RPC 错误优先分类与真实 MCP 闭环替身回归。 |
| v1.3.4 | 2026-12-16 | 同步复审修复后的 Antigravity ACP 边界：独立临时 HOME 与桥接目录分置、仅软链接令牌文件或沿用密钥环的实机核验、eager MCP、受保护/敏感路径与精确工具匹配、模型配置刷新、最终答复分段、失败路径脱敏，并补齐三家 code build/revise 验收步骤。 |
| v1.3.3 | 2026-12-16 | 记录 Codex 与 Antigravity ACP 受控自测接入、`enabled_seats` 开放范围、方案 §4.6 增补后的会话级隔离/权限回调要求、工作流摘要同步要求、Codex 0.177.4 与 Antigravity ACP 启用前核验项及宿主安装对照口径。 |
| v1.3.2 | 2026-12-16 | 补充 Slice 2/3 主入口配置、超时与启用前提说明。 |
| v1.3.1 | 2026-12-16 | 同步全量与 MCP 超时、按需调用和镜像换锁要求。 |
| v1.3.0 | 2026-12-15 | 新增第 6 节 `ai-sota-test` 受控 Builder 隔离自测入口的安装核验、配置锚定与撤销顺序说明。 |
| v1.2.4 | 2026-12-14 | 升级 Runner 默认 Codex/OpenCode 版本，安装时同步更新 Antigravity；Codex 目录包含 GPT-6.3 Astra。 |
| v1.2.3 | 2026-12-06 | 支持配置 Codex 思考等级，并查询模型目录的默认及支持档位。 |
| v1.2.2 | 2026-11-29 | `models --list`/`--interactive` 识别并标记变体档位；按序号选择同名模型时保留当前档位；支持目录返回带档位的 Go 模型。 |
| v1.2.1 | 2026-11-29 | 支持安装和运维时指定 OpenCode Go 思考档位，预检和 Actions 共用完整模型设置。 |
| v1.2.0 | 2026-11-29 | 新增 `models --list` 查询三家可用模型目录与 `models --interactive` 交互式选择默认模型。 |
| v1.1.1 | 2026-11-29 | 固定已安装 CLI 的调用路径，补齐 Ubuntu 24.04 排障、预检副本同步和同机隔离说明。 |
| v1.1.0 | 2026-11-29 | 安装和运维统一管理三家默认模型，预检与 Actions 读取同一份配置。 |
| v1.0.0 | 2026-11-29 | 整理安装、交互授权和隔离验收流程，补充小主机与生产同机的资源设置。 |
