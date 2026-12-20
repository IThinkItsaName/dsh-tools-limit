// Test-only port of @deepseek-ai/dsh-llm's projectToolUpdates (0.3.0-rc.4).
// The harness cannot import the installed package from app.asar, so this
// mirrors content.ts:326-438 for the host tests. Production code imports the
// real function from @deepseek-ai/dsh-llm.
const agentLoopRequests = new WeakSet()

export function markAgentLoopRequest (request) {
  agentLoopRequests.add(request)
  return request
}

export function isAgentLoopRequest (request) {
  return agentLoopRequests.has(request)
}

function withoutDeveloperMessages (messages) {
  const retained = messages.filter(message => message.role !== 'developer')
  return retained.length === messages.length ? messages : retained
}

function toolDeclarations (history) {
  const declarations = new Map(history.tools.map(tool => [tool.name, tool]))
  for (const update of history.updates) {
    for (const tool of update.additions) {
      if (!declarations.has(tool.name)) declarations.set(tool.name, { ...tool, deferLoading: true })
    }
  }
  return declarations
}

function rebaseAdditionOnlyHistory (history, messages) {
  const available = new Map(history.tools.map(tool => [tool.name, tool]))
  let baseline = history.tools
  let retainedFrom = 0
  for (const [index, update] of history.updates.entries()) {
    const additions = new Map(update.additions.map(tool => [tool.name, tool]))
    let reset = available.size === 0 && additions.size > 0
    for (const block of messages.get(update.messageId) ?? []) {
      if (block.type === 'tool-addition') {
        const { deferLoading: _loading, ...tool } = additions.get(block.toolName)
        available.set(tool.name, tool)
      } else if (block.type === 'tool-removal') {
        reset = true
        available.delete(block.toolName)
      }
    }
    if (reset) {
      baseline = [...available.values()]
      retainedFrom = index + 1
    }
  }
  return retainedFrom === 0 ? history : { tools: baseline, updates: history.updates.slice(retainedFrom) }
}

export function projectToolUpdates (messages, tools, toolUpdate, history) {
  if (toolUpdate === undefined) {
    let immediateTools = tools
    if (tools?.some(tool => tool.deferLoading === true)) {
      immediateTools = tools.map(({ deferLoading: _loading, ...tool }) => tool)
    }
    return { messages: withoutDeveloperMessages(messages), tools: immediateTools }
  }
  if (history === undefined) {
    return { messages: withoutDeveloperMessages(messages), tools }
  }
  const updates = new Map(messages.flatMap(message => message.role === 'developer' ? [[message.id, message.content]] : []))
  if (history.updates.some(update => !updates.has(update.messageId))) {
    return { messages: withoutDeveloperMessages(messages), tools }
  }
  const projectedHistory = toolUpdate === 'addition-only' ? rebaseAdditionOnlyHistory(history, updates) : history
  const declarations = toolDeclarations(projectedHistory)
  const offered = new Set(projectedHistory.tools.filter(tool => !tool.deferLoading).map(tool => tool.name))
  const updateIds = new Set(history.updates.map(update => update.messageId))
  const retainedUpdateIds = new Set(projectedHistory.updates.map(update => update.messageId))
  const projectedMessages = []
  for (const message of messages) {
    if (message.role !== 'developer') {
      projectedMessages.push(message)
      continue
    }
    if (!updateIds.has(message.id)) continue
    const content = message.content.filter((block) => {
      if (block.type === 'tool-addition') {
        if (!retainedUpdateIds.has(message.id)) return false
        if (!declarations.has(block.toolName) || offered.has(block.toolName)) return false
        offered.add(block.toolName)
        return true
      }
      if (block.type === 'tool-removal') return toolUpdate === 'in-history' && offered.delete(block.toolName)
      return true
    })
    if (content.length === 0) continue
    projectedMessages.push(content.length === message.content.length ? message : { ...message, content })
  }
  return { messages: projectedMessages, tools: [...declarations.values()] }
}
