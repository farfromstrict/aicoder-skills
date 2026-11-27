# Java / Spring 审查清单

- NPE：`Map.get`/`Optional.get` 未判空
- 对象用 `==` 而非 `equals`；异常吞掉
- 分支矩阵：多条件组合未枚举
- 并发：共享可变状态无同步；资源未关闭
- 事务失效 / MyBatis N+1 与 `${}` 拼接
