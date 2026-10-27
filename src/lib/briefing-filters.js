// 资讯公开筛选字段及长度限制；分页与后台状态不属于公开筛选条件。
export const BRIEFING_FILTER_LIMITS = Object.freeze({
  channel: 64, feed: 128, dateFrom: 10, dateTo: 10, tag: 48, q: 160,
});
