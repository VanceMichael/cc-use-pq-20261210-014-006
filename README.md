# 分层贴纸套件工作台

供馆校工作台验收一套虚构的分层贴纸。分装材料可以来自不同的批次，只有实际收到的原件和工作台版号匹配，再核对部件位置、上下层支撑与试贴时的动作，才可出具交接凭据。

使用 `npm run build` 编译，`npm test` 运行测试，`npm run acceptance` 复核一次从收件、拼装到凭据查阅的流程，`npm run acceptance:venue` 复核多板面与多朝向的联合核对流程。编译后使用 `node dist/src/main.js help` 查看所有命令。功能使用合成图层和本地文件。

## 来件和工作台

`pack` 从描述文件生成层文件，`inspect` 可查版号、层次和部件。每层的描述包含 edition、layer 和 pieces。部件包含 id、x、y、width、height 和 under，第一层没有下方支撑件时 under 为 0。工作台说明含 edition、width、height 及分层 required，标明必须拼装的部件号。

到件清单的每项有 serial、claimedLayer、claimedEdition、file。`inventory` 区分正确到件、内容冲突、旧版和缺件。`pack-lot` 将原件按目录装箱，`lot` 对照目录和实际字节。目录完整但来件未收全时，已完成原件和截断原件的范围分别列出。

## 试贴和复检

`trial` 根据工作台、原件和试贴动作回查是否能拼装。试贴依次登记 index、participant、kind、layer、piece 和 fingerprint。kind 为 place、review 或 remove。试贴采用的原件应与本轮选择一致。部件撤下后重新安装，需要新的复检。`rework` 可查导致其他层暂时无法继续的上游缺件。

`issue` 仅签发已完成的试贴凭据。`verify` 独立打开并复算。用 `area` 查验这些部件的原始覆盖，用 `surface` 查看试贴成品的实际最上层，用 `pick` 查位置下的部件。用 `compare` 或 `review-change` 对比新旧版。每版的实际来件与试贴都独立保留。

## 相邻板面与多朝向新来件

活动场地可包含多块相邻展示板（各自有 `id`、版号、范围与 `required`）。同一份贴纸层可能被转向后拿到另一块板继续使用：相同部件编号在不同板面落在不同坐标，规范坐标里完全相同的矩形也不代表同一次办理——结论只按实际支撑关系和原件指纹归属得出。

- `pack-orient` 把多朝向描述 JSON 打成 `SKO1` 多朝向层文件；`inspect-orient`（或 `inspect` 自动识别）查版号、层次、部件和每个朝向。每个部件可带多个 `orientations`，朝向含 `rotation` 与落脚矩形 `x/y/width/height`（90/270 度时宽高互换）。朝向资料缺字段时文件摘要仍完好，记录标记为 `complete:false`，不会把整批来件判坏。
- 试贴动作可带可选 `pose`（朝向序号）；`review`/`issue`/`verify` 的既有流程按该朝向的实际矩形做越界、同层碰撞与上下层相交核验。场地描述的每个板面还可用 `poses`（键为 `层/部件号`）显式指定工人采用的朝向，供装配即被拒、没有成功 place 记录的部件参与核对。
- `venue VENUE_JSON` 把同一批装箱实物（可附 `lot` 整箱）与各板场地试贴共同核对成**一个结果**，逐件给出三类结论：`rechecked`（能按新位置复核：朝向完整、旋转后与真实下层支撑相交、原件归属一致、试贴闭环）、`wrong-original`（找错原件：试贴指纹与本板装箱选中原件不符，并反查整批实物中的收件号）、`needs-retrial`（确实需要重新试贴：`orientation-incomplete`、`orientation-unavailable`、`support-disjoint`、`support-missing`、`outside-board`、试贴未闭环等）。报告同时给出跨板共享同一原件指纹的 `sharedUnits` 和唯一的场地指纹。
- `issue-venue VENUE_JSON DEST` 只封存**一份** `KVR1` 场地联合凭据：内嵌每板全部原件与动作、可选的各板 KRC1 原凭据和会话台账。若两份独立 KRC1 都覆盖同一个跨板共享试贴单元，签发会以“多份独立签发”拒绝；描述里给 `ledger` 时，同一会话不同结果不得重复登记，相同结果重跑幂等。
- `verify-venue` / `receive-venue FILE [BOARD]` 只凭 KVR1 即可在接收点整包复算这次核对（不需要其他板面的实物），可选按板面 `id` 取回该板结果。KRC1 与 SKT1 的线格式保持不变：旧凭据仍可用 `verify`/`reopenReceipt` 按原版读出，常规层仍由 `pack`/`inspect` 读写。
- 坏朝向资料只影响实际采用坏朝向的板面；同一批材料中只用常规合格层的板面（例如 `west`）仍可用既有 `issue` 正常签发自己的 KRC1。

`reinspect` 整理每件的独立复检结果。`send-show` 只放行已独立复检的展示材料，`receive-show` 可以按接收点打开交接件并核对结果。摘要校验用于发现来件变化。

## 场地多板流程示例

`npm run acceptance:venue` 会在临时目录里跑通“常规层 + SKO1 朝向件交付 → `pack-lot` 装箱 → 旧板与不受影响板各自签发 → `venue` 三类核对 → `issue-venue` 单次联合签发 → `receive-venue` 脱离源目录重查 → 旧 KRC1 哈希不变可读”的完整链路，并打印每类部件的判定。
