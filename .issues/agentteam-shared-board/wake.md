---
label: wayfinder:grilling
status: closed
assignee: t23x
parent: map.md
blocked_by: [visibility.md, silence.md, supervision.md]
---

# 什么时候允许主动唤醒协调者

## Question

在接收者、停滞条件与监督健康来源确定后，如何处理协调者忙碌、切换及投递未知？真实接收证据沿用既有原生路径票，哪些情形只保留待办？

## Resolution

用户认可三级规则。P0 立即优先提示但不打断，P1 等空闲合并一次，P2 只更新看板。授权变化先核接收者，发送未知不重放。详见[协调者唤醒分级](../../docs/knowledge/agentteam-shared-board.md#协调者唤醒分级)。
