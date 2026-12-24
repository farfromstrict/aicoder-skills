# JavaScript / TypeScript 审查清单

- async 漏 await；Promise rejection 未捕获
- 竞态：重复提交/快速切换未取消旧请求
- `==` 而非 `===`；空值判断（`?.`/`??`）误用
- 引用共享/浅拷贝误改源对象
- 高频事件未节流/防抖
