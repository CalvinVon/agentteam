---
title: "Herdr App 个人 mod 的实战经验：抽屉、悬停与渲染循环"
date: "2026-11-24"
category: "docs/solutions"
module: "Herdr App mods"
problem_type: "developer_experience"
component: "tooling"
severity: "medium"
applies_when:
  - "给 Herdr App 写或改个人 mod（layouts、sidebar、office、pane header）"
  - "实现贴边抽屉、悬停展开或浮层"
  - "修改后需要判断是否真的加载成功"
tags: ["herdr-app", "mods", "gpui", "hover", "overlay"]
---

# Herdr App 个人 mod 的实战经验：抽屉、悬停与渲染循环

## Context

在 Herdr App 上连续做了侧边栏视觉、边缘抽屉、办公室信息墙、Files 预览与 pane header 后，反复踩到同一类问题：**布局和浮层的边界没分清**、**悬停状态没有窗口守卫**、**改了代码却以为已生效**。这些不是 AI 生成质量问题，而是宿主渲染模型的约束。

## Guidance

- **贴边抽屉用 overlay 盖住，不要改中央布局。** 用户要的是“盖住划出”，不是挤压主区域。改 `layout.resize` 会让中央区抖动，也会触发尺寸相关的重绘连锁。
- **所有悬停打开的浮层加窗口活跃守卫。** 打开入口统一检查 `window.is_window_active()`；只关打开，不改关闭计时。没有守卫时，后台窗口会出现“打开 → 后台检查关闭 → 遮挡移除 → 指针再次命中 → 再打开”的循环。
- **折叠与展开不要写回中央布局尺寸。** 折叠只改被折叠块自身高度，并保存原尺寸；不要顺带 resize 兄弟节点。
- **焦点态必须肉眼可分。** “已聚焦”和“未聚焦”没有视觉差异，会被当成 bug；用边框/亮度区分，别只靠光标。
- **`render()` 必须返回元素。** 条件分支里漏返回会得到 `render(cx) must return an element…`，整块 mod 黑屏；每个分支都要有返回值。
- **用共享状态跨 mod 通信，不要跨目录 import。** 宿主会拒绝解析 app 目录外的模块（`resolves outside the application directory`）；共享 key 或本 mod 内复制小段逻辑都可以。
- **验证分三步**：`herdr-app check <mod>` 看加载错误 → `herdr-app status` 看 `errors` 是否为空 → `herdr-app shot` 实际看图。只跑断言不足以证明画面正确。
- **测试 harness 要补原生 mock**：`VirtualListScrollHandle`、`v_virtual_list` 这类 UI 助手在 Node 里不存在，需按真实契约 mock（保留列表 id 与行渲染），否则自检会在初始化就失败。

## Why This Matters

宿主的渲染是“模型树 + 覆盖层”的结构：overlay 会改变遮挡关系，而遮挡关系又决定 hover 的命中。任何“打开浮层 → 改变遮挡 → 触发 hover”的路径都可能形成自激循环。窗口是否前台属于外部状态，必须显式读取，否则后台窗口也会响应指针。

另一类是反馈回路：改布局 → 尺寸变化 → 重新布局。只要在 hover 或 size 回调里写布局，就可能把一次悬停放大成持续重排。

## When to Apply

- 写贴边抽屉、悬浮面板、悬停菜单；
- 修改折叠/展开行为；
- 修改 pane header 或 sidebar 的显示；
- 任何“改了但看起来没生效”的情况，先按三步验证，而不是继续改代码。

## Examples

- 坏：`on_hover((hovered) => { if (hovered) open() })`，后台窗口也打开，随后被 inactive 检查关闭，来回闪烁。
- 好：`open()` 开头 `if (!window.is_window_active()) return;`，其余逻辑不动。
- 坏：抽屉展开时 `layout.resize(panel, 440)`，主区域被挤动。
- 好：`openOverlay({kind: "window", ...})` 盖在中央区上方，关闭即恢复。
- 坏：改完只看 `check` 通过就宣布完成。
- 好：`check` → `status errors` → `shot` 截图确认，缺一不可。

## Related

- `docs/pitfalls.md`「环境相关（Herdr App 侧）」
- `references/dispatch.md`：mod 与布局改动时的验证要求
