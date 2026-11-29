# Changelog

All notable changes to this project will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.3] — 2026-11-29

- 修复完整页无法上下滚动（CSS.page 补 height/minHeight/overflowY）+ 首屏加载态显示 … + 保真度百分比换算修正

## [0.1.2] — 2026-11-29

- 稳定性修复：列表 key 去 Math.random（防刷新丢焦点）、切回标签页 visibilitychange 立即拉数据

## [0.1.1] — 2026-11-29

- 同步真机修复：浅色主题配色令牌、stateDir 字符串化修复、summary 三角可发现性

## [0.1.0] — 2026-11-29

- 首个发布版本：自我治理插件（闸门 / 锚点 / 知识库 / 工具自发现 / 跨会话目标）。
- 内嵌控制台改造为三槽：`sidebar.panellist`（侧边栏「智囊」小图标）+ `main`（完整只读页面）+ `plugins.detail.section`（详情卡）。
- 显示名统一为「智囊」，包名保持 `dsh-autonomy`。
- 42/42 验证通过，客户端 13 用例覆盖三槽契约。
