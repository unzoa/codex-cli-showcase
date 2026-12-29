/**
 * 用本机 VS Code 打开指定文件（工作流「结果」面板里点击文件时调用）。
 * 优先走 VS Code CLI `code -g <file>`；机器上没装 code 命令时，macOS 退回用
 * `open -a "Visual Studio Code"`，其它平台直接报错提示先装 shell command。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export async function openInVsCode(filePath, cwd = process.cwd()) {
  if (!filePath || typeof filePath !== 'string') throw new Error('缺少文件路径')
  // 相对路径按调用方给的 cwd（当前会话工作目录）解析，绝对路径原样使用
  const absPath = isAbsolute(filePath) ? filePath : resolve(cwd, filePath)
  if (!existsSync(absPath)) throw new Error(`文件不存在：${absPath}`)

  try {
    await execFileAsync('code', ['-g', absPath])
    return { ok: true, path: absPath, via: 'code' }
  } catch (error) {
    // 只有「命令不存在」才继续尝试兜底，其它错误（比如 VS Code 启动失败）直接抛出
    if (error?.code !== 'ENOENT') throw error
  }

  if (process.platform === 'darwin') {
    await execFileAsync('open', ['-a', 'Visual Studio Code', absPath])
    return { ok: true, path: absPath, via: 'open' }
  }
  throw new Error('未找到 VS Code 命令行（code），请先在 VS Code 中安装 shell command')
}
