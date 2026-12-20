// 后台纯表单 POST 的 multipart 守卫。
// 共享 admin preHandler 对 multipart 请求跳过会话绑定 CSRF（供文件上传路由自行解析后补验）；
// 不接受文件上传的新入口须在任何设置写入、限流扣减、审计或外部调用前直接返回 415。
// 这里直接发送纯文本而非抛 UserError，避免被后台错误处理器转换为 303 重定向。
export async function rejectMultipart(req, reply) {
  if (req.isMultipart()) {
    return reply.code(415).type('text/plain; charset=utf-8').send('该操作仅接受普通表单提交，不支持文件上传');
  }
}
