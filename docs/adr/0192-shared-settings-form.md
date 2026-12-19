# 小说设置与听书共用宿主配置表单

Status: accepted

面板首次读取与听书初始化各自查询时，两份结果可能乱序，其他窗口写入和断线重连也会留下过期值。保留小说面板的唯一设置入口，交由宿主 `configForms` 管理生效值、订阅与写入队列。

## 决定

设置服务按需注入，缺席时面板保留文件指引。每项草稿记住编辑版本，恢复继承也等保存才提交。普通参数的过期草稿需要显式覆盖，权限必须重新选择，避免在别处撤权后按新版本自动重试。

直接调用远程接口能取得拒绝详情，却要重复维护整份配置的失效与重连逻辑。共享表单只报告写入是否成功，界面根据刷新后的版本提示冲突，同版本拒绝单独提示。

锚点：`packages/client/src/app/settings-surface.ts` 的 `setSettingsSurface`；`packages/client/src/sources/config-draft.ts` 的 `useConfigDraft`；ADR-0067；ADR-0137。
