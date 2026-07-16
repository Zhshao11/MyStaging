// 前端配置文件
// 默认使用同域相对路径，便于内网 IP、Cloudflare Tunnel 等方式访问。

export default {
  apiBase: import.meta.env.VITE_API_BASE_URL || '',
  pipelineBase: import.meta.env.VITE_PIPELINE_BASE_URL || ''
}
