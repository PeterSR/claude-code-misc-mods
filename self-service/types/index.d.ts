// The inputs of the tools this mod registers, so its hooks see them typed.
// A model may still send something else: the hooks check what they use.
export type Resume = { resume?: string }

declare module 'claude-code' {
  interface McpToolInputs {
    'mcp__self-service__session_status': {}
    'mcp__self-service__compact': Resume & { instructions?: string }
    'mcp__self-service__remote_control': { enabled: boolean }
    'mcp__self-service__run_command': Resume & { command: string; args?: string }
    'mcp__self-service__run_sensitive_command': Resume & { command: string; args?: string }
  }
}
