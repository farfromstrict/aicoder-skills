# Vue 审查清单

- 解构 props/reactive 丢响应性；reactive 整体替换
- 副作用未在卸载时清理 → 泄漏
- `v-for` 缺 key / `v-if` 与 `v-for` 同节点
- 请求未处理 loading/error、竞态未取消
- 重复造轮子（先搜 components/ 与 utils/）
