---
label: wayfinder:grilling
status: closed
assignee: t23x
parent: map.md
blocked_by: []
---

# 谁对监督程序失联负责

## Question

当监督脚本自身退出，谁可以独立发现并处理？如何区分按需快照、监督在线与数据过期，何时需要人工接管？

## Resolution

用户选择方案 A。由下一次已接入的项目活动触发检查，满足既有授权和单实例条件时自动接续，否则交获权人员核对。接受完全静默期间的检测空窗。本阶段不引入系统级保活。详见[监督失联后的轻量恢复](../../docs/knowledge/agentteam-shared-board.md#监督失联后的轻量恢复)。
