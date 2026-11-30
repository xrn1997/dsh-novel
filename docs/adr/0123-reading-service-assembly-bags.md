# ReadingService 总装用共享调参袋与部件袋

Status: accepted

`ReadingService` 的构造参数全是一串位置参数，`create` 与 `from` 又各持一袋可选旋钮：`config` / `tocMaxPages` / `contentMaxPages` / `jobHost` 在两边重复声明，`create` 还要用五段条件展开把它们搬进 `from`。加一个部件要同时改三处，位置顺序是唯一的身份记录。决定：调参键共享一张表，构造只收一个部件袋。

## 决定

1. `ReadingTuning` 拥有 `config` / `tocMaxPages` / `contentMaxPages` / `jobHost`；`ReadingServiceOptions`（生产入口）与 `ReadingServiceParts`（直装入口）都 extends 它，只各自补自己的键。
2. `tuningOf` 是「可选键按需建键」的唯一实现：只给有值的键建键（`exactOptionalPropertyTypes` 下调用方本就传不了显式 `undefined`）；`create` 只展开一次。
3. 私有构造收 `ReadingServiceInternals` 一个对象——13 个字段按名字装配，不再按位置；字段本身仍 private。
4. `create` 仍是「目录 → 建部件 → `from`」的生产 adapter；`from` 仍是测试/组合根直装面。两者职责不变。

## 边界

- 生产入口的 `tts` 是宿主 `speechSynthesis` 读数；直装入口的 `tts` 是建好的 `TtsParts`——两者语义不同，不强行合并。
- `proxyUrl` 是两个入口袋各自的键，不进共享 `ReadingTuning`：生产入口用它建 fetcher 与 WebView，直装面按需只把它交给 WebView。
- 不改变启动顺序（建目录、读 deviceId、加载引擎与注册表、backfill 补数）。

## 被否方案

- **继续 13 个位置参数**：加部件只能靠位置记身份，测试直装极易错位。
- **让两袋各自复制旋钮**：已经漂过一次；共享 `ReadingTuning` 后 `tsc` 能挡住单边新增。
- **把 `create` 也改成接收部件**：会逼调用方自己建目录/注册表，生产 adapter 的职责丢失。

## 后果

- 加调参键只改 `ReadingTuning` 与 `tuningOf`；加部件只改 `ReadingServiceInternals` 与装配处。
- `create` 的可选键展开从五段降到一处；直装测试仍可按需只给部件。
- 装配失败的 rejection 契约不变（`from` 仍 async；构造仍同步）。

锚点：`src/services/reading/reading.ts` 的 `ReadingTuning` / `ReadingServiceOptions` / `ReadingServiceParts` / `tuningOf` / `ReadingServiceInternals` / `create` / `from`；`tests/services/reading/reading.test.ts`；`ADR-0047`。
