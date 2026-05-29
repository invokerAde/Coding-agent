import { z } from 'zod'
import type { ToolDefinition, ToolContext, ToolResult } from '../tool.js'

const agentTaskInputSchema = z.object({
  description: z.string().min(1, 'description is required'),
  prompt: z.string().min(1, 'prompt is required'),
  subagent_type: z.enum(['implementation', 'verification', 'fork']).optional().default('fork'),
  model: z.string().optional(),
  run_in_background: z.boolean().optional().default(false),
  permission_mode: z.enum(['readOnly', 'acceptEdits']).optional(),
})

type AgentTaskInput = z.infer<typeof agentTaskInputSchema>

const AGENT_TASK_DESCRIPTION = [
  'Launch a subagent to execute a task in an isolated context.',
  '',
  'Subagent types:',
  '- implementation: Code writing/editing with file and command access',
  '- verification: Read-only investigation (read_file, grep_files, list_files, registry_search)',
  '- fork: Zero-copy context inheritance from the current session (default)',
  '',
  'Default permission_mode: implementation=acceptEdits, verification/fork=readOnly',
  'Set run_in_background=true for async tasks; the notification is returned in a future turn.',
  'Subagents CANNOT create other subagents.',
].join('\n')

const AGENT_TASK_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    description: {
      type: 'string',
      description: 'Short (3-5 word) description of the task',
    },
    prompt: {
      type: 'string',
      description: 'The task for the subagent to perform. Be specific about what to do and expected output format.',
    },
    subagent_type: {
      type: 'string',
      enum: ['implementation', 'verification', 'fork'],
      description: 'Type of subagent. Default: fork.',
    },
    model: {
      type: 'string',
      description: 'Optional model override. Inherits parent model if not set.',
    },
    run_in_background: {
      type: 'boolean',
      description: 'If true, run asynchronously and return a task-id immediately. Default: false.',
    },
    permission_mode: {
      type: 'string',
      enum: ['readOnly', 'acceptEdits'],
      description: 'Permission level. Default: readOnly for verification/fork, acceptEdits for implementation.',
    },
  },
  required: ['description', 'prompt'],
  additionalProperties: false,
} as const

export function createAgentTaskTool(args: {
  cwd: string
  /** Called to dispatch subagent execution. Injected by the registry setup. */
  dispatch: (input: AgentTaskInput, context: ToolContext) => Promise<ToolResult>
}): ToolDefinition<AgentTaskInput> {
  return {
    name: 'agent_task',
    description: AGENT_TASK_DESCRIPTION,
    inputSchema: AGENT_TASK_INPUT_SCHEMA,
    schema: agentTaskInputSchema,
    run: (input, context) => args.dispatch(input, context),
  }
}
