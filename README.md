# 跨境货运预约与交接台账

计划员发布班次与运力，承运方预约货物。起运场站保存进场称重、复核和暂存仓位，装车后生成交接清单。目的场站凭清单核收并独立裁决差异，财务按实际处置计费。所有演示组织、时刻、运单、费率和凭证均为合成数据。

## 运行

需要 Node.js 22.16 或更高的 22.x 版本。首次准备开发环境运行 `npm ci`，之后可离线测试、构建和验收。

```sh
npm test
npm run build
npm run acceptance
PORT=3040 npm start -- ./freight.sqlite
```

容器可用 `docker build -t terminal-freight .` 构建，运行 `docker run --rm --network none terminal-freight` 执行 HTTP 验收。验收使用自己的合成时间和内存数据库。实际服务只监听回环地址，使用指定路径的 SQLite 台账。使用 `node dist/src/cli.js verify ./freight.sqlite` 检查写入记录、凭证引用和业务数量。

## 接口

`POST /commands` 接收 JSON，字段为 `command`、`data`、`key` 和可选的全局版本 `expected`。同一身份以相同请求号重发相同请求会获得原回执。失败请求不消耗请求号，也不变更全局版本。JSON 读取接口为 `POST /queries`，只收 `command`、`data`。时间以毫秒时间戳传递，重量为整数公斤，金额为整数分，区间左闭右开。

调用来自受信任的本地客户端。接入其他系统时，先经可信代理认证身份，再由代理设置 `X-Freight-User`、`X-Freight-Role` 和 `X-Freight-Scope`，覆盖外部同名字段。计划员和财务有全局操作权限。场站角色用场站号作权限范围，承运及其交付代理使用组织号。健康接口为 `GET /health`，`GET /audit` 仅向计划员和财务开放。

### 预约和进场

- `tariff.publish` 登记 `id,start,end,rates,denialFee,noShowFee`。常温与冷藏各自定义基础费、每件费和每百公斤费，重量按整百公斤向上取整。
- `slot.open` 接收 `id,origin,destination,opens,cutoff,departs,capacityKg,capacityUnits,accepts,priceBook`。计划员可在装车前按当前占用调整双容量，或冻结新预约，已预约货仍可进站。
- 用 `booking.estimate` 读取当前可行性和报价摘要，再用 `booking.reserve` 提交 `id,consignment,slot,kind,load,termsHash`。报价预估不预留容量，真正预约时会重新核对。改班需同线路、有可用运力，并保留原报价。取消与改班都要引用票的当前版本。
- `gate.measure` 记录现场时点、封签、重量、件数和凭证摘要。修订磅单前须释放原仓位，并引用当前磅单摘要。实际数量替换该票的容量占用。
- `gate.inspect` 独立批准或留置当前磅单。明确退运才释放该票占用。冷藏货只可放入有冷藏能力的仓位。仓位暂存和移除由 `yard.place`、`yard.remove` 办理。

### 温控证据与质量处置

- 冷藏预约须在 `booking.estimate`、`booking.reserve` 的 `temp` 中约定温区 `min,max`（整摄氏度）与允许暴露时长 `maxExposureMs`（毫秒），随报价摘要锁定。常温货不接受 `temp`。承运人可用 `temp.status` 按约定条件查询本票的评估、保管时段与待办。
- `cooling.fail`、`cooling.recover` 记录仓位停冷的开始与恢复时刻，可补录过去的时刻；同一仓位同时只记一段未恢复的停冷。停冷中的仓位不再接受冷藏货放入（`bay-outage`），常温货可正常使用移仓腾出的位置。
- `cooling.report` 按设备登记分段读数 `spans:{from,to,celsius}`，可迟到补交，清单发布后仍受理。同一时段多套设备的超温时长按区间并集计算，不重复计；停冷窗口内缺少读数的部分记为证据缺口，缺口未补齐时评估为 `incomplete`，不得给出放行结论。
- `yard.move` 在仓位间原子移仓（也可把月台上的货移回仓位），`yard.platform` 把已核准货送上转运月台并腾出仓位。仓位、转运月台与装车交接的保管时段按顺序衔接，可在 `temp.status` 的 `custody` 中核对。
- 保管时段与停冷窗口相交的货即为受影响货，温控待办随之产生。未装车的受影响货须站务 `quality.dispose` 独立复核：证据补齐且暴露未超约定可 `release`，否则 `return` 退运（按退运出件）；复核引用评估摘要，评估随迟到报告变化时须重新复核。清单发布后迟到的报告会重开待办，目的站用 `accepted`、`compromised` 继续质量确认；目的站的正常数量回执不清除待办。
- 温控待办未清的货 `bill.issue` 暂缓（`quality-pending`）。对账预览把待办货列入 `held`，不阻塞同承运人其他货出件；裁定出账后按账单出件时间并入下一期对账。`statement.later` 查询已冻结对账之后形成的责任记录、贷项与应付差异，冻结内容本身不变。

### 装车和到站

- `manifest.preview` 显示待查磅单、仓位或跨货件封签重复。发车时起运场站可用 `manifest.issue` 把已核准且入库的货生成一份清单，并可附预览摘要防止使用过时方案。存在未处置到场货时清单整份保留待办。
- `receipt.record` 指明清单号及摘要，每行写运单、接收时间、封签和复磅值。每票接收一次。一行不合法会撤回整次请求。差异要写原因，提交后保留原值。
- `receipt.resolve` 由目的场站不同人员按独立凭证核定采用起运或接收数值。已离站但缺回执或待裁决的货可在 `handover.board` 看到。
- 清单、回执批次、对账按指定受众进入投递箱。受众代理用 `delivery.claim` 获取租约，通过 `delivery.artifact` 查取工件，提交 `delivery.ack` 时须给当前租约和正确摘要。未完成的租约到期后可再领，失败可调用 `delivery.retry` 安排退避。

### 出账

- `bill.issue` 对核收已完成、退运或爽约的货建账单，按预约时锁定的费率与最新核准的量出件。取消不收费。
- `bill.credit` 由另一财务人员持独立凭证冲抵，累计冲抵不能超过原账单。`bill.balance` 可按时点检查有效余额。
- `statement.preview` 按发车清单出件时间选择运单，若仍有未出账的运单，对账不得发布。核完后用 `statement.issue` 携带预览摘要办理；同一承运人已对账区间不得重叠。`statement.get` 返回当时的冻结结果、CSV 和校验值，之后发生的贷项可从现时账单查询。
