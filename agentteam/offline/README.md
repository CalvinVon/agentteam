# M3.11d 本机交审核对与离线安装 · 可信操作者

完整搬走本目录，保持文件名与层级。限本机 Darwin arm64、支持独占 rename 的本地文件系统和已装开发工具的 /usr/bin/python3（实测 3.9.6）。安装无需 Node、包管理器、网络或宿主。只用可信且无人改写的源和父目录，不用 sudo。选自己已有的 0700 无 ACL 私有父目录，位于安装源、项目及其他安装之外。给出无链接、无点段、无尾斜杠的绝对新路径。空格可用。不要预建目标。

在本目录先把 SHA256SUMS 的摘要与交付方另给的安装源摘要核对，确认相符后再执行清单检查和安装。仅信任同目录清单不能认证安装器。

```sh
shasum -a 256 SHA256SUMS
shasum -a 256 --quiet -c SHA256SUMS
kit=$(pwd -P)
dest="/绝对路径/已有私有父目录/新项目 A"
```

一条安装命令，退出 0 才成功。失败勿覆盖或清扫残留，异常中断后先核实归属和进程退出。

```sh
/usr/bin/python3 -ISB "$kit/install.py" "$dest"
```

在首次使用之前核对，目标只有本版 30 文件，含 product/skill/SKILL.md。安装未建库、开席、注册宿主或授予访问。

```sh
printf '%s  %s\n' d4665465be0bee5b9bb5df39383f379e7dce187472d9a5b4c642c2ba638e2def "$kit/RUN.sha256" | shasum -a 256 --quiet -c - &&
(cd "$dest" && test "$(find . -type f | wc -l)" -eq 30 && shasum -a 256 --quiet -c "$kit/RUN.sha256" && cd product && shasum -a 256 --quiet -c runtime.sha256)
```

## 使用边界

只用本机合成私库，一安装一新项目。只支持全新安装，不迁移、不覆盖旧项目。固定 /usr/local/bin/node v24.19.0、/usr/bin/sandbox-exec、原 isolation.sb 和以下原生 Codex App Server 0.180.0，SHA-256 为 80203a1d83c9e8ec14ae4089f33adc3cd0d9df1007498cb129f14b2fe811316c，不能替换为包装脚本。

```text
/Users/didi/.npm-global/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex
```

可选的 CLI 首次建项示例，单独执行才写状态。在同一子 shell 内使用后续命令，或保留 box 的绝对路径和私有环境目录，后续沿用同一可信环境和安装，勿搬迁已开项目。

```sh
(
  set -eu
  umask 077
  box=$(mktemp -d "${dest%/*}/.env-XXXXXX")
  mkdir "$box/home" "$box/code" "$box/tmp"
  cd "$dest"
  printf '%s\n' '{"parent":"p","author":"w","reviewers":["r"]}' |
    env -i PATH=/usr/bin:/bin HOME="$box/home" CODEX_HOME="$box/code" TMPDIR="$box/tmp" \
    /usr/local/bin/node --no-warnings product/controller.mjs init
)
```

CLI 沿用 init、save、list、recover、submit。JS 另选新安装，从 ./product/runtime.mjs 调用 createProject、createRuntime，可信端保管票据并等待 close 核对退出。预留席邀请仅为本机记录，pending_pairing 未发出、未加入、未授权。私库限定 schema 2、offline、enabled=false、无 file_access、control_epoch=0，零模型回合。勿向成员或模型提供私库、控制器、席位或票据。文件权限不隔离同一系统用户的进程。

## 主控遗失交审回执

只在已建项的原安装中操作，使用上面的私有环境。以下函数定义在同一个可信 shell，三个目录应与建项时一致。先从 list 识别原单。save 返回的对象、list 的 selections 中一整项或 recover 的原输出都可以作为选择。只有操作者能确定具体原单时才继续。不要按同文、顺序或时间猜测。

```sh
controller() {
  (cd "$dest" && env -i PATH=/usr/bin:/bin HOME="$box/home" CODEX_HOME="$box/code" TMPDIR="$box/tmp" \
    /usr/local/bin/node --no-warnings product/controller.mjs "$@")
}
controller list
```

把一整项作为单行 JSON 输入，三个字段恰为 reference、handle、created，保留原值。下例的 read 从终端读取一行。不要把私有信息放进命令参数、聊天或共享日志。

```sh
IFS= read -r selection
printf '%s\n' "$selection" | controller status
unset selection
```

| 结果 | 能确认的范围 |
|---|---|
| 退出 0，status 为 saved_only，executable 为 false | 已保存，本机当前没有查到原单的交审记录，未见无法归属的残片。不能由此推断可以重发。 |
| 退出 0，status 为 submitted，executable 为 false | 同时给出 task_id、delivery_id、task_state 为 review、delivery_state 为 queued。仅证明该原单在当前本机库有相符的交审及排队事实，原材料身份与字节已核对。 |
| 非零退出，只有 error | 停下核对。reconciliation_required 表示证据不足或冲突。controller_busy 表示控制锁忙。status 标准输入含无效 UTF-8 时返回 invalid_request。其余拒绝包括输入、意图、项目、版本不符。保留原件和旁文件，不自动恢复、重试或重投。 |

list、recover 只证明意图。status 不接管、不恢复日志、不启动席位、不发消息。submit 始终是独立的显式写操作，会启动受管实例。上述事实均不能证明本人收到、选择、批准、领取、执行、评审，也不授予执行权。成员 Skill 不提供此主控入口。

两种成功结果都要求当前私库中的每笔交审记录完整、唯一且归属一致。按材料登记和原操作键逐单核对三段操作、原事件、任务、资源预留和交接。任何一单的行键、正文、证明或文件身份不符，其他单也会停止核对。只校验所选已交单的材料字节，不读取邻单材料正文。初始零代未开席可以仅保存。开席后，即使只查一张未交单，也会检查全部受管 Codex 席。名册、行键、原成员、地址及控制代次必须对应，每席当前记录须已断开。第一代历史为空，之后按代次连续保留旧记录。缺席、缺代、重复、错席或未正常断开均返回 reconciliation_required。当前与可见历史合并核对，sessionId、threadId、connectionId 各自在同名字段内不得复用。同席同次的线程和会话可以同值。只认本版生成的记录类型，出现额外的原生绑定或 RPC 记录也会拒绝。

只支持本版正常生成的全新独立私库。保留原始项目和可信运行环境。席位核对只说明本机可见声明彼此一致，不能认证原生会话持有人或发现无可见矛盾的替换。不能识别完整一致回滚、全部相关证据被抹去或持钥重签。没有任何查询结果允许自行重投或执行业务。
